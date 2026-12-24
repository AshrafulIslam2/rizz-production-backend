import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { normalizeBdPhone } from '../order-payments/payment-rules';
import {
  cleanLines,
  diffSummary,
  invoiceTotals,
  nextInvoiceNumber,
  paymentState,
} from './wholesale-rules';

const db = (c: unknown) => c as any;
const round2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;
const METHODS = ['cash', 'bank', 'bkash', 'nagad', 'other'];
const s = (v: unknown, max = 300) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

function phoneKey(raw: unknown): string | null {
  const bd = normalizeBdPhone(raw);
  if (bd) return bd;
  const d = String(raw ?? '').replace(/\D/g, '');
  return d.length >= 6 ? d : null;
}

/** "2026-12-24" (Dhaka day) or ISO → a Date; missing → now. */
function parseDate(v: unknown, label: string): Date {
  if (v === undefined || v === null || v === '') return new Date();
  const raw = String(v);
  const d = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(`${raw}T12:00:00+06:00`) : new Date(raw);
  if (Number.isNaN(d.getTime())) throw new BadRequestException(`Invalid ${label}.`);
  return d;
}

/**
 * Wholesale invoices: a client, product lines (snapshots), and payments
 * received against each invoice. Separate from online orders and the POS,
 * and never moves stock.
 */
@Injectable()
export class WholesaleService {
  constructor(private readonly prisma: PrismaService) {}

  // ── Presentation ──────────────────────────────────────────────────────────

  private present(inv: any) {
    const items = Array.isArray(inv.items) ? inv.items : [];
    const t = invoiceTotals(items, inv.discount, inv.delivery_charge);
    const payments = inv.payments ?? [];
    const st = paymentState(inv.grand_total, payments, inv.status === 'cancelled');
    const { items: count, ...sums } = t;
    return { ...inv, items, item_count: count, ...sums, grand_total: inv.grand_total, received: st.received, due: inv.status === 'cancelled' ? 0 : st.due, pay_status: st.status };
  }

  private async log(tx: any, invoice_id: string, action: string, summary: string, changed_by = 'admin') {
    await db(tx).wholesaleInvoiceHistory.create({ data: { invoice_id, action, summary: summary.slice(0, 1000), changed_by } });
  }

  // ── Clients ───────────────────────────────────────────────────────────────

  async clients(search?: string) {
    const [rows, invoices] = await Promise.all([
      db(this.prisma).wholesaleClient.findMany({ orderBy: { name: 'asc' } }),
      db(this.prisma).wholesaleInvoice.findMany({ include: { payments: true } }),
    ]);
    const q = String(search ?? '').trim().toLowerCase();
    return rows
      .filter((c: any) => !q || [c.name, c.business_name, c.phone].some((x) => String(x ?? '').toLowerCase().includes(q)))
      .map((c: any) => {
        const mine = invoices.filter((i: any) => i.client_id === c.id).map((i: any) => this.present(i)).filter((i: any) => i.status !== 'cancelled');
        return {
          ...c,
          invoices: mine.length,
          pairs: mine.reduce((t: number, i: any) => t + i.pairs, 0),
          total: round2(mine.reduce((t: number, i: any) => t + i.grand_total, 0)),
          received: round2(mine.reduce((t: number, i: any) => t + i.received, 0)),
          due: round2(mine.reduce((t: number, i: any) => t + i.due, 0)),
          last_invoice: mine.reduce((m: any, i: any) => (!m || i.invoice_date > m ? i.invoice_date : m), null),
        };
      });
  }

  /** One client: totals, every invoice with what is paid and due, every payment. */
  async ledger(id: string) {
    const client = await db(this.prisma).wholesaleClient.findUnique({ where: { id } });
    if (!client) throw new NotFoundException('Client not found.');
    const invoices = (await db(this.prisma).wholesaleInvoice.findMany({
      where: { client_id: id }, orderBy: { invoice_date: 'desc' }, include: { payments: { orderBy: { paid_at: 'desc' } } },
    })).map((i: any) => this.present(i));
    const live = invoices.filter((i: any) => i.status !== 'cancelled');
    const payments = invoices.flatMap((i: any) => i.payments.map((p: any) => ({ ...p, invoice_number: i.invoice_number })))
      .sort((a: any, b: any) => new Date(b.paid_at).getTime() - new Date(a.paid_at).getTime());
    return {
      client,
      totals: {
        invoices: live.length,
        pairs: live.reduce((t: number, i: any) => t + i.pairs, 0),
        total: round2(live.reduce((t: number, i: any) => t + i.grand_total, 0)),
        received: round2(live.reduce((t: number, i: any) => t + i.received, 0)),
        due: round2(live.reduce((t: number, i: any) => t + i.due, 0)),
      },
      invoices,
      payments,
    };
  }

  private cleanClient(dto: any) {
    const name = s(dto?.name, 150);
    const phone = phoneKey(dto?.phone);
    if (!name) throw new BadRequestException('Client name is required.');
    if (!phone) throw new BadRequestException('A valid phone number is required.');
    return { name, phone, business_name: s(dto?.business_name, 150), address: s(dto?.address, 500), note: s(dto?.note, 1000) };
  }

  async createClient(dto: any) {
    const data = this.cleanClient(dto);
    const existing = await db(this.prisma).wholesaleClient.findUnique({ where: { phone: data.phone } });
    if (existing) throw new BadRequestException(`${existing.name} already uses this phone number.`);
    return db(this.prisma).wholesaleClient.create({ data });
  }

  async updateClient(id: string, dto: any) {
    const current = await db(this.prisma).wholesaleClient.findUnique({ where: { id } });
    if (!current) throw new NotFoundException('Client not found.');
    const data = this.cleanClient({ ...current, ...dto });
    if (data.phone !== current.phone) {
      const clash = await db(this.prisma).wholesaleClient.findUnique({ where: { phone: data.phone } });
      if (clash) throw new BadRequestException(`${clash.name} already uses this phone number.`);
    }
    return db(this.prisma).wholesaleClient.update({ where: { id }, data });
  }

  /** The client for an invoice: picked, or found/created from typed details. */
  private async resolveClient(tx: any, dto: any) {
    if (dto?.client_id) {
      const c = await db(tx).wholesaleClient.findUnique({ where: { id: dto.client_id } });
      if (!c) throw new BadRequestException('Client not found.');
      // Details typed on the invoice refresh the client's record.
      const patch: any = {};
      for (const k of ['name', 'business_name', 'address'] as const) {
        const v = s(dto?.client?.[k], k === 'address' ? 500 : 150);
        if (v && v !== c[k]) patch[k] = v;
      }
      return Object.keys(patch).length ? db(tx).wholesaleClient.update({ where: { id: c.id }, data: patch }) : c;
    }
    const data = this.cleanClient(dto?.client ?? {});
    const existing = await db(tx).wholesaleClient.findUnique({ where: { phone: data.phone } });
    if (existing) return existing;
    return db(tx).wholesaleClient.create({ data });
  }

  // ── Invoices ──────────────────────────────────────────────────────────────

  async invoices(q: { search?: string; status?: string; from?: string; to?: string; client_id?: string }) {
    const rows = await db(this.prisma).wholesaleInvoice.findMany({
      where: q.client_id ? { client_id: q.client_id } : {},
      orderBy: { invoice_date: 'desc' },
      include: { payments: true },
    });
    const start = q.from ? new Date(`${q.from}T00:00:00+06:00`) : null;
    const end = q.to ? new Date(`${q.to}T23:59:59.999+06:00`) : null;
    const term = String(q.search ?? '').trim().toLowerCase();
    return rows.map((r: any) => this.present(r)).filter((i: any) => {
      const d = new Date(i.invoice_date);
      if (start && d < start) return false;
      if (end && d > end) return false;
      if (q.status === 'outstanding' && !(i.pay_status === 'due' || i.pay_status === 'partial')) return false;
      else if (q.status && q.status !== 'outstanding' && q.status !== 'all' && i.pay_status !== q.status) return false;
      if (term && ![i.invoice_number, i.client_name, i.business_name, i.client_phone].some((x) => String(x ?? '').toLowerCase().includes(term))) return false;
      return true;
    }).map(({ payments, ...rest }: any) => rest);
  }

  async invoice(id: string) {
    const inv = await db(this.prisma).wholesaleInvoice.findUnique({
      where: { id },
      include: { payments: { orderBy: { paid_at: 'asc' } }, history: { orderBy: { created_at: 'desc' } }, client: true },
    });
    if (!inv) throw new NotFoundException('Invoice not found.');
    return this.present(inv);
  }

  private buildInvoiceData(dto: any) {
    const lines = cleanLines(dto?.items);
    if (!lines.ok) throw new BadRequestException(lines.error);
    const t = invoiceTotals(lines.lines, dto?.discount, dto?.delivery_charge);
    if (t.grand_total < 0) throw new BadRequestException('Discount cannot be more than the products and delivery together.');
    return {
      items: lines.lines,
      subtotal: t.subtotal,
      discount: t.discount,
      delivery_charge: t.delivery_charge,
      grand_total: t.grand_total,
      invoice_date: parseDate(dto?.invoice_date, 'invoice date'),
      note: s(dto?.note, 2000),
    };
  }

  async createInvoice(dto: any) {
    const data = this.buildInvoiceData(dto);
    for (let attempt = 0; ; attempt++) {
      try {
        const id = await this.prisma.$transaction(async (tx) => {
          const client = await this.resolveClient(tx, dto);
          const existing = await db(tx).wholesaleInvoice.findMany({ select: { invoice_number: true } });
          const inv = await db(tx).wholesaleInvoice.create({
            data: {
              ...data,
              invoice_number: nextInvoiceNumber(existing.map((e: any) => e.invoice_number)),
              client_id: client.id,
              client_name: client.name,
              business_name: client.business_name,
              client_phone: client.phone,
              client_address: client.address,
            },
          });
          await this.log(tx, inv.id, 'created', `Created — ${data.items.length} product(s), ৳${data.grand_total.toLocaleString('en-US')}`);
          // A payment taken on the spot can be recorded with the invoice.
          const now = Number(dto?.received_now);
          if (Number.isFinite(now) && now > 0) {
            await this.addPaymentTx(tx, inv, { amount: now, method: dto?.received_method ?? 'cash', paid_at: dto?.invoice_date, note: 'Received with invoice' });
          }
          return inv.id;
        });
        return this.invoice(id);
      } catch (e: any) {
        if (e?.code !== 'P2002' || attempt >= 4) throw e;
      }
    }
  }

  async updateInvoice(id: string, dto: any) {
    const before = await this.invoice(id);
    if (before.status === 'cancelled') throw new BadRequestException('A cancelled invoice cannot be edited.');
    const data = this.buildInvoiceData({ ...before, ...dto, items: dto?.items ?? before.items });
    if (data.grand_total + 0.009 < before.received) {
      throw new BadRequestException(`৳${before.received.toLocaleString('en-US')} has already been received — the grand total cannot go below that.`);
    }
    await this.prisma.$transaction(async (tx) => {
      const client = dto?.client_id || dto?.client ? await this.resolveClient(tx, dto?.client_id ? dto : { client: dto.client }) : before.client;
      const next = {
        ...data,
        client_id: client.id,
        client_name: client.name,
        business_name: client.business_name,
        client_phone: client.phone,
        client_address: client.address,
      };
      await db(tx).wholesaleInvoice.update({ where: { id }, data: next });
      await this.log(tx, id, 'edited', diffSummary(before, { ...next, invoice_date: next.invoice_date.toISOString() }), s(dto?.changed_by, 80) ?? 'admin');
    });
    return this.invoice(id);
  }

  /** Cancel: only once nothing is received (void payments first, as refunds). */
  async cancelInvoice(id: string, reason?: string) {
    const inv = await this.invoice(id);
    if (inv.status === 'cancelled') return inv;
    if (inv.received > 0) {
      throw new BadRequestException(`৳${inv.received.toLocaleString('en-US')} has been received on this invoice. Void those payments first (record them as refunded), then cancel.`);
    }
    const why = s(reason, 300);
    if (!why) throw new BadRequestException('A reason is required to cancel an invoice.');
    await this.prisma.$transaction(async (tx) => {
      await db(tx).wholesaleInvoice.update({ where: { id }, data: { status: 'cancelled', cancel_reason: why, cancelled_at: new Date() } });
      await this.log(tx, id, 'cancelled', `Cancelled — ${why}`);
    });
    return this.invoice(id);
  }

  // ── Payments ──────────────────────────────────────────────────────────────

  private async addPaymentTx(tx: any, inv: any, dto: any) {
    const amount = round2(Number(dto?.amount));
    if (!Number.isFinite(amount) || amount <= 0) throw new BadRequestException('Amount must be more than zero.');
    const method = String(dto?.method ?? 'cash').toLowerCase();
    if (!METHODS.includes(method)) throw new BadRequestException(`Method must be one of: ${METHODS.join(', ')}.`);
    const paid = await db(tx).wholesalePayment.findMany({ where: { invoice_id: inv.id } });
    const st = paymentState(inv.grand_total, paid);
    if (amount > st.due + 0.009) {
      throw new BadRequestException(`Only ৳${st.due.toLocaleString('en-US')} is due on ${inv.invoice_number}.`);
    }
    const p = await db(tx).wholesalePayment.create({
      data: {
        invoice_id: inv.id, amount, method,
        reference: s(dto?.reference, 120), note: s(dto?.note, 500),
        paid_at: parseDate(dto?.paid_at, 'payment date'),
      },
    });
    const after = paymentState(inv.grand_total, [...paid, p]);
    await this.log(tx, inv.id, 'payment', `Received ৳${amount.toLocaleString('en-US')} by ${method}${p.reference ? ` (${p.reference})` : ''} — due now ৳${after.due.toLocaleString('en-US')}`);
    return p;
  }

  async addPayment(invoiceId: string, dto: any) {
    const inv = await db(this.prisma).wholesaleInvoice.findUnique({ where: { id: invoiceId } });
    if (!inv) throw new NotFoundException('Invoice not found.');
    if (inv.status === 'cancelled') throw new BadRequestException('This invoice is cancelled.');
    await this.prisma.$transaction((tx) => this.addPaymentTx(tx, inv, dto));
    return this.invoice(invoiceId);
  }

  /** A payment entered by mistake, or money refunded: kept, marked void. */
  async voidPayment(paymentId: string, reason?: string) {
    const p = await db(this.prisma).wholesalePayment.findUnique({ where: { id: paymentId } });
    if (!p) throw new NotFoundException('Payment not found.');
    if (p.voided_at) throw new BadRequestException('This payment is already void.');
    const why = s(reason, 300);
    if (!why) throw new BadRequestException('A reason is required.');
    await this.prisma.$transaction(async (tx) => {
      await db(tx).wholesalePayment.update({ where: { id: paymentId }, data: { voided_at: new Date(), void_reason: why } });
      await this.log(tx, p.invoice_id, 'payment_voided', `Voided ৳${p.amount.toLocaleString('en-US')} payment — ${why}`);
    });
    return this.invoice(p.invoice_id);
  }

  async payments(q: { from?: string; to?: string; client_id?: string; method?: string }) {
    const start = q.from ? new Date(`${q.from}T00:00:00+06:00`) : null;
    const end = q.to ? new Date(`${q.to}T23:59:59.999+06:00`) : null;
    const rows = await db(this.prisma).wholesalePayment.findMany({
      orderBy: { paid_at: 'desc' },
      include: { invoice: { select: { id: true, invoice_number: true, client_id: true, client_name: true, business_name: true, status: true } } },
    });
    return rows.filter((p: any) => {
      const d = new Date(p.paid_at);
      if (start && d < start) return false;
      if (end && d > end) return false;
      if (q.client_id && p.invoice?.client_id !== q.client_id) return false;
      if (q.method && p.method !== q.method) return false;
      return true;
    });
  }

  // ── Dashboard ─────────────────────────────────────────────────────────────

  async dashboard(q: { from?: string; to?: string; client_id?: string }) {
    const list = await this.invoices({ ...q, status: 'all' });
    const live = list.filter((i: any) => i.status !== 'cancelled');
    const clients = await db(this.prisma).wholesaleClient.count();
    return {
      sales: round2(live.reduce((t: number, i: any) => t + i.grand_total, 0)),
      received: round2(live.reduce((t: number, i: any) => t + i.received, 0)),
      due: round2(live.reduce((t: number, i: any) => t + i.due, 0)),
      pairs: live.reduce((t: number, i: any) => t + i.pairs, 0),
      clients,
      invoices: live.length,
      cleared: live.filter((i: any) => i.pay_status === 'cleared').length,
      partial: live.filter((i: any) => i.pay_status === 'partial').length,
      unpaid: live.filter((i: any) => i.pay_status === 'due').length,
      cancelled: list.length - live.length,
    };
  }
}
