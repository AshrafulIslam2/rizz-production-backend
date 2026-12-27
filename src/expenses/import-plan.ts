/**
 * Turns an Excel of old entries into entries for the website. Pure: it only says
 * what would be entered and what is wrong; import.service.ts does the entering.
 *
 * One row is one item. Purchase rows with the same text under "Bill" become one
 * purchase. Every row has an ID, and an ID that was entered once is never entered again.
 */
import { createHash } from 'crypto';
import { CENT, dayLabel, daysBetween, isDay, isMonth, linesTitle, monthLabel, monthOf, normalizeCode, round2, sum, tk, toNumber } from './expense-rules';
import { type Cell, NotExcel, type SheetData, type Workbook } from './xlsx-read';

export type Column = { key: string; label: string; also?: string[]; must?: boolean; width: number; help: string };
export const COLUMNS: Column[] = [
  { key: 'id', label: 'ID', width: 12, help: 'Any text, different on every row. The same ID is never entered twice, so do not change it later.' },
  { key: 'date', label: 'Date', also: ['tarikh'], must: true, width: 13, help: 'The day of the purchase or expense.' },
  { key: 'category', label: 'Category', also: ['website category'], must: true, width: 25, help: 'Raw Material Purchase, Machine & Asset, Transport Expenses, Salary (old), Eid Bonus (old) or any expense category. A name that is not on the list becomes a new category.' },
  { key: 'type', label: 'Type', width: 22, help: 'Purchase: the material type, exactly as on the Lists sheet. Other expenses: a subcategory, or empty.' },
  { key: 'name', label: 'Name', also: ['item'], width: 30, help: 'Purchase: the material. Other expenses: what it was for.' },
  { key: 'code', label: 'Code', width: 11, help: 'Material code, like SL-624. Empty = the website gives one.' },
  { key: 'color', label: 'Color', also: ['colour'], width: 12, help: 'Like Black.' },
  { key: 'thickness', label: 'Thickness', width: 11, help: 'Like 3 mm.' },
  { key: 'size', label: 'Size', width: 9, help: 'Only when one size was bought.' },
  { key: 'brand', label: 'Brand', width: 14, help: 'Brand of a new material.' },
  { key: 'qty', label: 'Quantity', also: ['qty'], width: 10, help: 'Purchase: how much. Empty = only the total is known.' },
  { key: 'unit', label: 'Unit', width: 11, help: 'Sq. Ft., Pair, Dozen, Piece, Sheet, Liter, KG …' },
  { key: 'amount', label: 'Taka', also: ['amount'], must: true, width: 13, help: 'Total of the row, not the price of one.' },
  { key: 'party', label: 'Supplier / person', also: ['supplier', 'person', 'kar nam', 'paid to'], width: 24, help: 'A supplier that is not on the list is added.' },
  { key: 'phone', label: 'Phone', also: ['mobile'], width: 15, help: 'Phone of the supplier.' },
  { key: 'method', label: 'Paid by', also: ['payment method'], width: 15, help: 'Cash, bKash, Nagad, Rocket, Bank Transfer, Cheque or Other. Write Due when nothing was paid.' },
  { key: 'paid', label: 'Paid', width: 12, help: 'Only when a part was paid: how much. Empty = all of it.' },
  { key: 'bill', label: 'Bill', width: 9, help: 'The same text on several purchase rows makes them one purchase, like B1.' },
  { key: 'place', label: 'Location', width: 12, help: 'Factory or Showroom. Empty = Factory.' },
  { key: 'month', label: 'Bill month', width: 12, help: 'When a rent, salary or electricity bill is for another month, like 2026-03.' },
  { key: 'status', label: 'Status', also: ['obostha'], width: 10, help: 'OK or empty = enter it. Check = wait. Skip = leave it out.' },
  { key: 'note', label: 'Note', width: 34, help: 'Anything worth keeping.' },
  { key: 'source', label: 'Old Excel', also: ['purono excel'], width: 24, help: 'Where the row came from. It is kept in the history of the entry.' },
];

/** Paid before Salary Management was used. They count under Salary and Eid Bonus, and are only shown to logins that may see salaries. */
export const OLD_SALARY = { key: 'old_salary', name: 'Salary (old)', group: 'factory', fields: ['month', 'payee'] };
export const OLD_BONUS = { key: 'old_bonus', name: 'Eid Bonus (old)', group: 'factory', fields: ['month', 'payee'] };
export const OLD_PAY = [OLD_SALARY, OLD_BONUS];

type Kind = 'purchase' | 'machine' | 'transport' | 'expense';
const KINDS: Record<string, string[]> = {
  purchase: ['raw material purchase', 'raw material', 'material purchase', 'purchase'],
  machine: ['machine asset', 'machine asset management', 'machine purchase', 'machine'],
  transport: ['transport expenses', 'transport expense', 'transport', 'delivery charge'],
  salary: ['salary old', 'salary purono', 'old salary', 'salary'],
  bonus: ['eid bonus old', 'eid bonus', 'bonus'],
};
const METHODS: Record<string, string> = { cash: 'cash', bkash: 'bkash', nagad: 'nagad', rocket: 'rocket', bank: 'bank', 'bank transfer': 'bank', cheque: 'cheque', check: 'cheque', other: 'other' };
const DUE = ['due', 'baki', 'credit', 'not paid', 'unpaid'];
const UNITS: Record<string, string> = {
  pcs: 'Piece', pc: 'Piece', pieces: 'Piece', pairs: 'Pair', dozens: 'Dozen', dzn: 'Dozen', ft: 'Sq. Ft.', feet: 'Sq. Ft.', sqft: 'Sq. Ft.', goj: 'Yard/Goj', gaj: 'Yard/Goj', yard: 'Yard/Goj',
  l: 'Liter', litre: 'Liter', litres: 'Liter', liters: 'Liter', ml: 'Milliliter', kgs: 'KG', gm: 'Gram', g: 'Gram', grams: 'Gram', sheets: 'Sheet', rolls: 'Roll', pkt: 'Packet', packets: 'Packet', sets: 'Set',
};
/** A purchase of which only the total is known. It counts under its type, but has no price to put in a material's price history. */
export const LOT = 'Lot';
export const OK_WORDS = ['', 'ok', 'thik', 'ready'];
export const WAIT_WORDS = ['check', 'dekho', 'lekha nosto', 'question'];
export const SKIP_WORDS = ['skip', 'bad', 'baad', 'double'];

export type Refs = {
  today: string;
  locations: { id: string; name: string; type: string; active: boolean }[];
  methods: { code: string; name: string }[];
  units: string[];
  categories: { id: string; key: string | null; name: string; group: string; parent_id: string | null; fields: string[] }[];
  types: { id: string; key: string | null; name: string; group_name: string }[];
  materials: { id: string; code: string; name: string; category_id: string }[];
  suppliers: { id: string; name: string; phone: string | null }[];
  /** Row IDs (small letters) of earlier imports that still count → the entry they went into. */
  entered: Map<string, { id: string; no: string; total: number; print: string }>;
  /** What is on the website on the days of this file, except what came from these rows. */
  there: { id: string; expense_no: string; kind: string; date: string; total: number; name: string; party_name: string | null; supplier_id: string | null }[];
  /** What Salary Management and Eid Bonus Management already hold. */
  salaries: { kind: string; month: string; date: string; party_name: string; expense_no: string }[];
};

/**
 * ready    will be entered
 * similar  looks like an entry that is already there; entered only when asked
 * waiting  marked "Check" in the file
 * skipped  marked "Skip" in the file
 * entered  came in with an earlier import
 * problem  cannot be entered as it is written
 */
export type State = 'ready' | 'similar' | 'waiting' | 'skipped' | 'entered' | 'problem';

type Type = Refs['types'][number];
export type PlanLine = {
  type: Type | null; name: string; code: string | null; color: string | null; thickness: string | null; size: string | null; brand: string | null;
  qty: number; unit: string; unit_price: number; total: number; note: string | null;
};
export type Item = {
  kind: Kind; state: 'ready' | 'similar'; rows: { at: number; id: string; said: string; source: string | null }[];
  date: string; month: string | null; place: Refs['locations'][number];
  category: { id: string | null; key: string | null; name: string; group: string } | null; sub: { id: string | null; name: string } | null;
  name: string; party: string | null; phone: string | null; method: string; method_name: string; total: number; paid: number; quantity: number; brand: string | null; note: string | null;
  lines: PlanLine[]; like: { id: string; no: string; name: string }[];
};
export type RowState = { at: number; id: string; text: string; amount: number; state: State; why: string | null };
export type NewMaterial = { name: string; code: string | null; type: Type; unit: string; brand: string | null; colors: string[]; thicknesses: string[]; sizes: string[] };
export type Plan = {
  sheet: string; rows: RowState[]; items: Item[];
  totals: Record<State, { rows: number; entries: number; amount: number }> & { file: { rows: number; amount: number } };
  /** Entered before, but the file says something else now. The website keeps what was entered. */
  changed: { id: string; no: string; rows: number[]; text: string; was: number; now: number }[];
  new_categories: string[]; new_suppliers: { name: string; phone: string | null }[]; same_phone: { name: string; goes_to: string }[]; new_materials: NewMaterial[];
};

// ── Reading cells ────────────────────────────────────────────────────────────

export const tidy = (v: unknown, max = 300) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
/** "Machine & Asset " → "machine asset" */
export const norm = (v: unknown) => tidy(v).toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '');
/** Excel drops the first zero of a phone number typed as a number. */
export function phoneOf(v: Cell): string | null {
  const t = tidy(v, 40); const d = digits(t);
  if (d.length === 10 && d.startsWith('1')) return `0${d}`;
  if (d.length === 13 && d.startsWith('8801')) return d.slice(2);
  return t || null;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const year = (y: string) => (y.length === 2 ? `20${y}` : y);
const make = (y: string, m: number, d: string) => { const t = `${year(y)}-${String(m).padStart(2, '0')}-${d.padStart(2, '0')}`; return isDay(t) ? t : undefined; };
/** A date cell, or a date written as text (day first). Empty → null, not a date → undefined. */
export function dayOf(v: Cell, date1904 = false): string | null | undefined {
  if (v === null) return null;
  if (typeof v === 'number') {
    const n = Math.floor(v) + (date1904 ? 1462 : 0);
    return n >= 36_526 && n < 73_051 ? new Date((n - 25_569) * 86_400_000).toISOString().slice(0, 10) : undefined;
  }
  const t = tidy(v);
  let m = t.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T ].*)?$/);
  if (m) return make(m[1], Number(m[2]), m[3]);
  m = t.match(/^(\d{1,2})[-/. ](\d{1,2})[-/. ](\d{4}|\d{2})$/);
  if (m) return make(m[3], Number(m[2]), m[1]);
  m = t.match(/^(\d{1,2})[- ]([a-z]{3})[a-z]*\.?,?[- ](\d{4}|\d{2})$/i);
  if (m) return make(m[3], MONTHS.indexOf(m[2].toLowerCase()) + 1, m[1]);
  return undefined;
}
export function monthOfCell(v: Cell, date1904 = false): string | null | undefined {
  if (v === null) return null;
  const t = tidy(v);
  let m = t.match(/^(\d{4})-(\d{1,2})$/);
  if (m) { const x = `${m[1]}-${m[2].padStart(2, '0')}`; return isMonth(x) ? x : undefined; }
  m = t.match(/^([a-z]{3})[a-z]*\.?[-, ]+(\d{4}|\d{2})$/i);
  if (m && MONTHS.includes(m[1].toLowerCase())) return `${year(m[2])}-${String(MONTHS.indexOf(m[1].toLowerCase()) + 1).padStart(2, '0')}`;
  const day = dayOf(v, date1904);
  return day ? monthOf(day) : undefined;
}

/** The price of one, with just enough decimals that quantity × price gives the total back. */
export function unitPrice(total: number, qty: number): number {
  for (let d = 2; d < 10; d++) { const p = Number((total / qty).toFixed(d)); if (round2(p * qty) === total) return p; }
  return total / qty;
}

// ── Finding the table ────────────────────────────────────────────────────────

type Row = { at: number; id: string; auto: boolean; said: string; cells: Record<string, Cell> };

const sha = (text: string) => createHash('sha1').update(text).digest('hex').slice(0, 16);
const SAID = COLUMNS.map((c) => c.key).filter((k) => !['id', 'bill', 'status', 'note', 'source'].includes(k));
/** What the rows of an entry said when it was entered, to notice a later change. */
export const printOf = (rows: { id: string; said: string }[]) => sha(rows.map((r) => `${r.id}=${r.said}`).sort().join('\n'));

/** The first sheet that has all the columns that must be there, and the rows under its heading. A column the sheet does not have is an empty cell. */
export function findTable(book: Workbook, columns: Column[]): { sheet: SheetData; rows: { at: number; cells: Record<string, Cell>; raw: Cell[] }[] } | { sheet: null; missing: string[]; found: boolean } {
  const names = new Map<string, string>();
  for (const c of columns) for (const n of [c.label, ...(c.also ?? [])]) names.set(norm(n), c.key);
  const must = columns.filter((c) => c.must);
  let best: string[] = [];
  for (const sheet of book.sheets) {
    for (const [i, head] of sheet.rows.slice(0, 15).entries()) {
      const at = new Map<string, number>();
      head.cells.forEach((v, col) => { const k = names.get(norm(v)); if (k && !at.has(k)) at.set(k, col); });
      if (!must.every((c) => at.has(c.key))) { if (at.size > best.length) best = [...at.keys()]; continue; }
      return { sheet, rows: sheet.rows.slice(i + 1).map((r) => ({ at: r.n, raw: r.cells, cells: Object.fromEntries(columns.map((c) => [c.key, r.cells[at.get(c.key) ?? -1] ?? null])) })) };
    }
  }
  return { sheet: null, missing: must.filter((c) => !best.includes(c.key)).map((c) => c.label), found: best.length > 0 };
}

export const hasEntries = (book: Workbook) => !!findTable(book, COLUMNS).sheet;

function findRows(book: Workbook): { sheet: string; rows: Row[] } {
  const table = findTable(book, COLUMNS);
  if (!table.sheet) {
    throw new NotExcel(`No sheet of this file has the columns ${COLUMNS.filter((c) => c.must).map((c) => c.label).join(', ')}${table.found ? ` (missing: ${table.missing.join(', ')})` : ''}. Put the entries in the format of "Empty format" first.`);
  }
  const rows: Row[] = [];
  const seen = new Map<string, number>();
  for (const { at, cells, raw } of table.rows) {
    if (['date', 'category', 'name', 'amount'].every((k) => cells[k] === null)) continue;
    // A total typed under the list is not an entry.
    if (cells.date === null && cells.category === null && raw.some((v) => ['total', 'mot', 'grand total'].includes(norm(v)))) continue;
    const said = SAID.map((k) => tidy(cells[k])).join('|');
    let id = tidy(cells.id, 60); const auto = !id;
    if (auto) {
      // Without an ID the row is known by what is written in it. Two rows that say exactly the same are two entries.
      const nth = (seen.get(said) ?? 0) + 1; seen.set(said, nth);
      id = `auto-${sha(said)}${nth > 1 ? `-${nth}` : ''}`;
    }
    rows.push({ at, id, auto, said, cells });
  }
  return { sheet: table.sheet.name, rows };
}

/** The row IDs and the first and last day of a file: what has to be looked up before planning. */
export function outline(book: Workbook): { ids: string[]; from: string | null; to: string | null } {
  const { rows } = findRows(book);
  const days = rows.map((r) => dayOf(r.cells.date, book.date1904)).filter((d): d is string => !!d).sort();
  return { ids: rows.map((r) => r.id), from: days[0] ?? null, to: days[days.length - 1] ?? null };
}

// ── Planning ─────────────────────────────────────────────────────────────────

type Draft = Row & { state: State; why: string | null; amount: number; bill: string; text: string; item?: Item };

export function plan(book: Workbook, refs: Refs): Plan {
  const { sheet, rows } = findRows(book);
  const count = new Map<string, number[]>();
  for (const r of rows) count.set(r.id.toLowerCase(), [...(count.get(r.id.toLowerCase()) ?? []), r.at]);

  const drafts: Draft[] = rows.map((r) => {
    const amount = toNumber(r.cells.amount);
    const d: Draft = { ...r, state: 'ready', why: null, amount: amount !== null && Number.isFinite(amount) ? round2(amount) : 0, bill: norm(r.cells.bill), text: tidy(r.cells.name) || [tidy(r.cells.category), tidy(r.cells.party)].filter(Boolean).join(' — ') || 'No name' };
    const no = refs.entered.get(r.id.toLowerCase())?.no;
    const status = norm(r.cells.status);
    if (no) return { ...d, state: 'entered', why: no };
    if (SKIP_WORDS.includes(status)) return { ...d, state: 'skipped', why: tidy(r.cells.note) || null };
    const twins = count.get(r.id.toLowerCase())!;
    if (twins.length > 1) return { ...d, state: 'problem', why: `The ID ${r.id} is on rows ${twins.join(' and ')}. Every row needs its own ID.` };
    if (WAIT_WORDS.includes(status)) return { ...d, state: 'waiting', why: tidy(r.cells.note) || 'Marked "Check" in the file.' };
    if (!OK_WORDS.includes(status)) return { ...d, state: 'problem', why: `Status "${tidy(r.cells.status)}" is not known. Write OK, Check or Skip.` };
    const item = read(d, refs, book.date1904);
    return typeof item === 'string' ? { ...d, state: 'problem', why: item } : { ...d, item };
  });

  const old = new Map<string, Draft[]>();
  for (const d of drafts) { const e = refs.entered.get(d.id.toLowerCase()); if (e) old.set(e.id, [...(old.get(e.id) ?? []), d]); }
  const changed = [...old.values()].flatMap((mine) => {
    const e = refs.entered.get(mine[0].id.toLowerCase())!;
    const kept = mine.filter((d) => !SKIP_WORDS.includes(norm(d.cells.status)));
    return printOf(kept) === e.print ? [] : [{ id: e.id, no: e.no, rows: mine.map((d) => d.at), text: [...new Set(mine.map((d) => d.text))].join(', ').slice(0, 200), was: e.total, now: sum(kept, (d) => d.amount) }];
  });

  // Rows of one bill go in together or not at all: a purchase with a missing item would have the wrong total.
  const items: Item[] = [];
  const bills = new Map<string, Draft[]>();
  for (const d of drafts) if (d.bill && d.state !== 'skipped') bills.set(d.bill, [...(bills.get(d.bill) ?? []), d]);
  for (const d of drafts) {
    if (!d.item) continue;
    const mates = d.item.kind === 'purchase' && d.bill ? bills.get(d.bill)! : [d];
    if (mates.length === 1) { items.push(d.item); continue; }
    if (mates.find((m) => m.item) !== d) continue; // done with the first row of the bill
    const bill = tidy(d.cells.bill);
    const stop = (state: State, why: (m: Draft) => string) => { for (const m of mates) if (m.item) { m.state = state; m.why = why(m); m.item = undefined; } };
    const wrong = mates.find((m) => m.state === 'problem'); const wait = mates.find((m) => m.state === 'waiting'); const done = mates.find((m) => m.state === 'entered');
    if (done) { stop('problem', () => `Bill ${bill} is already entered as ${done.why}. Add this item there, or write another Bill for it.`); continue; }
    if (wrong) { stop('problem', () => `Row ${wrong.at} of the same bill (${bill}) has a problem.`); continue; }
    if (wait) { stop('waiting', () => `Row ${wait.at} of the same bill (${bill}) waits for an answer.`); continue; }
    const odd = mates.find((m) => m.item!.kind !== 'purchase' || m.item!.date !== d.item!.date || norm(m.item!.party) !== norm(d.item!.party) || m.item!.place.id !== d.item!.place.id || (m.item!.method !== d.item!.method && m.item!.paid > 0 && d.item!.paid > 0));
    if (odd) { stop('problem', () => `The rows of bill ${bill} do not have the same date, supplier, location and Paid by (row ${d.at} and row ${odd.at}). Write a different Bill where it is another purchase.`); continue; }
    const all = mates.map((m) => m.item!);
    const paid = all.find((x) => x.paid > 0) ?? d.item;
    const whole: Item = {
      ...d.item, rows: all.flatMap((x) => x.rows), lines: all.flatMap((x) => x.lines), total: sum(all, (x) => x.total), paid: sum(all, (x) => x.paid),
      method: paid.method, method_name: paid.method_name, phone: all.find((x) => x.phone)?.phone ?? null, note: null,
    };
    whole.name = linesTitle(whole.lines);
    for (const m of mates) m.item = whole;
    items.push(whole);
  }

  const rowsOf = new Map<Item, Draft[]>();
  for (const d of drafts) if (d.item) { const l = rowsOf.get(d.item); if (l) l.push(d); else rowsOf.set(d.item, [d]); }
  const known = refs.suppliers.map((x) => ({ ...x })); const new_suppliers: Plan['new_suppliers'] = []; const same_phone = new Map<string, string>();
  const materials = refs.materials.map((x) => ({ ...x, fresh: null as NewMaterial | null })); const new_materials: NewMaterial[] = [];
  /** New categories, spelled the way they were first written. */
  const cats = new Map<string, string>();
  const first = (key: string, name: string) => { if (!cats.has(key)) cats.set(key, name); return cats.get(key)!; };
  const new_categories: string[] = [];
  const good: Item[] = [];
  for (const item of items) {
    const mine = rowsOf.get(item)!;
    const bad = (why: string) => { for (const m of mine) { m.state = 'problem'; m.why = why; m.item = undefined; } };
    if (item.kind === 'purchase' && item.paid < item.total - CENT && !item.party) { bad(`${tk(item.total - item.paid)} stays due. Write the supplier it is due to.`); continue; }
    if (OLD_PAY.some((o) => o.key === item.category?.key)) {
      const bonus = item.category!.key === OLD_BONUS.key;
      // Two Eids of one year are more than two months apart.
      const twice = refs.salaries.find((x) => norm(x.party_name) === norm(item.party) && (bonus ? x.kind === 'bonus' && Math.abs(daysBetween(x.date, item.date)) <= 30 : x.kind === 'salary' && x.month === item.month));
      if (twice) { bad(`The ${bonus ? 'Eid bonus' : 'salary'} of ${item.party} for ${monthLabel(item.month!, true)} is already in ${bonus ? 'Eid Bonus' : 'Salary'} Management (${twice.expense_no}).`); continue; }
    }
    const clash = item.lines.map((l) => { const m = l.code ? materials.find((x) => x.code === l.code) : null; return m && l.type && m.category_id !== l.type.id ? `Code ${l.code} is already used by ${m.name}.` : null; }).find(Boolean);
    if (clash) { bad(clash); continue; }

    let supplier: { id: string } | null = null;
    if (item.party && (item.kind === 'purchase' || item.kind === 'machine')) {
      let s = findSupplier(known, item);
      if (!s) { s = { id: `new:${known.length}`, name: item.party, phone: item.phone }; known.push(s); new_suppliers.push({ name: s.name, phone: s.phone }); }
      else if (norm(s.name) !== norm(item.party)) same_phone.set(item.party, s.name);
      supplier = s;
    }
    for (const l of item.lines) {
      if (!l.type || l.unit === LOT) continue;
      let m = findMaterial(materials, l);
      if (!m) {
        const fresh: NewMaterial = { name: l.name, code: l.code, type: l.type, unit: l.unit, brand: l.brand, colors: [], thicknesses: [], sizes: [] };
        m = { id: `new:${materials.length}`, code: l.code ?? '', name: l.name, category_id: l.type.id, fresh };
        materials.push(m); new_materials.push(fresh);
      }
      if (m.fresh) for (const [list, v] of [[m.fresh.colors, l.color], [m.fresh.thicknesses, l.thickness], [m.fresh.sizes, l.size]] as const) if (v && !list.some((x) => norm(x) === norm(v))) list.push(v);
    }
    if (item.category && !item.category.id) {
      item.category.name = first(`${item.category.group}|${norm(item.category.name)}`, item.category.name);
      if (!new_categories.includes(item.category.name)) new_categories.push(item.category.name);
    }
    if (item.sub && !item.sub.id) {
      item.sub.name = first(`${item.category!.group}|${norm(item.category!.name)}|${norm(item.sub.name)}`, item.sub.name);
      const name = `${item.category!.name} › ${item.sub.name}`;
      if (!new_categories.includes(name)) new_categories.push(name);
    }

    item.like = refs.there.filter((e) => e.date === item.date && e.kind === item.kind && Math.abs(e.total - item.total) < CENT && (!e.supplier_id || !supplier || e.supplier_id === supplier.id))
      .map((e) => ({ id: e.id, no: e.expense_no, name: [e.name, e.party_name].filter(Boolean).join(' — ') }));
    if (item.like.length) { item.state = 'similar'; for (const m of mine) { m.state = 'similar'; m.why = `Same day and amount as ${item.like.map((x) => x.no).join(', ')}`; } }
    good.push(item);
  }

  const of = (state: State) => {
    const mine = drafts.filter((d) => d.state === state);
    return { rows: mine.length, entries: new Set(mine.map((d) => d.item ?? d)).size, amount: sum(mine, (d) => d.amount) };
  };
  const totals: Plan['totals'] = {
    ready: of('ready'), similar: of('similar'), waiting: of('waiting'), skipped: of('skipped'), entered: of('entered'), problem: of('problem'),
    file: { rows: drafts.length, amount: sum(drafts, (d) => d.amount) },
  };
  return {
    sheet, items: good.sort((a, b) => (a.date !== b.date ? (a.date < b.date ? -1 : 1) : a.rows[0].at - b.rows[0].at)), totals,
    rows: drafts.map((d) => ({ at: d.at, id: d.auto ? '' : d.id, text: d.text, amount: d.amount, state: d.state, why: d.why })),
    changed, new_categories, new_suppliers, same_phone: [...same_phone].map(([name, goes_to]) => ({ name, goes_to })), new_materials,
  };
}

/** The same phone or the same name is the same supplier. */
export const findSupplier = <T extends { name: string; phone: string | null }>(list: T[], x: { party: string | null; phone: string | null }): T | undefined => {
  const d = digits(x.phone).slice(-10);
  return list.find((s) => norm(s.name) === norm(x.party)) ?? (d.length === 10 ? list.find((s) => digits(s.phone).slice(-10) === d) : undefined);
};
/** By its code when one is written, else by its name within the same type. */
export const findMaterial = <T extends { code: string; name: string; category_id: string }>(list: T[], l: { code: string | null; name: string; type: { id: string } | null }): T | undefined =>
  list.find((m) => (l.code ? m.code === l.code : m.category_id === l.type?.id && norm(m.name) === norm(l.name)));

/** The payment method a person wrote. Nothing written = "Other". */
export function methodOf<T extends { code: string; name: string }>(methods: T[], written: unknown): T | undefined {
  const how = norm(written);
  const code = how ? methods.find((m) => norm(m.name) === how || norm(m.code) === how)?.code ?? METHODS[how] : 'other';
  return methods.find((m) => m.code === code);
}

/** One row as an entry of its own, or what is wrong with it. */
function read(d: Draft, refs: Refs, date1904: boolean): Item | string {
  const c = d.cells;
  const cell = (k: string, max = 300) => tidy(c[k], max) || null;

  const date = dayOf(c.date, date1904);
  if (date === null) return 'The date is missing.';
  if (date === undefined) return `"${tidy(c.date)}" is not a date. Write it like 23/04/2026.`;
  if (date > refs.today) return `The date (${dayLabel(date)}) is in the future.`;
  const amount = toNumber(c.amount);
  if (amount === null) return 'The Taka cell is empty.';
  if (!Number.isFinite(amount) || typeof c.amount === 'boolean') return `"${tidy(c.amount)}" is not an amount.`;
  if (amount < CENT) return 'The amount must be more than zero.';
  if (amount > 1_000_000_000) return 'The amount is too large.';
  const total = round2(amount);

  const where = norm(c.place);
  const place = where ? refs.locations.find((l) => norm(l.name) === where) ?? refs.locations.find((l) => l.type === where)
    : refs.locations.find((l) => l.type === 'factory' && l.active) ?? refs.locations.find((l) => l.type === 'factory');
  if (!place) return where ? `Location "${tidy(c.place)}" is not on the list.` : 'There is no Factory location in Settings.';

  const how = norm(c.method);
  const due = DUE.includes(how);
  // Nothing written about the payment: it is paid, by "Other".
  const method = methodOf(refs.methods, due ? '' : how);
  if (!method) return `Paid by "${tidy(c.method)}" is not on the list. Write Cash, bKash, Nagad, Rocket, Bank Transfer, Cheque, Other or Due.`;
  const part = toNumber(c.paid);
  if (part !== null && (!Number.isFinite(part) || part < 0)) return `"${tidy(c.paid)}" under Paid is not an amount.`;
  if (part !== null && part > total + CENT) return `Paid (${tk(part)}) is more than the total (${tk(total)}).`;
  const paid = due ? round2(part ?? 0) : part === null ? total : round2(part);

  const asked = norm(c.category);
  if (!asked) return 'The category is missing.';
  const pay = KINDS.salary.includes(asked) ? OLD_SALARY : KINDS.bonus.includes(asked) ? OLD_BONUS : null;
  const kind: Kind = KINDS.purchase.includes(asked) ? 'purchase' : KINDS.machine.includes(asked) ? 'machine' : KINDS.transport.includes(asked) ? 'transport' : 'expense';
  const month = monthOfCell(c.month, date1904);
  if (month === undefined) return `"${tidy(c.month)}" is not a month. Write it like 2026-04.`;
  const quantity = toNumber(c.qty);
  if (quantity !== null && (!Number.isFinite(quantity) || quantity <= 0)) return `Quantity "${tidy(c.qty)}" is not valid.`;
  const name = cell('name', 200);
  const party = cell('party', 150);

  const item: Item = {
    kind, state: 'ready', rows: [{ at: d.at, id: d.id, said: d.said, source: cell('source', 200) }], date, month: null, place, category: null, sub: null, name: name ?? tidy(c.category), party, phone: phoneOf(c.phone),
    method: method.code, method_name: due && !paid ? 'Not paid' : !how ? 'Not written' : method.name, total, paid, quantity: quantity ?? 1, brand: cell('brand', 100), note: cell('note', 1000), lines: [], like: [],
  };

  if (kind === 'purchase') {
    if (!name) return 'Write the name of the material.';
    const asType = norm(c.type);
    const type = asType ? refs.types.find((t) => norm(t.name) === asType) ?? null : null;
    if (asType && !type) return `"${tidy(c.type)}" is not a material type. The names are on the Lists sheet of the empty format.`;
    const u = norm(c.unit);
    const unit = u ? refs.units.find((x) => norm(x) === u) ?? UNITS[u] ?? (u === 'lot' ? LOT : null) : quantity === null ? LOT : null;
    if (!unit) return u ? `Unit "${tidy(c.unit)}" is not on the list.` : 'Write the unit of the quantity.';
    const qty = quantity ?? 1;
    item.lines = [{
      type, name: name.slice(0, 150), code: normalizeCode(c.code) || null, color: cell('color', 60), thickness: thick(cell('thickness', 40)), size: cell('size', 20), brand: item.brand,
      qty, unit, unit_price: unitPrice(total, qty), total, note: item.note,
    }];
    item.name = linesTitle(item.lines); item.note = null;
    return item;
  }
  if (kind === 'machine') {
    if (!name) return 'Write the name of the machine.';
    if (!Number.isInteger(item.quantity) || round2(round2(total / item.quantity) * item.quantity) !== total) return 'The price of one machine does not come out even. Write each machine on its own row.';
    return item;
  }
  if (kind === 'transport') return item;

  if (pay) {
    const cat = refs.categories.find((x) => x.key === pay.key);
    const of = month ?? monthOf(date);
    return { ...item, name: name ?? (pay === OLD_SALARY ? `Salary — ${monthLabel(of, true)}` : 'Eid bonus'), month: of, category: { ...pay, id: cat?.id ?? null, name: cat?.name ?? pay.name } };
  }
  const group = place.type === 'factory' || place.type === 'showroom' ? place.type : 'general';
  const main = refs.categories.filter((x) => !x.parent_id && !OLD_PAY.some((o) => o.key === x.key));
  const called = main.filter((x) => norm(x.name) === asked);
  const found = (group === 'showroom' ? main.find((x) => norm(x.name) === `showroom ${asked}`) : undefined) ?? called.find((x) => x.group === group) ?? called[0];
  const sub = cell('type', 100);
  item.category = found ? { id: found.id, key: found.key, name: found.name, group: found.group } : { id: null, key: null, name: tidy(c.category, 100), group };
  item.sub = sub ? { id: refs.categories.find((x) => x.parent_id && x.parent_id === found?.id && norm(x.name) === norm(sub))?.id ?? null, name: sub } : null;
  item.month = found?.fields.includes('month') ? month ?? monthOf(date) : month;
  if (quantity !== null && !norm(item.name).includes(norm(c.qty))) item.name = `${item.name} (${tidy(c.qty)}${cell('unit') ? ` ${cell('unit')}` : ''})`.slice(0, 200);
  return item;
}
const thick = (v: string | null) => (v && /^\d+(\.\d+)?$/.test(v) ? `${v} mm` : v?.replace(/^(\d+(?:\.\d+)?)\s*mm$/i, '$1 mm') ?? null);
