import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ListQuery, buildCustomers, filterCustomers, phoneKey, summarise } from './crm';

const db = (c: unknown) => c as any;
const itemCount = (items: unknown) =>
  (Array.isArray(items) ? items : []).reduce((t: number, i: any) => t + (Number(i?.quantity ?? i?.qty) || 1), 0);

/**
 * Customers CRM — built live from website orders and shop (POS) sales by
 * phone number. The CrmCustomer table only holds what a person typed by hand:
 * a corrected name, email, address or a note.
 */
@Injectable()
export class CrmCustomersService {
  constructor(private readonly prisma: PrismaService) {}

  private async everyone() {
    const [orders, pos, returns, manual] = await Promise.all([
      this.prisma.order.findMany({
        select: {
          id: true, order_number: true, customer_name: true, customer_phone: true, customer_email: true,
          address: true, area: true, district: true, division: true, status: true, total: true,
          refund_amount: true, created_at: true,
        },
      }),
      this.prisma.posTransaction.findMany({
        where: { customer_phone: { not: null } },
        select: { id: true, tx_number: true, customer_name: true, customer_phone: true, total: true, status: true, created_at: true },
      }),
      this.prisma.returnExchange.findMany({
        where: { customer_phone: { not: null } },
        select: { id: true, ref_number: true, customer_phone: true, refund_amount: true, status: true, type: true, created_at: true },
      }),
      db(this.prisma).crmCustomer.findMany(),
    ]);
    return buildCustomers(orders as any, pos as any, returns as any, manual);
  }

  async list(q: ListQuery) {
    const all = await this.everyone();
    return { summary: summarise(all), rows: filterCustomers(all, q) };
  }

  /** One customer and everything they have done, newest first. */
  async profile(rawPhone: string) {
    const key = phoneKey(rawPhone);
    if (!key) throw new BadRequestException('Not a phone number.');
    const customer = (await this.everyone()).find((c) => c.phone === key);
    if (!customer) throw new NotFoundException('No customer with this phone number.');

    // Stored phones vary ("+880…", "01…"), so match on the last 10 digits then confirm.
    const tail = key.slice(-10);
    const [orders, pos, returns] = await Promise.all([
      this.prisma.order.findMany({
        where: { customer_phone: { contains: tail } },
        orderBy: { created_at: 'desc' },
        select: { id: true, order_number: true, customer_phone: true, status: true, payment_status: true, total: true, items: true, created_at: true, void_reason: true } as any,
      }),
      this.prisma.posTransaction.findMany({
        where: { customer_phone: { contains: tail } },
        orderBy: { created_at: 'desc' },
        select: { id: true, tx_number: true, customer_phone: true, status: true, total: true, items: true, created_at: true },
      }),
      this.prisma.returnExchange.findMany({
        where: { customer_phone: { contains: tail } },
        orderBy: { created_at: 'desc' },
        select: { id: true, ref_number: true, customer_phone: true, type: true, status: true, refund_amount: true, created_at: true },
      }),
    ]);
    const mine = <T extends { customer_phone?: string | null }>(rows: T[]) => rows.filter((r) => phoneKey(r.customer_phone) === key);

    return {
      customer,
      orders: mine(orders as any[]).map((o: any) => ({
        id: o.id, order_number: o.order_number, status: o.status, payment_status: o.payment_status,
        total: o.total, items: itemCount(o.items), created_at: o.created_at, void_reason: o.void_reason ?? null,
      })),
      pos: mine(pos).map((p) => ({ id: p.id, tx_number: p.tx_number, status: p.status, total: p.total, items: itemCount(p.items), created_at: p.created_at })),
      returns: mine(returns),
    };
  }

  /**
   * Save hand-entered details for a phone number — creates the record the
   * first time, updates it after. Orders are never touched.
   */
  async save(dto: { phone?: string; name?: string; email?: string; address?: string; notes?: string }) {
    const key = phoneKey(dto?.phone);
    if (!key) throw new BadRequestException('A valid phone number is required.');
    const clean = (v: unknown, max = 500) => (typeof v === 'string' ? v.trim().slice(0, max) : undefined);
    const data: Record<string, unknown> = {};
    for (const k of ['name', 'email', 'address'] as const) if (dto[k] !== undefined) data[k] = clean(dto[k], 300) || null;
    if (dto.notes !== undefined) data.notes = clean(dto.notes, 2000) || null;

    const existing = await db(this.prisma).crmCustomer.findUnique({ where: { phone: key } });
    if (existing) return db(this.prisma).crmCustomer.update({ where: { phone: key }, data });
    return db(this.prisma).crmCustomer.create({ data: { phone: key, name: (data.name as string) || key, ...data } });
  }

  /** Removes only the hand-entered details; a customer with orders stays in the list. */
  async remove(id: string) {
    const existing = await db(this.prisma).crmCustomer.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Not found.');
    return db(this.prisma).crmCustomer.delete({ where: { id } });
  }
}
