import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import type { Actor } from './expense-access';
import {
  CENT, DEFAULT_RULES, type SalaryRules, dayLabel, dhakaToday, docNumber, isDay, isMonth, payState, round2, tk, toNumber,
} from './expense-rules';

/** One writer at a time in the expense books: no two saves can work from the same balance. */
const LOCK = 7272740;

export type ExpenseSettings = SalaryRules & { owner_name: string };

export const s = (v: unknown, max = 300): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
export const strings = (v: unknown, max = 60): string[] =>
  Array.isArray(v) ? [...new Set(v.map((x) => String(x ?? '').trim().slice(0, max)).filter(Boolean))] : [];

/** Money typed by a person: never negative, two decimals. */
export function money(v: unknown, label: string, opts: { required?: boolean; min?: number } = {}): number {
  const n = toNumber(v);
  if (n === null) {
    if (opts.required) throw new BadRequestException(`${label} is required.`);
    return 0;
  }
  if (!Number.isFinite(n) || n < (opts.min ?? 0)) throw new BadRequestException(`${label} is not valid.`);
  if (n > 1_000_000_000) throw new BadRequestException(`${label} is too large.`);
  return round2(n);
}

export function dayValue(v: unknown, label: string, opts: { required?: boolean; future?: boolean } = {}): string | null {
  if (v === undefined || v === null || v === '') {
    if (opts.required) throw new BadRequestException(`${label} is required.`);
    return null;
  }
  if (!isDay(v)) throw new BadRequestException(`${label} is not a valid date.`);
  if (!opts.future && v > dhakaToday()) throw new BadRequestException(`${label} (${dayLabel(v)}) is in the future.`);
  return v;
}
export function monthValue(v: unknown, label: string, required = false): string | null {
  if (v === undefined || v === null || v === '') {
    if (required) throw new BadRequestException(`${label} is required.`);
    return null;
  }
  if (!isMonth(v)) throw new BadRequestException(`${label} is not a valid month.`);
  return v;
}

/** Same thing entered twice? The screen shows the matches and can save anyway. */
export const duplicate = (message: string, matches: unknown[]) => new ConflictException({ code: 'DUPLICATE', message, matches });

/** What every part of the expense system shares: transactions, numbers, history, settings. */
@Injectable()
export class ExpenseCore {
  constructor(private readonly prisma: PrismaService) {}

  /** The client with the expense tables (typed loosely, like the rest of the backend). */
  get db(): any { return this.prisma as any; }

  write<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    return (this.prisma as any).$transaction(async (tx: any) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK}::bigint)`;
      return fn(tx);
    }, { maxWait: 15_000, timeout: 90_000 });
  }

  async next(tx: any, key: string): Promise<number> {
    const c = await tx.expenseCounter.upsert({ where: { key }, create: { key, value: 1 }, update: { value: { increment: 1 } } });
    return c.value;
  }
  async nextNo(tx: any, prefix: string): Promise<string> {
    return docNumber(prefix, await this.next(tx, prefix));
  }

  async log(tx: any, entity: string, entity_id: string, action: string, summary: string, by: string, before?: unknown) {
    await tx.expenseHistory.create({
      data: { entity, entity_id, action, summary: summary.slice(0, 2000), by, ...(before ? { before: JSON.parse(JSON.stringify(before)) } : {}) },
    });
  }

  async settings(tx: any = this.db): Promise<ExpenseSettings> {
    const row = await tx.setting.findUnique({ where: { key: 'expense_settings' } });
    const v = row?.value && typeof row.value === 'object' ? row.value : {};
    const num = (x: unknown, d: number, min: number, max: number) => {
      const n = toNumber(x);
      return n !== null && Number.isFinite(n) && n >= min && n <= max ? n : d;
    };
    return {
      ot_days: num(v.ot_days, DEFAULT_RULES.ot_days, 1, 31),
      ot_hours: num(v.ot_hours, DEFAULT_RULES.ot_hours, 1, 24),
      ot_multiplier: num(v.ot_multiplier, DEFAULT_RULES.ot_multiplier, 0.1, 10),
      bonus_percent: num(v.bonus_percent, DEFAULT_RULES.bonus_percent, 0, 500),
      week_starts_on: num(v.week_starts_on, DEFAULT_RULES.week_starts_on, 0, 6),
      owner_name: s(v.owner_name, 80) ?? 'Owner',
    };
  }

  /** Name and contact printed on vouchers and reports, from Branding & Contact. */
  async company() {
    const b = (await this.db.setting.findUnique({ where: { key: 'branding' } }))?.value ?? {};
    const lines = String(b.contact_location ?? 'Chattogram, Bangladesh').split('\n').map((x: string) => x.trim()).filter(Boolean);
    return { name: 'RIZZ Leather', tagline: 'Pure Leather. Pure Prestige.', address: lines.join(' | '), contact: [b.contact_whatsapp_display, b.contact_email, 'rizzleather.com'].filter(Boolean).join(' · ') };
  }

  async entry(tx: any, id: string) {
    const e = await tx.expense.findUnique({ where: { id } });
    if (!e) throw new NotFoundException('Entry not found.');
    return e;
  }

  /** Paid, due and status of an entry, from its settlements. */
  async recalc(tx: any, expenseId: string) {
    const e = await tx.expense.findUnique({ where: { id: expenseId }, include: { settlements: { where: { voided_at: null } } } });
    const settled = round2(e.settlements.reduce((t: number, x: any) => t + x.amount, 0));
    const st = e.status === 'void' ? { settled, due: 0, pay_status: 'due' } : payState(e.total, settled);
    return tx.expense.update({ where: { id: expenseId }, data: st });
  }

  /**
   * An entry the system works out itself (a salary month) can become smaller than
   * what was already paid on it. The extra goes back to being an advance.
   */
  async releaseExcess(tx: any, expenseId: string, by: string) {
    const e = await tx.expense.findUnique({
      where: { id: expenseId },
      include: { settlements: { where: { voided_at: null }, orderBy: { created_at: 'desc' }, include: { payment: true } } },
    });
    let over = round2(e.settlements.reduce((t: number, x: any) => t + x.amount, 0) - e.total);
    for (const st of e.settlements) {
      if (over < CENT) break;
      const cut = round2(Math.min(over, st.amount));
      const rest = round2(st.amount - cut);
      await tx.expenseSettlement.update({ where: { id: st.id }, data: { voided_at: new Date(), void_reason: 'Entry became smaller than what was paid' } });
      if (rest > CENT) {
        await tx.expenseSettlement.create({ data: { payment_id: st.payment_id, expense_id: st.expense_id, amount: rest, date: st.date, kind: st.kind, created_by: by } });
      }
      await this.log(tx, 'payment', st.payment_id, 'released', `${tk(cut)} released from ${e.expense_no}: it is now more than the entry. Kept as advance.`, by);
      over = round2(over - cut);
    }
    return this.recalc(tx, expenseId);
  }

  /** Ties uploaded slips to the entry they were uploaded for. */
  async linkFiles(tx: any, ids: unknown, entity: string, entity_id: string) {
    const list = strings(ids, 60);
    if (!list.length) return 0;
    const r = await tx.expenseAttachment.updateMany({ where: { id: { in: list }, entity: 'draft', removed_at: null }, data: { entity, entity_id } });
    return r.count;
  }

  async location(tx: any, id: unknown, required = true): Promise<{ location_id: string | null; location_name: string | null; location_type: string }> {
    if (!id) {
      if (required) throw new BadRequestException('Choose the location (Factory, Showroom …).');
      return { location_id: null, location_name: null, location_type: 'other' };
    }
    const l = await tx.expenseLocation.findUnique({ where: { id: String(id) } });
    if (!l) throw new BadRequestException('That location was not found.');
    return { location_id: l.id, location_name: l.name, location_type: l.type };
  }

  async supplier(tx: any, id: unknown) {
    if (!id) return null;
    const sup = await tx.supplier.findUnique({ where: { id: String(id) } });
    if (!sup) throw new BadRequestException('That supplier was not found.');
    return sup;
  }
}

/** "Total ৳100 → ৳120 · Note added": what an edit changed, in words. */
export function changes(before: Record<string, any>, after: Record<string, any>, labels: Record<string, string>): string {
  const show = (k: string, v: any) => {
    if (v === null || v === undefined || v === '') return '—';
    if (typeof v === 'number' && /total|discount|charge|price|amount|salary|cost|subtotal/.test(k)) return tk(v);
    if (typeof v === 'string' && isDay(v)) return dayLabel(v);
    if (Array.isArray(v)) return v.length ? v.join(', ') : '—';
    return String(v);
  };
  const out: string[] = [];
  for (const [k, label] of Object.entries(labels)) {
    if (!(k in after)) continue;
    const a = before[k] ?? null;
    const b = after[k] ?? null;
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    out.push(`${label}: ${show(k, a)} → ${show(k, b)}`);
  }
  return out.join(' · ');
}
