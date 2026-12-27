/**
 * The books: every total on the dashboard, in a report, in the monthly sheet and
 * in Excel comes from here, so two screens can never disagree.
 *
 *   incurred = what things cost, on the day they were bought or became payable
 *   cash     = what left an account, on the day it was paid (amount + charge)
 *   due      = incurred − settled, on any given day
 *
 * Pure functions on plain rows; the database part is in reports.service.ts.
 */
import {
  CENT, HEADS, HEAD_CLASS, type Range, addDays, headParts, inRange, monthOf, round2, settledOn, settledParts, sum, weekStart,
} from './expense-rules';

export type Settle = { id: string; payment_id: string; expense_id: string; amount: number; date: string; kind: string; created_at?: Date | string };
export type Line = {
  id: string; material_id: string | null; name: string; code: string | null; image?: string | null; group_name: string | null; type_key: string | null; type_name: string | null;
  color: string | null; thickness: string | null; size: string | null; size_qty: Record<string, number> | null; attributes?: any;
  qty: number; unit: string; base_qty: number; base_unit: string; unit_price: number; total: number;
};
export type Doc = {
  id: string; expense_no: string; kind: string; head: string; name: string; date: string; month: string | null;
  category_id: string | null; category_name: string | null; subcategory_id: string | null; subcategory_name: string | null;
  location_id: string | null; location_name: string | null; location_type: string;
  supplier_id: string | null; employee_id: string | null; party_name: string | null; machine_id: string | null;
  bill_no: string | null; description: string | null; note: string | null;
  subtotal: number; discount: number; extra_charges: number; total: number; settled: number; due: number; pay_status: string;
  meta: any; link_ids: string[]; created_by: string; created_at: Date | string; lines: Line[]; settlements: Settle[];
};
export type Pay = {
  id: string; payment_no: string; purpose: string; supplier_id: string | null; employee_id: string | null; party_name: string | null; date: string;
  method_code: string; method_name: string; account_id: string | null; account_name: string | null; amount: number; charge: number;
  charge_name: string | null; charge_note: string | null; reference: string | null; note: string | null; salary_month: string | null; week_no: number | null;
  reason: string | null; monthly_adjust: number | null; opening: boolean; created_by: string; created_at: Date | string; settlements: Settle[];
  employee?: { location_type: string; location_id: string | null } | null;
};

/** One amount on one day under one heading. */
export type Entry = { date: string; head: string; amount: number; doc: Doc | null; pay: Pay | null; what: 'incurred' | 'paid' | 'advance' | 'charge' };

export type Bucket = 'day' | 'week' | 'month' | 'year';
export const bucketOf = (day: string, by: Bucket, startsOn: number) =>
  by === 'day' ? day : by === 'week' ? weekStart(day, startsOn) : by === 'month' ? monthOf(day) : day.slice(0, 4);

const at = (x: { created_at?: Date | string }) => (x.created_at ? new Date(x.created_at).getTime() : 0);

export class Books {
  readonly byId = new Map<string, Doc>();
  readonly payById = new Map<string, Pay>();

  constructor(readonly docs: Doc[], readonly pays: Pay[]) {
    for (const d of docs) this.byId.set(d.id, d);
    for (const p of pays) this.payById.set(p.id, p);
  }

  // ── Dues ──────────────────────────────────────────────────────────────────

  /** What had been settled on an entry by the end of a day. */
  settledBy(doc: Doc, day: string | null): number {
    return sum(doc.settlements.filter((s) => !day || settledOn(s.date, doc.date) <= day), (s) => s.amount);
  }
  dueOn(doc: Doc, day: string | null): number {
    if (day && doc.date > day) return 0;
    return round2(Math.max(0, doc.total - this.settledBy(doc, day)));
  }
  outstanding(day: string | null, keep: (d: Doc) => boolean = () => true): number {
    return sum(this.docs.filter(keep), (d) => this.dueOn(d, day));
  }

  // ── Expense incurred ──────────────────────────────────────────────────────

  /** Costs by day. Opening dues are old costs, so they are not here. Charges come from the payments. */
  incurred(range: Range | { from: string | null; to: string | null }): Entry[] {
    const out: Entry[] = [];
    for (const doc of this.docs) {
      if (doc.kind === 'opening' || !inRange(doc.date, range)) continue;
      for (const p of headParts(doc)) if (p.amount) out.push({ date: doc.date, head: p.head, amount: p.amount, doc, pay: null, what: 'incurred' });
    }
    for (const pay of this.pays) {
      if (pay.opening || !(pay.charge > 0) || !inRange(pay.date, range)) continue;
      out.push({ date: pay.date, head: 'charges', amount: pay.charge, doc: null, pay, what: 'charge' });
    }
    return out;
  }

  // ── Cash ──────────────────────────────────────────────────────────────────

  private splits: Map<string, { head: string; amount: number }[]> | null = null;
  /** Which heading each settlement pays: on a salary the basic first, then the overtime. */
  private headsOf(settlementId: string): { head: string; amount: number }[] {
    if (!this.splits) {
      this.splits = new Map();
      for (const doc of this.docs) {
        let before = 0;
        for (const s of [...doc.settlements].sort((a, b) => (a.date !== b.date ? (a.date < b.date ? -1 : 1) : at(a) - at(b)))) {
          this.splits.set(s.id, settledParts(doc, before, s.amount));
          before = round2(before + s.amount);
        }
      }
    }
    return this.splits.get(settlementId) ?? [];
  }

  /** Money out by payment day: what it paid, what was advance, and the charge. */
  cash(range: Range | { from: string | null; to: string | null }): Entry[] {
    const out: Entry[] = [];
    for (const pay of this.pays) {
      if (pay.opening || !inRange(pay.date, range)) continue;
      let left = pay.amount;
      for (const s of pay.settlements) {
        if (s.kind !== 'payment') continue;
        const doc = this.byId.get(s.expense_id) ?? null;
        const parts = doc ? this.headsOf(s.id) : [{ head: 'other', amount: s.amount }];
        for (const p of parts) out.push({ date: pay.date, head: p.head, amount: p.amount, doc, pay, what: 'paid' });
        left = round2(left - s.amount);
      }
      if (left > CENT) out.push({ date: pay.date, head: pay.employee_id ? 'employee_advance' : 'supplier_advance', amount: left, doc: null, pay, what: 'advance' });
      if (pay.charge > 0) out.push({ date: pay.date, head: 'charges', amount: pay.charge, doc: null, pay, what: 'charge' });
    }
    return out;
  }

  /** The entry a payment's charge is shown next to: the first one it paid. */
  chargeDoc(pay: Pay): Doc | null {
    const s = pay.settlements.find((x) => x.kind === 'payment');
    return s ? this.byId.get(s.expense_id) ?? null : null;
  }
  chargesOn(doc: Doc, upTo: string | null): number {
    return sum([...new Set(doc.settlements.filter((s) => s.kind === 'payment').map((s) => s.payment_id))]
      .map((id) => this.payById.get(id)).filter((p): p is Pay => !!p && this.chargeDoc(p)?.id === doc.id && (!upTo || p.date <= upTo)), (p) => p.charge);
  }
  /** Cash that really went out for an entry (adjusted advances are not cash again). */
  cashOn(doc: Doc, upTo: string | null): number {
    return sum(doc.settlements.filter((s) => s.kind === 'payment' && (!upTo || s.date <= upTo)), (s) => s.amount);
  }
  methodsOn(doc: Doc): string {
    const names = doc.settlements.map((s) => (s.kind === 'advance' ? 'Advance adjusted' : this.payById.get(s.payment_id)?.method_name ?? ''));
    return [...new Set(names.filter(Boolean))].join(', ');
  }

  // ── Totals ────────────────────────────────────────────────────────────────

  static byHead(entries: Entry[]): Record<string, number> {
    const out: Record<string, number> = {};
    for (const e of entries) out[e.head] = round2((out[e.head] ?? 0) + e.amount);
    return out;
  }
  static total = (entries: Entry[]) => sum(entries, (e) => e.amount);

  static byClass(entries: Entry[]): Record<string, number> {
    const out: Record<string, number> = { purchase: 0, operating: 0, capital: 0 };
    for (const e of entries) { const c = HEAD_CLASS[e.head]; if (c) out[c] = round2(out[c] + e.amount); }
    return out;
  }

  static buckets(entries: Entry[], by: Bucket, startsOn: number): Map<string, Entry[]> {
    const out = new Map<string, Entry[]>();
    for (const e of entries) { const k = bucketOf(e.date, by, startsOn); (out.get(k) ?? out.set(k, []).get(k)!).push(e); }
    return new Map([...out].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
  }

  /**
   * One period, closed on its last day. The parts always add up:
   *   previous due − settled of it + this period's remaining due = due to date
   *   paid on this period + paid on old dues + advances + charges = cash out
   */
  close(range: { from: string; to: string }) {
    const { from, to } = range;
    const before = addDays(from, -1);
    // An opening due is an old debt, whatever day it was typed in.
    const old = (d: Doc) => d.date < from || d.kind === 'opening';
    const inside = this.docs.filter((d) => !old(d) && inRange(d.date, range));
    const earlier = this.docs.filter((d) => old(d) && d.date <= to);

    const incurred = this.incurred(range);
    const cash = this.cash(range);
    const paidNow = cash.filter((e) => e.what === 'paid');

    const settledNow = (d: Doc) => sum(d.settlements.filter((s) => { const day = settledOn(s.date, d.date); return day >= from && day <= to; }), (s) => s.amount);
    const previousDue = sum(earlier, (d) => (d.date < from ? this.dueOn(d, before) : d.total));
    const previousSettled = sum(earlier, settledNow);
    const previousSettledCash = sum(paidNow.filter((e) => e.doc && old(e.doc)), (e) => e.amount);
    const currentDue = sum(inside, (d) => this.dueOn(d, to));

    const salary = inside.filter((d) => d.head === 'salary');
    const bonus = inside.filter((d) => d.head === 'bonus');
    const adjusted = sum(this.docs.flatMap((d) => d.settlements.filter((s) => s.kind === 'advance' && d.employee_id && s.date >= from && s.date <= to)), (s) => s.amount);
    const supplierAdjusted = sum(this.docs.flatMap((d) => d.settlements.filter((s) => s.kind === 'advance' && d.supplier_id && s.date >= from && s.date <= to)), (s) => s.amount);
    const heads = Books.byHead(incurred);
    const cashHeads = Books.byHead(cash);
    return {
      heads, classes: Books.byClass(incurred), total_incurred: Books.total(incurred),
      salary: {
        incurred: round2((heads.salary ?? 0) + (heads.overtime ?? 0)), paid: sum(salary, (d) => this.settledBy(d, to)), due: sum(salary, (d) => this.dueOn(d, to)),
        cash: round2((cashHeads.salary ?? 0) + (cashHeads.overtime ?? 0)),
      },
      bonus: { incurred: sum(bonus, (d) => d.total), paid: sum(bonus, (d) => this.settledBy(d, to)), due: sum(bonus, (d) => this.dueOn(d, to)) },
      advance: { given: cashHeads.employee_advance ?? 0, adjusted, supplier_given: cashHeads.supplier_advance ?? 0, supplier_adjusted: supplierAdjusted },
      cash: {
        current: sum(paidNow.filter((e) => e.doc && !old(e.doc)), (e) => e.amount), previous: previousSettledCash,
        supplier_advance: cashHeads.supplier_advance ?? 0, employee_advance: cashHeads.employee_advance ?? 0,
        charges: sum(cash.filter((e) => e.what === 'charge'), (e) => e.amount), total: Books.total(cash),
      },
      dues: { previous: previousDue, previous_settled: previousSettled, previous_by_advance: round2(previousSettled - previousSettledCash), current: currentDue, total: round2(previousDue - previousSettled + currentDue) },
    };
  }

  // ── Balances ──────────────────────────────────────────────────────────────

  /** What is left on each payment to a supplier or employee: the advance they hold. */
  advanceLeft(pay: Pay, upTo: string | null = null): number {
    if (upTo && pay.date > upTo) return 0;
    return round2(Math.max(0, pay.amount - sum(pay.settlements.filter((s) => s.kind === 'payment' || !upTo || s.date <= upTo), (s) => s.amount)));
  }
}

export const HEAD_ORDER = HEADS.map((h) => h.key as string);
