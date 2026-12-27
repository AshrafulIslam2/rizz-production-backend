/**
 * Rules of the expense system: dates, units, totals, payments, payroll.
 * Pure functions — no database, no clock except where `now` is passed in.
 */

// ── Numbers ────────────────────────────────────────────────────────────────

export const round2 = (v: number) => {
  const r = Math.round((Math.abs(v) + Number.EPSILON) * 100) / 100;
  return v < 0 ? -r || 0 : r;
};
export const round3 = (v: number) => Math.round((v + Number.EPSILON) * 1000) / 1000;
/** Half a paisa: differences smaller than this are rounding, not money. */
export const CENT = 0.005;
export const sum = <T>(rows: T[], pick: (r: T) => number) => round2(rows.reduce((t, r) => t + (pick(r) || 0), 0));
export const tk = (n: number) => `৳${round2(n || 0).toLocaleString('en-US')}`;

/** A number typed by a person. Empty → null, anything that is not a number → NaN. */
export function toNumber(v: unknown): number | null {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  const n = Number(String(v).replace(/[,৳\s]/g, ''));
  return Number.isFinite(n) ? n : NaN;
}

// ── Days and months (Bangladesh, no daylight saving) ───────────────────────

export const dhakaToday = (now: Date = new Date()) => new Date(now.getTime() + 6 * 3600_000).toISOString().slice(0, 10);

export function isDay(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}
export const isMonth = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);

export const monthOf = (day: string) => day.slice(0, 7);
export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}
export function addMonths(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number);
  const i = y * 12 + (m - 1) + n;
  return `${String(Math.floor(i / 12)).padStart(4, '0')}-${String((i % 12) + 1).padStart(2, '0')}`;
}
export const daysInMonth = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
};
export const monthStart = (month: string) => `${month}-01`;
export const monthEnd = (month: string) => `${month}-${String(daysInMonth(month)).padStart(2, '0')}`;
export const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
/** 0 = Sunday … 6 = Saturday */
export const weekdayOf = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay();
export function weekStart(day: string, startsOn = 6): string {
  return addDays(day, -((weekdayOf(day) - startsOn + 7) % 7));
}
export function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let m = from; m <= to && out.length < 1200; m = addMonths(m, 1)) out.push(m);
  return out;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const dayLabel = (day: string) => `${Number(day.slice(8, 10))} ${MONTHS[Number(day.slice(5, 7)) - 1]} ${day.slice(0, 4)}`;
export const monthLabel = (month: string, long = false) => `${(long ? MONTHS_LONG : MONTHS)[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;

export type Range = { from: string | null; to: string | null; label: string };
export const PRESETS = [
  'today', 'yesterday', 'this_week', 'last_week', 'this_month', 'last_month',
  'last_3_months', 'last_6_months', 'this_year', 'last_year', 'all', 'custom',
] as const;

/**
 * Period of a report. "This month" runs to the last day of the month so the
 * running month's salary (dated on its last day) is in it. "Last 3 months" is
 * this month and the two before it.
 */
export function presetRange(preset: string, today: string, weekStartsOn = 6, from?: string | null, to?: string | null): Range {
  const m = monthOf(today);
  const y = today.slice(0, 4);
  const span = (a: string, b: string): Range => ({ from: a, to: b, label: a === b ? dayLabel(a) : `${dayLabel(a)} – ${dayLabel(b)}` });
  switch (preset) {
    case 'today': return span(today, today);
    case 'yesterday': return span(addDays(today, -1), addDays(today, -1));
    case 'this_week': { const s = weekStart(today, weekStartsOn); return span(s, addDays(s, 6)); }
    case 'last_week': { const s = addDays(weekStart(today, weekStartsOn), -7); return span(s, addDays(s, 6)); }
    case 'this_month': return span(monthStart(m), monthEnd(m));
    case 'last_month': { const p = addMonths(m, -1); return span(monthStart(p), monthEnd(p)); }
    case 'last_3_months': return span(monthStart(addMonths(m, -2)), monthEnd(m));
    case 'last_6_months': return span(monthStart(addMonths(m, -5)), monthEnd(m));
    case 'this_year': return span(`${y}-01-01`, `${y}-12-31`);
    case 'last_year': return span(`${Number(y) - 1}-01-01`, `${Number(y) - 1}-12-31`);
    case 'custom': {
      const a = isDay(from) ? from : null;
      const b = isDay(to) ? to : null;
      if (a && b) return span(a <= b ? a : b, a <= b ? b : a);
      if (a) return { from: a, to: null, label: `From ${dayLabel(a)}` };
      if (b) return { from: null, to: b, label: `Up to ${dayLabel(b)}` };
      return { from: null, to: null, label: 'All time' };
    }
    default: return { from: null, to: null, label: 'All time' };
  }
}
export const inRange = (day: string, r: { from: string | null; to: string | null }) =>
  (!r.from || day >= r.from) && (!r.to || day <= r.to);

// ── Units ──────────────────────────────────────────────────────────────────

/** Factor to the smallest unit. One dozen is 12 pairs or 12 pieces, by material. */
export function unitBase(unit: string, countBase: string): { unit: string; factor: number } {
  switch (unit) {
    case 'Dozen': return { unit: countBase === 'pair' ? 'Pair' : 'Piece', factor: 12 };
    case 'KG': return { unit: 'Gram', factor: 1000 };
    case 'Liter': return { unit: 'Milliliter', factor: 1000 };
    default: return { unit, factor: 1 };
  }
}

/** 66 pairs → "5 Dozen 6 Pair", 1500 Gram → "1.5 KG" */
export function quantityText(baseQty: number, baseUnit: string): string {
  const n = (v: number) => round3(v).toLocaleString('en-US', { maximumFractionDigits: 3 });
  if ((baseUnit === 'Pair' || baseUnit === 'Piece') && baseQty >= 12) {
    const d = Math.floor(round3(baseQty) / 12);
    const rest = round3(baseQty - d * 12);
    return `${n(d)} Dozen${rest ? ` ${n(rest)} ${baseUnit}` : ''}`;
  }
  if (baseUnit === 'Gram' && baseQty >= 1000) return `${n(baseQty / 1000)} KG`;
  if (baseUnit === 'Milliliter' && baseQty >= 1000) return `${n(baseQty / 1000)} Liter`;
  return `${n(baseQty)} ${baseUnit}`;
}

/** "4/5, 3/4" → 4 mm × 5 sheets and 3 mm × 4 sheets. Thickness and quantity stay separate. */
export function parseThicknessShorthand(text: string): { thickness: string; qty: number }[] {
  const out: { thickness: string; qty: number }[] = [];
  for (const part of String(text ?? '').split(/[,;\n]+/)) {
    const m = part.trim().match(/^(\d+(?:\.\d+)?)\s*(?:mm)?\s*[/x×*=]\s*(\d+(?:\.\d+)?)$/i);
    if (m && Number(m[2]) > 0) out.push({ thickness: `${Number(m[1])} mm`, qty: Number(m[2]) });
  }
  return out;
}

// ── Entry lines and totals ─────────────────────────────────────────────────

export type LineInput = Record<string, unknown>;
export type CleanLine = {
  material_id: string | null; name: string; code: string | null; image: string | null;
  group_name: string | null; type_key: string | null; type_name: string | null;
  color: string | null; thickness: string | null; size: string | null;
  size_qty: Record<string, number> | null; attributes: Record<string, string> | null;
  qty: number; unit: string; base_qty: number; base_unit: string;
  unit_price: number; total: number; note: string | null;
};

const text = (v: unknown, max = 300): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

/**
 * One line of an entry. When it was bought size by size the sizes are counted in
 * pairs (or pieces) and the quantity follows from them, whatever unit the price
 * is in: 60 pairs at a price per dozen is 5 dozen.
 */
export function cleanLine(raw: LineInput, countBase: string, index: number): CleanLine | string {
  const at = `Item ${index + 1}`;
  const name = text(raw.name, 200);
  if (!name) return `${at}: name is missing.`;
  const unit = text(raw.unit, 40);
  if (!unit) return `${at} (${name}): choose a unit.`;
  const base = unitBase(unit, countBase);

  let sizeQty: Record<string, number> | null = null;
  if (raw.size_qty && typeof raw.size_qty === 'object') {
    for (const [size, v] of Object.entries(raw.size_qty as Record<string, unknown>)) {
      const n = toNumber(v);
      if (n === null || n === 0) continue;
      if (!Number.isFinite(n) || n < 0) return `${at} (${name}): quantity of size ${size} is not valid.`;
      (sizeQty ??= {})[String(size).slice(0, 20)] = round3(n);
    }
  }
  const baseQty = sizeQty ? round3(Object.values(sizeQty).reduce((t, n) => t + n, 0)) : null;
  const qtyRaw = baseQty !== null ? baseQty / base.factor : toNumber(raw.qty);
  if (qtyRaw === null || !Number.isFinite(qtyRaw) || qtyRaw <= 0) return `${at} (${name}): enter the quantity.`;
  const price = toNumber(raw.unit_price);
  if (price === null || !Number.isFinite(price) || price < 0) return `${at} (${name}): enter the unit price.`;

  let attributes: Record<string, string> | null = null;
  if (raw.attributes && typeof raw.attributes === 'object') {
    for (const [k, v] of Object.entries(raw.attributes as Record<string, unknown>)) {
      const t = text(typeof v === 'number' ? String(v) : v, 100);
      if (t) (attributes ??= {})[k.slice(0, 40)] = t;
    }
  }
  const qty = Math.round((qtyRaw + Number.EPSILON) * 1e6) / 1e6;
  return {
    material_id: text(raw.material_id, 60), name, code: text(raw.code, 60), image: text(raw.image, 600),
    group_name: text(raw.group_name, 100), type_key: text(raw.type_key, 60), type_name: text(raw.type_name, 100),
    color: text(raw.color, 60), thickness: text(raw.thickness, 40), size: text(raw.size, 40),
    size_qty: sizeQty, attributes,
    qty, unit, base_qty: baseQty ?? round3(qty * base.factor), base_unit: base.unit,
    unit_price: price, total: round2(qty * price), note: text(raw.note, 300),
  };
}

/** Total purchase − discount + additional charges = grand total. */
export function docTotals(lineTotals: number[], discount: unknown, extra: unknown) {
  const subtotal = round2(lineTotals.reduce((t, n) => t + n, 0));
  const d = toNumber(discount) ?? 0;
  const e = toNumber(extra) ?? 0;
  if (!Number.isFinite(d) || d < 0) return { error: 'Discount is not valid.' as const };
  if (!Number.isFinite(e) || e < 0) return { error: 'Additional charges are not valid.' as const };
  if (d > subtotal + CENT) return { error: 'Discount is more than the purchase.' as const };
  return { subtotal, discount: round2(d), extra_charges: round2(e), total: round2(subtotal - d + e) };
}

export const lineTitle = (l: { name: string; color?: string | null; thickness?: string | null; size?: string | null }) =>
  [l.name, l.color, l.thickness, l.size && `size ${l.size}`].filter(Boolean).join(' · ');

/** Short name of a purchase in lists: "Leather Black, SRS Sheet +2" */
export function linesTitle(lines: { name: string; color?: string | null }[]): string {
  const names = [...new Set(lines.map((l) => l.name))];
  const shown = names.slice(0, 2).join(', ');
  return names.length > 2 ? `${shown} +${names.length - 2}` : shown;
}

// ── What is paid and what is due ───────────────────────────────────────────

export type PayStatus = 'due' | 'partial' | 'paid';
export function payState(total: number, settled: number): { settled: number; due: number; pay_status: PayStatus } {
  const s = round2(settled);
  const due = round2(Math.max(0, total - s));
  return { settled: s, due, pay_status: due < CENT ? 'paid' : s > CENT ? 'partial' : 'due' };
}

/** A settlement counts from the payment day — never before the entry itself exists. */
export const settledOn = (settlementDate: string, expenseDate: string) => (settlementDate > expenseDate ? settlementDate : expenseDate);

/** Pays the oldest due first. Returns what goes where and what is left (an advance). */
export function allocateOldestFirst(dues: { id: string; due: number }[], amount: number) {
  let left = round2(amount);
  const parts: { id: string; amount: number }[] = [];
  for (const d of dues) {
    if (left < CENT) break;
    const take = round2(Math.min(left, d.due));
    if (take < CENT) continue;
    parts.push({ id: d.id, amount: take });
    left = round2(left - take);
  }
  return { parts, left };
}

/**
 * Splits several payments (cash, bKash, bank …) over several entries, in order:
 * the first payment fills the first entry, then the next one.
 */
export function splitPayments(amounts: number[], targets: { id: string; amount: number }[]) {
  const rest = targets.map((t) => ({ ...t }));
  return amounts.map((amount) => {
    let left = round2(amount);
    const parts: { id: string; amount: number }[] = [];
    for (const t of rest) {
      if (left < CENT) break;
      const take = round2(Math.min(left, t.amount));
      if (take < CENT) continue;
      parts.push({ id: t.id, amount: take });
      t.amount = round2(t.amount - take);
      left = round2(left - take);
    }
    return { amount: round2(amount), parts, left };
  });
}

/** Name of the charge in "Financial & Transaction Charges". */
export function chargeName(methodCode: string, methodName: string): string {
  if (methodCode === 'bank') return 'Bank Transfer Charge';
  if (methodCode === 'cheque') return 'Bank Service Charge';
  if (methodCode === 'cash' || methodCode === 'other') return 'Other Charges';
  return `${methodName} Transaction Charge`;
}

// ── Report headings ────────────────────────────────────────────────────────

/** The lines of the accounts. Every taka of expense is in exactly one of them. */
export const HEADS = [
  { key: 'raw_material', label: 'Raw Material Purchase', cls: 'purchase' },
  { key: 'factory_operating', label: 'Factory Operating Expenses', cls: 'operating' },
  { key: 'showroom_operating', label: 'Showroom Operating Expenses', cls: 'operating' },
  { key: 'salary', label: 'Salary', cls: 'operating' },
  { key: 'overtime', label: 'Overtime', cls: 'operating' },
  { key: 'bonus', label: 'Eid Bonus', cls: 'operating' },
  { key: 'machine_rent', label: 'Machine Rent', cls: 'operating' },
  { key: 'transport', label: 'Transport Expenses', cls: 'operating' },
  { key: 'other', label: 'Other Expenses', cls: 'operating' },
  { key: 'charges', label: 'Transaction Charges', cls: 'operating' },
  { key: 'machine_purchase', label: 'Machine Purchase', cls: 'capital' },
] as const;
export type HeadKey = (typeof HEADS)[number]['key'];
export const HEAD_LABEL: Record<string, string> = {
  ...Object.fromEntries(HEADS.map((h) => [h.key, h.label])),
  opening: 'Opening due (from before)',
  supplier_advance: 'Advance to suppliers',
  employee_advance: 'Advance to employees',
};
export const CLASS_LABEL: Record<string, string> = {
  purchase: 'Raw material (inventory purchase)', operating: 'Operating expense', capital: 'Capital expenditure (machine & asset)',
};
export const HEAD_CLASS: Record<string, string> = Object.fromEntries(HEADS.map((h) => [h.key, h.cls]));

/** Which heading an ordinary bill belongs to. The place decides; the category only when the place is neither. */
export function headFor(category: { key?: string | null; group: string }, locationType: string): string {
  if (category.key === 'machine_rent') return 'machine_rent';
  // Salaries and bonuses from before this system, entered as plain expenses.
  if (category.key === 'old_salary') return 'salary';
  if (category.key === 'old_bonus') return 'bonus';
  if (category.group === 'charges') return 'charges';
  const place = locationType === 'factory' || locationType === 'showroom' ? locationType : category.group;
  return place === 'factory' ? 'factory_operating' : place === 'showroom' ? 'showroom_operating' : 'other';
}

/** A salary entry holds two headings: the salary itself and the approved overtime. */
export function headParts(e: { head: string; total: number; meta?: any }): { head: string; amount: number }[] {
  if (e.head !== 'salary') return [{ head: e.head, amount: e.total }];
  const ot = round2(Math.min(e.total, Math.max(0, Number(e.meta?.overtime) || 0)));
  const parts = [{ head: 'salary', amount: round2(e.total - ot) }];
  if (ot > 0) parts.push({ head: 'overtime', amount: ot });
  return parts;
}

/** Money paid on a salary entry goes to the salary first, then to the overtime. */
export function settledParts(e: { head: string; total: number; meta?: any }, settledBefore: number, amount: number): { head: string; amount: number }[] {
  const parts = headParts(e);
  if (parts.length === 1) return [{ head: parts[0].head, amount: round2(amount) }];
  const salaryLeft = Math.max(0, round2(parts[0].amount - settledBefore));
  const toSalary = round2(Math.min(salaryLeft, amount));
  const out = [];
  if (toSalary > 0) out.push({ head: 'salary', amount: toSalary });
  if (amount - toSalary >= CENT) out.push({ head: 'overtime', amount: round2(amount - toSalary) });
  return out;
}

// ── Transport and landed cost ──────────────────────────────────────────────

/** Shares a transport bill over the purchases it carried, by their value. */
export function landedShares(transportTotal: number, purchases: { id: string; total: number }[]): Record<string, number> {
  const out: Record<string, number> = {};
  if (!purchases.length) return out;
  const value = purchases.reduce((t, p) => t + p.total, 0);
  let given = 0;
  purchases.forEach((p, i) => {
    const share = i === purchases.length - 1
      ? round2(transportTotal - given)
      : round2(value > 0 ? (transportTotal * p.total) / value : transportTotal / purchases.length);
    out[p.id] = share;
    given = round2(given + share);
  });
  return out;
}

// ── Payroll ────────────────────────────────────────────────────────────────

export type SalaryRules = {
  ot_days: number; ot_hours: number; ot_multiplier: number;
  bonus_percent: number; week_starts_on: number;
};
export const DEFAULT_RULES: SalaryRules = { ot_days: 30, ot_hours: 8, ot_multiplier: 1, bonus_percent: 50, week_starts_on: 6 };

export type Revision = { monthly_salary: number; effective_from: string };

/** Monthly salary in force on a day. Before the first revision, the first one counts. */
export function salaryOn(revisions: Revision[], day: string): number {
  const sorted = [...revisions].sort((a, b) => (a.effective_from < b.effective_from ? -1 : 1));
  if (!sorted.length) return 0;
  let current = sorted[0].monthly_salary;
  for (const r of sorted) if (r.effective_from <= day) current = r.monthly_salary;
  return current;
}

export type BasicPart = { from: string; to: string; days: number; monthly_salary: number; amount: number };

/**
 * Basic salary of one month: the monthly salary ÷ days in that month × days on
 * the job. A new joiner, someone who left, or a raise in the middle of the month
 * is counted by day. A full month at one salary is exactly that salary.
 */
export function basicForMonth(month: string, revisions: Revision[], joining?: string | null, resigned?: string | null): { basic: number; days: number; month_days: number; parts: BasicPart[] } {
  const total = daysInMonth(month);
  const start = joining && joining > monthStart(month) ? joining : monthStart(month);
  const end = resigned && resigned < monthEnd(month) ? resigned : monthEnd(month);
  if (start > end) return { basic: 0, days: 0, month_days: total, parts: [] };
  const parts: BasicPart[] = [];
  for (let d = start; d <= end; d = addDays(d, 1)) {
    const salary = salaryOn(revisions, d);
    const last = parts[parts.length - 1];
    if (last && last.monthly_salary === salary) { last.to = d; last.days += 1; } else parts.push({ from: d, to: d, days: 1, monthly_salary: salary, amount: 0 });
  }
  for (const p of parts) p.amount = p.days === total ? round2(p.monthly_salary) : round2((p.monthly_salary / total) * p.days);
  return { basic: sum(parts, (p) => p.amount), days: parts.reduce((t, p) => t + p.days, 0), month_days: total, parts };
}

/** Monthly salary ÷ (days × hours). Not rounded: 22,000 ÷ 240 × 20 h is 1,833.33, not 1,833.40. */
export const hourlyRate = (monthly: number, rules: Pick<SalaryRules, 'ot_days' | 'ot_hours'>) =>
  rules.ot_days > 0 && rules.ot_hours > 0 ? monthly / (rules.ot_days * rules.ot_hours) : 0;
export const overtimeAmount = (rate: number, hours: number, multiplier: number) => round2(rate * hours * multiplier);

export function salaryTotal(m: { basic: number; overtime: number; allowance: number; bonus: number; deduction: number }): number {
  return round2(Math.max(0, m.basic + m.overtime + m.allowance + m.bonus - m.deduction));
}

export const bonusAmount = (monthly: number, percent: number | null, fixed: number | null) =>
  round2(fixed !== null ? fixed : (monthly * (percent ?? 0)) / 100);

export const BONUS_TYPES: Record<string, string> = { fitr: 'Eid-ul-Fitr', adha: 'Eid-ul-Adha', other: 'Other Bonus' };

// ── Permissions ────────────────────────────────────────────────────────────

export const PERMISSIONS = ['view', 'add', 'edit', 'approve', 'pay', 'payroll', 'settings'] as const;
export type Permission = (typeof PERMISSIONS)[number];

// ── Codes ──────────────────────────────────────────────────────────────────

/** EXP + 7 → "EXP-0007" */
export const docNumber = (prefix: string, n: number) => `${prefix}-${String(n).padStart(4, '0')}`;
export const KIND_PREFIX: Record<string, string> = {
  expense: 'EXP', purchase: 'PUR', machine: 'MCH', transport: 'TRN', salary: 'SAL', bonus: 'BON', opening: 'OPN',
};
/** Material codes compare without case and spaces: "sl-001" is "SL-001". */
export const normalizeCode = (v: unknown) => String(v ?? '').trim().toUpperCase().replace(/\s+/g, '-').slice(0, 60);
