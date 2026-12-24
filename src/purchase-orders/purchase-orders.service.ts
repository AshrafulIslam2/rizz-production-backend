import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PricingService } from '../pricing/pricing.service';
import {
  PoLine,
  cancellable,
  nextPoNumber,
  normalizeLines,
  planReceive,
  planReturn,
  statusOf,
  totals,
  untouched,
} from './po-rules';

const db = (c: unknown) => c as any;
const round2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;
const PAYMENT_METHODS = ['cash', 'bank', 'bkash', 'nagad', 'other'];

type LineInput = { variant_id?: string; qty?: number; cost?: number };

/**
 * Purchase orders: goods bought in (from a supplier or our own factory).
 * Stock moves only when pairs actually arrive or go back, each move is
 * written to the inventory ledger with the PO number, and a PO that has
 * moved stock can never be deleted.
 */
@Injectable()
export class PurchaseOrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: PricingService,
  ) {}

  /** A PO with its lines in today's shape and the figures worked out. */
  private present(po: any) {
    const lines = normalizeLines(po.items, po.status);
    // A PO with no lines (only possible in very old data) keeps the status it had.
    const status = lines.length ? statusOf(lines, po.status === 'cancelled') : po.status;
    return { ...po, items: lines, ...totals(lines), status };
  }

  async findAll(status?: string) {
    const rows = await this.prisma.purchaseOrder.findMany({
      orderBy: { created_at: 'desc' },
      include: { supplier: { select: { id: true, name: true } } },
    });
    const out = rows.map((r) => this.present(r));
    return status ? out.filter((p) => p.status === status) : out;
  }

  async findOne(id: string) {
    const po = await this.prisma.purchaseOrder.findUnique({ where: { id }, include: { supplier: true } });
    if (!po) throw new NotFoundException('Purchase order not found.');
    return this.present(po);
  }

  /** Turn what the form sent into stored lines, with names copied in for the record. */
  private async buildLines(input: LineInput[]): Promise<PoLine[]> {
    const wanted = (input ?? []).filter((l) => l?.variant_id && Number(l?.qty) > 0);
    if (!wanted.length) throw new BadRequestException('Add at least one size/colour with a quantity.');
    const ids = Array.from(new Set(wanted.map((l) => String(l.variant_id))));
    const variants = await this.prisma.productVariant.findMany({
      where: { id: { in: ids } },
      include: { product: { select: { id: true, name: true } } },
    });
    const byId = new Map(variants.map((v) => [v.id, v]));

    // One line per variant; the same variant twice is added together.
    const merged = new Map<string, PoLine>();
    for (const l of wanted) {
      const v = byId.get(String(l.variant_id));
      if (!v) throw new BadRequestException('A selected variant no longer exists. Refresh and try again.');
      const qty = Math.floor(Number(l.qty));
      const cost = Number(l.cost);
      if (!Number.isFinite(cost) || cost < 0) throw new BadRequestException('Cost per pair cannot be negative.');
      const prev = merged.get(v.id);
      if (prev) { prev.qty += qty; continue; }
      const a = (v.attributes ?? {}) as Record<string, unknown>;
      merged.set(v.id, {
        variant_id: v.id,
        product_id: v.product.id,
        product_name: v.product.name,
        label: [a.color, a.size].filter(Boolean).join(' / ') || v.variant_name,
        sku: v.sku,
        qty,
        cost: round2(cost),
        received_qty: 0,
        returned_qty: 0,
      });
    }
    return Array.from(merged.values());
  }

  async create(dto: { supplier_id?: string | null; note?: string; lines?: LineInput[]; items?: LineInput[] }) {
    const lines = await this.buildLines(dto.lines ?? dto.items ?? []);
    if (dto.supplier_id) await this.ensureSupplier(dto.supplier_id);
    // Numbered from the highest existing one, so a deleted PO never causes a
    // clash; retried for two saves in the same instant.
    for (let attempt = 0; ; attempt++) {
      const existing = await this.prisma.purchaseOrder.findMany({ select: { po_number: true } });
      try {
        const created = await this.prisma.purchaseOrder.create({
          data: {
            po_number: nextPoNumber(existing.map((e) => e.po_number)),
            supplier_id: dto.supplier_id || null,
            note: dto.note?.trim() || null,
            items: lines as unknown as Prisma.InputJsonValue,
            total_cost: totals(lines).ordered_value,
            status: 'pending',
          },
        });
        return this.findOne(created.id);
      } catch (e: any) {
        if (e?.code !== 'P2002' || attempt >= 4) throw e;
      }
    }
  }

  /** Change supplier, note or lines — only while nothing has arrived. */
  async update(id: string, dto: { supplier_id?: string | null; note?: string; lines?: LineInput[] }) {
    const po = await this.findOne(id);
    const data: any = {};
    if (dto.note !== undefined) data.note = dto.note?.trim() || null;
    if (dto.supplier_id !== undefined) {
      if (dto.supplier_id) await this.ensureSupplier(dto.supplier_id);
      data.supplier_id = dto.supplier_id || null;
    }
    if (dto.lines !== undefined) {
      if (po.status === 'cancelled' || !untouched(po.items)) {
        throw new BadRequestException('Pairs from this PO have already arrived, so its lines can no longer be changed.');
      }
      const lines = await this.buildLines(dto.lines);
      data.items = lines;
      data.total_cost = totals(lines).ordered_value;
    }
    await this.prisma.purchaseOrder.update({ where: { id }, data });
    return this.findOne(id);
  }

  /**
   * Pairs arrived. Adds them to stock (STOCK_IN, reference = PO number) in one
   * transaction with the PO itself, so a double click or two people at once
   * can never add the same pairs twice.
   *
   * update_costs: also set each variant's production cost to the PO cost.
   */
  async receive(id: string, dto: { lines?: Array<{ index: number; qty: number }>; update_costs?: boolean; changed_by?: string } = {}) {
    const raw = await this.prisma.purchaseOrder.findUnique({ where: { id } });
    if (!raw) throw new NotFoundException('Purchase order not found.');
    if (raw.status === 'cancelled') throw new BadRequestException('This purchase order is cancelled.');
    const lines = normalizeLines(raw.items, raw.status);
    const plan = planReceive(lines, dto.lines);
    if ('error' in plan) throw new BadRequestException(plan.error);
    const actor = String(dto.changed_by ?? 'admin').slice(0, 80);

    await this.prisma.$transaction(async (tx) => {
      // Claim the PO exactly as read; if anyone changed it since, stop.
      const claimed = await tx.purchaseOrder.updateMany({
        where: { id, updated_at: raw.updated_at },
        data: {
          items: plan.lines as unknown as Prisma.InputJsonValue,
          status: statusOf(plan.lines),
          received_at: new Date(),
        },
      });
      if (claimed.count !== 1) throw new ConflictException('This purchase order was just changed by someone else. Refresh and try again.');

      const history: any[] = [];
      for (const m of plan.moves) {
        const v: any = await tx.productVariant.findUnique({ where: { id: m.variant_id }, include: { product: { select: { production_price: true } } } as any });
        if (!v) throw new BadRequestException('A variant on this PO no longer exists.');
        const before = v.stock_qty;
        const after = before + m.qty;
        const data: any = { stock_qty: after };
        if (dto.update_costs && m.cost > 0 && m.cost !== v.production_price) {
          data.production_price = m.cost;
          data.cost_override = m.cost !== (v.product?.production_price ?? null);
          history.push({
            product_id: v.product_id, variant_id: v.id, field: 'production_price',
            from_value: v.production_price, to_value: m.cost, note: `From ${raw.po_number}`, changed_by: actor,
          });
        }
        await tx.productVariant.update({ where: { id: v.id }, data });
        await tx.inventoryMovement.create({
          data: {
            variant_id: v.id, type: 'STOCK_IN', quantity: m.qty, before_qty: before, after_qty: after,
            reference: raw.po_number, note: `Received from ${raw.po_number}`,
          },
        });
      }
      await this.pricing.record(history, tx);
    });
    return this.findOne(id);
  }

  /** Pairs sent back to the supplier — out of stock (STOCK_OUT), off what we owe. */
  async returnToSupplier(id: string, dto: { lines?: Array<{ index: number; qty: number }>; note?: string }) {
    const raw = await this.prisma.purchaseOrder.findUnique({ where: { id } });
    if (!raw) throw new NotFoundException('Purchase order not found.');
    const lines = normalizeLines(raw.items, raw.status);
    const plan = planReturn(lines, dto.lines ?? []);
    if ('error' in plan) throw new BadRequestException(plan.error);
    const note = dto.note?.trim();

    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.purchaseOrder.updateMany({
        where: { id, updated_at: raw.updated_at },
        data: { items: plan.lines as unknown as Prisma.InputJsonValue },
      });
      if (claimed.count !== 1) throw new ConflictException('This purchase order was just changed by someone else. Refresh and try again.');

      for (const m of plan.moves) {
        const v: any = await tx.productVariant.findUnique({ where: { id: m.variant_id } });
        if (!v) throw new BadRequestException('A variant on this PO no longer exists.');
        // Never send back pairs that are already sold or held for an order.
        const free = v.stock_qty - (v.reserved_qty ?? 0);
        if (m.qty > free) {
          throw new BadRequestException(`${plan.lines[m.index].product_name} ${plan.lines[m.index].label}: only ${Math.max(0, free)} pair(s) free on the shelf to send back.`);
        }
        await tx.productVariant.update({ where: { id: v.id }, data: { stock_qty: v.stock_qty - m.qty } });
        await tx.inventoryMovement.create({
          data: {
            variant_id: v.id, type: 'STOCK_OUT', quantity: m.qty, before_qty: v.stock_qty, after_qty: v.stock_qty - m.qty,
            reference: raw.po_number, note: `Returned to supplier — ${raw.po_number}${note ? ` — ${note}` : ''}`,
          },
        });
      }
    });
    return this.findOne(id);
  }

  /** Cancel: allowed once nothing this PO brought in is still on the shelf. */
  async cancel(id: string, reason?: string) {
    const po = await this.findOne(id);
    if (po.status === 'cancelled') return po;
    if (!cancellable(po.items)) {
      throw new BadRequestException('Pairs from this PO are still in stock. Return them to the supplier first, then cancel.');
    }
    await this.prisma.purchaseOrder.update({
      where: { id },
      data: { status: 'cancelled', cancel_reason: reason?.trim() || null, cancelled_at: new Date() } as any,
    });
    return this.findOne(id);
  }

  /** Delete: only a PO that never moved any stock. Anything else is cancelled instead. */
  async remove(id: string) {
    const po = await this.findOne(id);
    if (!untouched(po.items)) {
      throw new BadRequestException('Stock has already moved on this PO, so it is kept for the record. Cancel it instead.');
    }
    return this.prisma.purchaseOrder.delete({ where: { id } });
  }

  // ── Suppliers: what we owe ────────────────────────────────────────────────

  private async ensureSupplier(id: string) {
    const s = await this.prisma.supplier.findUnique({ where: { id } });
    if (!s) throw new BadRequestException('Supplier not found.');
    return s;
  }

  /** Every supplier with value received, paid and still due. */
  async balances() {
    const [suppliers, pos, payments] = await Promise.all([
      this.prisma.supplier.findMany({ orderBy: { name: 'asc' } }),
      this.prisma.purchaseOrder.findMany({ where: { supplier_id: { not: null } } }),
      db(this.prisma).supplierPayment.findMany(),
    ]);
    return suppliers.map((s) => {
      const mine = pos.filter((p) => p.supplier_id === s.id).map((p) => this.present(p));
      const received = round2(mine.reduce((t, p) => t + p.received_value, 0));
      const paid = round2(payments.filter((x: any) => x.supplier_id === s.id).reduce((t: number, x: any) => t + Number(x.amount || 0), 0));
      return {
        id: s.id, name: s.name, phone: s.phone,
        purchase_orders: mine.length,
        open_orders: mine.filter((p) => p.status === 'pending' || p.status === 'partial').length,
        received_value: received,
        paid,
        due: round2(received - paid),
      };
    });
  }

  /** One supplier: POs and payments, newest first. */
  async ledger(supplierId: string) {
    const s = await this.ensureSupplier(supplierId);
    const [pos, payments] = await Promise.all([
      this.prisma.purchaseOrder.findMany({ where: { supplier_id: supplierId }, orderBy: { created_at: 'desc' } }),
      db(this.prisma).supplierPayment.findMany({ where: { supplier_id: supplierId }, orderBy: { paid_at: 'desc' } }),
    ]);
    const orders = pos.map((p) => this.present(p));
    const received = round2(orders.reduce((t, p) => t + p.received_value, 0));
    const paid = round2(payments.reduce((t: number, x: any) => t + Number(x.amount || 0), 0));
    return { supplier: s, orders, payments, received_value: received, paid, due: round2(received - paid) };
  }

  async addPayment(dto: { supplier_id?: string; amount?: number; method?: string; note?: string; purchase_order_id?: string; paid_at?: string }) {
    if (!dto.supplier_id) throw new BadRequestException('Choose a supplier.');
    await this.ensureSupplier(dto.supplier_id);
    const amount = Number(dto.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new BadRequestException('Amount must be more than zero.');
    const method = String(dto.method ?? 'cash').toLowerCase();
    if (!PAYMENT_METHODS.includes(method)) throw new BadRequestException(`Method must be one of: ${PAYMENT_METHODS.join(', ')}.`);
    if (dto.purchase_order_id) {
      const po = await this.prisma.purchaseOrder.findUnique({ where: { id: dto.purchase_order_id } });
      if (!po || po.supplier_id !== dto.supplier_id) throw new BadRequestException('That PO does not belong to this supplier.');
    }
    const paidAt = dto.paid_at ? new Date(dto.paid_at) : new Date();
    if (Number.isNaN(paidAt.getTime())) throw new BadRequestException('Invalid payment date.');
    return db(this.prisma).supplierPayment.create({
      data: {
        supplier_id: dto.supplier_id,
        purchase_order_id: dto.purchase_order_id || null,
        amount: round2(amount),
        method,
        note: dto.note?.trim() || null,
        paid_at: paidAt,
      },
    });
  }

  /** For a payment entered by mistake. */
  async removePayment(id: string) {
    const p = await db(this.prisma).supplierPayment.findUnique({ where: { id } });
    if (!p) throw new NotFoundException('Payment not found.');
    return db(this.prisma).supplierPayment.delete({ where: { id } });
  }
}
