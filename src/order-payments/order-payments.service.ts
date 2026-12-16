import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { randomInt } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { OrdersService } from '../orders/orders.service';
import { paymentStatusOf, statusOf } from '../orders/order-status';
import { PaymentSettingsService } from './payment-settings.service';
import {
  CUSTOMER_ORDER_LABEL,
  CUSTOMER_PAYMENT_LABEL,
  canMakePayment,
  customerOrderStatus,
  customerPaymentStatus,
  customerTimeline,
  generateTrackingCode,
  isPaymentExpired,
  maskName,
  maskPhone,
  normalizeBdPhone,
  normalizeOrderNumber,
  normalizeTrackingCode,
  normalizeTrxId,
  paymentModeOf,
  samePhone,
} from './payment-rules';

/** How a customer proves which order they mean. */
export type OrderRef = { code?: unknown; order_number?: unknown; phone?: unknown };

const NOT_FOUND = 'No order found. Check the tracking code or phone number and try again.';
const EXPIRY_EVERY_MS = 5 * 60_000;
const round2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;

/** Prisma client typed loosely for the model added alongside this module. */
const db = (c: unknown) => c as any;

@Injectable()
export class OrderPaymentsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OrderPaymentsService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrdersService,
    private readonly settings: PaymentSettingsService,
  ) {}

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  async onModuleInit() {
    // Neither job may stop the API from starting.
    this.backfillTrackingCodes().catch((e) => this.logger.error(`Tracking code backfill failed: ${e?.message ?? e}`));

    if (process.env.NODE_ENV === 'test' || process.env.DISABLE_PAYMENT_EXPIRY === 'true') return;
    this.timer = setInterval(() => {
      this.expireOverdue().catch((e) => this.logger.error(`Payment expiry failed: ${e?.message ?? e}`));
    }, EXPIRY_EVERY_MS);
    this.timer.unref?.();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /**
   * Give every order placed before tracking existed its own code, so old
   * customers can be sent one too. Only fills an empty column; touches
   * nothing else on the row.
   */
  async backfillTrackingCodes(): Promise<number> {
    const missing = await db(this.prisma).order.findMany({
      where: { tracking_code: null },
      select: { id: true },
      take: 5000,
    });
    let done = 0;
    for (const o of missing) {
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          await db(this.prisma).order.update({
            where: { id: o.id },
            data: { tracking_code: generateTrackingCode(randomInt) },
          });
          done++;
          break;
        } catch (e: any) {
          if (e?.code !== 'P2002') throw e;
        }
      }
    }
    if (done) this.logger.log(`Gave ${done} existing order(s) a tracking code.`);
    return done;
  }

  // ── Finding the order a customer means ────────────────────────────────────

  private async resolve(ref: OrderRef) {
    if (ref?.code) {
      const code = normalizeTrackingCode(ref.code);
      if (!code) throw new BadRequestException('A tracking code looks like RZ-7K3QX9AB.');
      const order = await db(this.prisma).order.findUnique({ where: { tracking_code: code } });
      if (!order) throw new NotFoundException(NOT_FOUND);
      return order;
    }

    const number = normalizeOrderNumber(ref?.order_number);
    const phone = normalizeBdPhone(ref?.phone);
    if (!number || !phone) throw new BadRequestException('Give the tracking code, or the order number with its phone number.');
    const order = await db(this.prisma).order.findUnique({ where: { order_number: number } });
    // Same answer whether the order is missing or the phone is wrong, so the
    // response never confirms that an order number exists.
    if (!order || !samePhone(order.customer_phone, phone)) throw new NotFoundException(NOT_FOUND);
    return order;
  }

  /** Cancel now if the deadline has passed, and return the fresh row. */
  private async expireIfDue(order: any) {
    if (!isPaymentExpired(order, new Date())) return order;
    await this.cancelForNonPayment(order.id);
    return db(this.prisma).order.findUnique({ where: { id: order.id } });
  }

  private async history(orderId: string) {
    return this.prisma.orderStatusHistory.findMany({
      where: { order_id: orderId, field: { in: ['status', 'payment_status'] } },
      orderBy: { created_at: 'asc' },
      select: { field: true, to_value: true, created_at: true },
    } as any);
  }

  private async latestPayments(orderId: string) {
    return db(this.prisma).orderPayment.findMany({
      where: { order_id: orderId },
      orderBy: { created_at: 'desc' },
      take: 10,
    });
  }

  // ── Public views ──────────────────────────────────────────────────────────

  /** The payment block, shared by every customer view. */
  private async paymentBlock(order: any, full = true) {
    const settings = await this.settings.get();
    const payments = await this.latestPayments(order.id);
    const mode = paymentModeOf(order.payment_mode);
    const total = Number(order.total) || 0;
    const paid = Number(order.amount_paid) || 0;
    const required = Number(order.advance_amount) || 0;
    const lastRejected = payments.find((p: any) => p.status === 'rejected');
    const latest = payments[0];
    const pay = customerPaymentStatus(order);

    return {
      mode,
      status: pay,
      label: CUSTOMER_PAYMENT_LABEL[pay],
      advance_required: mode === 'partial' ? required : 0,
      advance_due: mode === 'partial' ? round2(Math.max(0, required - paid)) : 0,
      paid: round2(paid),
      remaining_on_delivery: round2(Math.max(0, total - Math.max(paid, mode === 'partial' ? required : 0))),
      deadline: mode === 'partial' && order.payment_deadline ? new Date(order.payment_deadline).toISOString() : null,
      can_pay: canMakePayment(order),
      // Only explain the rejection while it is still the current state.
      reject_reason: paymentStatusOf(order.payment_status) === 'rejected' && latest?.status === 'rejected'
        ? lastRejected?.reject_reason ?? null
        : null,
      bkash_number: mode === 'partial' ? settings.bkash_number || null : null,
      bkash_account_type: mode === 'partial' ? settings.bkash_account_type : null,
      submissions: payments.map((p: any) => ({
        amount: p.amount,
        trx_id: full ? p.trx_id : `••••${String(p.trx_id).slice(-4)}`,
        status: p.status,
        submitted_at: p.created_at,
      })),
    };
  }

  private statusBlock(order: any) {
    const s = customerOrderStatus(order.status);
    return { status: s, label: CUSTOMER_ORDER_LABEL[s] };
  }

  /** Everything about one order, for the holder of its tracking code. */
  async trackByCode(code: unknown) {
    let order = await this.resolve({ code });
    order = await this.expireIfDue(order);
    const items: any[] = Array.isArray(order.items) ? order.items : [];
    const shipped = ['shipped', 'delivered'].includes(customerOrderStatus(order.status));

    return {
      order_number: order.order_number,
      tracking_code: order.tracking_code,
      placed_at: order.created_at,
      ...this.statusBlock(order),
      customer: {
        name: order.customer_name,
        phone: maskPhone(order.customer_phone),
        address: [order.address, order.area, order.district, order.division].filter(Boolean).join(', '),
      },
      items: items.map((i) => ({
        name: i?.name ?? i?.slug ?? 'Item',
        slug: i?.slug ?? null,
        size: i?.size ?? null,
        color: i?.color ?? null,
        quantity: Number(i?.quantity) || 1,
        price: Number(i?.price) || 0,
        image: i?.image ?? null,
      })),
      subtotal: order.subtotal,
      discount_amount: order.discount_amount,
      shipping_fee: order.shipping_fee,
      total: order.total,
      courier: shipped ? order.courier ?? null : null,
      courier_tracking_id: shipped ? order.tracking_id ?? null : null,
      payment: await this.paymentBlock(order),
      timeline: customerTimeline(await this.history(order.id), order),
    };
  }

  /**
   * Orders for a phone number, masked. Knowing someone's number is not proof
   * of being them, so no address, no full name and no tracking code here.
   */
  async trackByPhone(phoneRaw: unknown) {
    const phone = normalizeBdPhone(phoneRaw);
    if (!phone) throw new BadRequestException('Enter a Bangladesh mobile number, e.g. 01XXXXXXXXX.');

    const rows = await db(this.prisma).order.findMany({
      where: { customer_phone: { contains: phone.slice(-10) } },
      orderBy: { created_at: 'desc' },
      take: 30,
    });
    const mine = rows.filter((o: any) => samePhone(o.customer_phone, phone)).slice(0, 20);

    const out = [];
    for (let o of mine) {
      o = await this.expireIfDue(o);
      out.push({
        order_number: o.order_number,
        placed_at: o.created_at,
        name: maskName(o.customer_name),
        phone: maskPhone(o.customer_phone),
        items: (Array.isArray(o.items) ? o.items : []).reduce((t: number, i: any) => t + (Number(i?.quantity) || 1), 0),
        total: o.total,
        ...this.statusBlock(o),
        payment: await this.paymentBlock(o, false),
        timeline: customerTimeline(await this.history(o.id), o),
      });
    }
    return { phone: maskPhone(phone), orders: out };
  }

  // ── Customer submits a bKash payment ──────────────────────────────────────

  async submitPayment(ref: OrderRef, body: { sender_number?: unknown; trx_id?: unknown; amount?: unknown }) {
    let order = await this.resolve(ref);
    order = await this.expireIfDue(order);

    if (paymentModeOf(order.payment_mode) !== 'partial') {
      throw new BadRequestException('This is a Cash on Delivery order — no advance payment is needed.');
    }
    if (!canMakePayment(order)) {
      const pay = paymentStatusOf(order.payment_status);
      if (pay === 'verifying') throw new BadRequestException('Your payment is already being verified. We will update the order shortly.');
      if (statusOf(order.status) === 'cancelled') throw new BadRequestException('This order was cancelled, so it cannot be paid. Please place a new order or contact us.');
      throw new BadRequestException('This order does not need a payment right now.');
    }

    const sender = normalizeBdPhone(body?.sender_number);
    if (!sender) throw new BadRequestException('Enter the bKash number you sent the money from, e.g. 01XXXXXXXXX.');
    const trx = normalizeTrxId(body?.trx_id);
    if (!trx) throw new BadRequestException('Enter the bKash Transaction ID (TrxID) from your confirmation SMS — 10 letters and numbers.');

    const total = Number(order.total) || 0;
    const paid = Number(order.amount_paid) || 0;
    const due = Math.max(0, (Number(order.advance_amount) || 0) - paid);
    const amount = body?.amount === undefined || body?.amount === null || body?.amount === ''
      ? due
      : Number(body.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new BadRequestException('Enter the amount you sent.');
    if (paid + amount > total + 0.01) throw new BadRequestException(`That is more than the order total of ৳${total}.`);

    // A handful of tries per order per day is plenty for honest typos.
    const recent = await db(this.prisma).orderPayment.count({
      where: { order_id: order.id, created_at: { gte: new Date(Date.now() - 24 * 3600_000) } },
    });
    if (recent >= 5) throw new BadRequestException('Too many payment attempts for this order today. Please contact us on WhatsApp.');

    const before = paymentStatusOf(order.payment_status);
    try {
      await this.prisma.$transaction(async (tx) => {
        const taken = await db(tx).orderPayment.findFirst({ where: { trx_key: trx } });
        if (taken) throw new ConflictException('This Transaction ID has already been used. Each bKash payment can be used for one order only.');

        await db(tx).orderPayment.create({
          data: {
            order_id: order.id,
            method: 'bkash',
            amount: round2(amount),
            sender_number: sender,
            trx_id: trx,
            trx_key: trx,
            status: 'verifying',
          },
        });
        await tx.order.update({ where: { id: order.id }, data: { payment_status: 'verifying' } as any });
        await tx.orderStatusHistory.create({
          data: {
            order_id: order.id,
            field: 'payment_status',
            from_value: before,
            to_value: 'verifying',
            changed_by: 'customer',
            note: `bKash ৳${round2(amount)} from ${sender} — TrxID ${trx}`,
          },
        } as any);
      });
    } catch (e: any) {
      // Two submissions of the same TrxID at the same moment: the unique
      // index is the final word.
      if (e?.code === 'P2002') throw new ConflictException('This Transaction ID has already been used. Each bKash payment can be used for one order only.');
      throw e;
    }

    const fresh = await db(this.prisma).order.findUnique({ where: { id: order.id } });
    return { ok: true, ...this.statusBlock(fresh), payment: await this.paymentBlock(fresh) };
  }

  // ── Admin: verify ─────────────────────────────────────────────────────────

  async list(status?: string) {
    const where: any = {};
    if (status && status !== 'all') where.status = status;
    const rows = await db(this.prisma).orderPayment.findMany({
      where,
      orderBy: { created_at: status === 'verifying' ? 'asc' : 'desc' },
      take: 300,
      include: {
        order: {
          select: {
            id: true, order_number: true, tracking_code: true, customer_name: true, customer_phone: true,
            total: true, advance_amount: true, amount_paid: true, status: true, payment_status: true,
            payment_mode: true, payment_deadline: true, created_at: true,
          },
        },
      },
    });
    // Flag a TrxID that has been tried on more than one submission — usually
    // a typo being fixed, occasionally someone trying their luck.
    const counts = new Map<string, number>();
    for (const r of rows) counts.set(r.trx_id, (counts.get(r.trx_id) ?? 0) + 1);
    return rows.map((r: any) => ({ ...r, trx_seen: counts.get(r.trx_id) ?? 1 }));
  }

  async counts() {
    const verifying = await db(this.prisma).orderPayment.count({ where: { status: 'verifying' } });
    return { verifying };
  }

  async forOrder(orderId: string) {
    return db(this.prisma).orderPayment.findMany({ where: { order_id: orderId }, orderBy: { created_at: 'desc' } });
  }

  /**
   * Approve: the money is real. Credits the order, and a partial order
   * waiting for its advance moves to Approved (confirmed).
   */
  async approve(id: string, dto: any) {
    const payment = await db(this.prisma).orderPayment.findUnique({ where: { id }, include: { order: true } });
    if (!payment) throw new NotFoundException('Payment not found.');
    if (payment.status !== 'verifying') throw new BadRequestException(`This payment is already ${payment.status}.`);

    const order = payment.order;
    const actor = String(dto?.changed_by ?? 'admin').slice(0, 80);
    const amount = dto?.amount === undefined || dto?.amount === null || dto?.amount === ''
      ? Number(payment.amount)
      : Number(dto.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new BadRequestException('Approved amount must be more than zero.');

    const total = Number(order.total) || 0;
    const amount_paid = round2((Number(order.amount_paid) || 0) + amount);
    if (amount_paid > total + 0.01) throw new BadRequestException(`That would credit ৳${amount_paid} against an order of ৳${total}.`);

    const payment_status = amount_paid >= total - 0.01 ? 'paid' : 'partially_paid';
    const fromPay = paymentStatusOf(order.payment_status);
    const fromStatus = statusOf(order.status);
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      // Guarded so two admins pressing Approve together credit it once.
      const claimed = await db(tx).orderPayment.updateMany({
        where: { id, status: 'verifying' },
        data: { status: 'approved', approved_amount: round2(amount), reviewed_by: actor, reviewed_at: now },
      });
      if (claimed.count !== 1) throw new ConflictException('Someone else has just reviewed this payment.');

      const data: any = {
        amount_paid,
        payment_status,
        paid_at: payment_status === 'paid' ? now : order.paid_at,
      };
      // A real advance is the strongest verification there is.
      if (fromStatus === 'awaiting_payment') {
        data.status = 'confirmed';
        if (!order.verified) {
          Object.assign(data, {
            verified: true,
            verification_method: 'bKash advance',
            verified_by: actor,
            verified_at: now,
            verification_note: `TrxID ${payment.trx_id}`,
          });
        }
      }
      // awaiting_payment and confirmed both hold the stock as reserved, so
      // there is nothing to move.
      await tx.order.update({ where: { id: order.id }, data });

      const note = `bKash ৳${round2(amount)} approved — TrxID ${payment.trx_id}${dto?.note ? ` — ${String(dto.note).slice(0, 300)}` : ''}`;
      await tx.orderStatusHistory.create({
        data: { order_id: order.id, field: 'payment_status', from_value: fromPay, to_value: payment_status, changed_by: actor, note },
      } as any);
      if (data.status) {
        await tx.orderStatusHistory.create({
          data: { order_id: order.id, field: 'status', from_value: fromStatus, to_value: 'confirmed', changed_by: actor, note: 'Advance payment approved' },
        } as any);
      }
    });

    return db(this.prisma).orderPayment.findUnique({ where: { id }, include: { order: true } });
  }

  /**
   * Reject: the customer is told why and may pay again. The TrxID is freed so
   * a corrected submission with the same ID is not blocked as a duplicate.
   */
  async reject(id: string, dto: any) {
    const reason = String(dto?.reason ?? '').trim().slice(0, 300);
    if (!reason) throw new BadRequestException('A reason is required — the customer sees it.');

    const payment = await db(this.prisma).orderPayment.findUnique({ where: { id }, include: { order: true } });
    if (!payment) throw new NotFoundException('Payment not found.');
    if (payment.status !== 'verifying') throw new BadRequestException(`This payment is already ${payment.status}.`);

    const order = payment.order;
    const actor = String(dto?.changed_by ?? 'admin').slice(0, 80);
    const now = new Date();
    const settings = await this.settings.get();

    await this.prisma.$transaction(async (tx) => {
      const claimed = await db(tx).orderPayment.updateMany({
        where: { id, status: 'verifying' },
        data: { status: 'rejected', trx_key: null, reject_reason: reason, reviewed_by: actor, reviewed_at: now },
      });
      if (claimed.count !== 1) throw new ConflictException('Someone else has just reviewed this payment.');

      const stillChecking = await db(tx).orderPayment.count({ where: { order_id: order.id, status: 'verifying' } });
      const fromPay = paymentStatusOf(order.payment_status);
      const paid = Number(order.amount_paid) || 0;
      const nextPay = stillChecking > 0 ? 'verifying' : paid > 0 ? (paid >= (Number(order.total) || 0) - 0.01 ? 'paid' : 'partially_paid') : 'rejected';

      const data: any = { payment_status: nextPay };
      // Time to fix a typo, without ever shortening the original deadline.
      if (statusOf(order.status) === 'awaiting_payment' && order.payment_deadline) {
        const grace = new Date(now.getTime() + (Number(settings.reject_grace_hours) || 0) * 3600_000);
        if (grace > new Date(order.payment_deadline)) data.payment_deadline = grace;
      }
      await tx.order.update({ where: { id: order.id }, data });

      if (nextPay !== fromPay) {
        await tx.orderStatusHistory.create({
          data: {
            order_id: order.id, field: 'payment_status', from_value: fromPay, to_value: nextPay, changed_by: actor,
            note: `bKash ৳${payment.amount} rejected — TrxID ${payment.trx_id} — ${reason}`,
          },
        } as any);
      } else {
        await tx.orderStatusHistory.create({
          data: {
            order_id: order.id, field: 'payment', from_value: 'verifying', to_value: 'rejected', changed_by: actor,
            note: `bKash ৳${payment.amount} rejected — TrxID ${payment.trx_id} — ${reason}`,
          },
        } as any);
      }
    });

    return db(this.prisma).orderPayment.findUnique({ where: { id }, include: { order: true } });
  }

  // ── Auto-cancel ───────────────────────────────────────────────────────────

  private async cancelForNonPayment(orderId: string) {
    // Re-read: the customer may have paid a moment ago.
    const fresh = await db(this.prisma).order.findUnique({ where: { id: orderId } });
    if (!fresh || !isPaymentExpired(fresh, new Date())) return false;
    // Through the normal status path, so the stock hold is released and the
    // history row is written exactly as for a manual cancel.
    await this.orders.updateStatus(orderId, 'cancelled', {
      reason: 'Advance payment not received before the deadline',
      changed_by: 'system',
    });
    return true;
  }

  /** Cancel every unpaid partial order past its deadline. Never one being verified. */
  async expireOverdue(): Promise<{ cancelled: string[] }> {
    const due = await db(this.prisma).order.findMany({
      where: {
        status: 'awaiting_payment',
        payment_mode: 'partial',
        payment_status: { in: ['unpaid', 'rejected'] },
        payment_deadline: { lte: new Date() },
      },
      select: { id: true, order_number: true },
      take: 100,
    });
    const cancelled: string[] = [];
    for (const o of due) {
      try {
        if (await this.cancelForNonPayment(o.id)) cancelled.push(o.order_number);
      } catch (e: any) {
        this.logger.error(`Could not auto-cancel ${o.order_number}: ${e?.message ?? e}`);
      }
    }
    if (cancelled.length) this.logger.log(`Auto-cancelled for non-payment: ${cancelled.join(', ')}`);
    return { cancelled };
  }
}
