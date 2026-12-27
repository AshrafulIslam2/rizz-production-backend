/** Turns the books into the tables of each report. Pure: the same rows go to the screen, print, Excel and CSV. */
import { Books, type Bucket, type Doc, type Entry, HEAD_ORDER, type Line, type Pay } from './books';
import {
  BONUS_TYPES, CENT, CLASS_LABEL, HEADS, HEAD_LABEL, type Range, addDays, dayLabel, daysBetween, inRange, landedShares,
  monthLabel, quantityText, round2, round3, sum, tk, unitBase,
} from './expense-rules';
import type { Col, Table } from './report-types';

export type Ctx = {
  books: Books; range: Range; today: string; weekStartsOn: number; basis: 'expense' | 'payment';
  /** The filters chosen on the screen */
  keepDoc: (d: Doc) => boolean; keepLine: (l: Line) => boolean; keepPay: (p: Pay) => boolean;
  /** For amounts without an entry of their own: advances and charges */
  keepLoose: (p: Pay) => boolean;
  suppliers: any[]; employees: any[]; machines: any[]; overtime: any[]; voided: { docs: any[]; pays: any[] }; slips: Map<string, string>;
  supplierId?: string | null;
};
type Built = { tables: Table[]; notes: string[]; cards: { label: string; value: number; type?: 'int' }[] };

const PLACE: Record<string, string> = { factory: 'Factory', showroom: 'Showroom', other: 'Other' };
export const STATUS_TEXT: Record<string, string> = { due: 'Due', partial: 'Partial Paid', paid: 'Paid' };
const money = (key: string, label: string, total = true): Col => ({ key, label, type: 'money', total, width: 14 });
const text = (key: string, label: string, width = 18): Col => ({ key, label, type: 'text', width });
const date = (key = 'date', label = 'Date'): Col => ({ key, label, type: 'date', width: 13 });
const int = (key: string, label: string): Col => ({ key, label, type: 'int', width: 9, total: true });

export const attr = (l: { attributes?: any }, ...keys: string[]) => keys.map((k) => l.attributes?.[k]).filter(Boolean).join(', ');
const category = (d: Doc) => (d.kind === 'expense' && d.subcategory_name ? `${d.category_name} › ${d.subcategory_name}` : d.category_name ?? HEAD_LABEL[d.head] ?? '');
const place = (d: { location_name: string | null; location_type: string }) => d.location_name ?? PLACE[d.location_type] ?? '';
const byDate = (a: { date: string; created_at?: any }, b: { date: string; created_at?: any }) => (a.date !== b.date ? (a.date < b.date ? -1 : 1) : new Date(a.created_at ?? 0).getTime() - new Date(b.created_at ?? 0).getTime());
const payFor = (p: Pay, books: Books) => {
  if (p.purpose === 'salary') return `Salary ${p.salary_month ? monthLabel(p.salary_month) : ''}${p.week_no ? `, week ${p.week_no}` : ''}`.trim();
  if (p.purpose === 'advance') return `Employee advance${p.reason ? ` — ${p.reason}` : ''}`;
  if (p.purpose === 'supplier_advance') return 'Supplier advance';
  const docs = p.settlements.filter((s) => s.kind === 'payment').map((s) => books.byId.get(s.expense_id)).filter(Boolean) as Doc[];
  return docs.map((d) => `${d.expense_no} ${d.name}`).join('; ') || (p.supplier_id ? 'Supplier advance' : p.employee_id ? 'Employee advance' : 'Payment');
};

// ── The full entry list (All Expenses sheet, Detailed report) ────────────────

export const FULL_COLS: Col[] = [
  { key: 'serial', label: 'Serial', type: 'int', width: 7 }, text('no', 'Expense ID', 13), date(), text('category', 'Expense Category', 24), text('name', 'Expense / Material Name', 32),
  text('code', 'Material Code', 13), text('party', 'Supplier / Employee', 22), text('place', 'Factory / Showroom', 13), text('variant', 'Color / Thickness', 18),
  { key: 'qty', label: 'Quantity', type: 'qty', width: 10 }, text('unit', 'Unit', 10), money('price', 'Unit Price', false), money('incurred', 'Total Expense Incurred'),
  money('paid', 'Total Paid'), money('due', 'Remaining Due'), text('method', 'Payment Method', 18), money('charge', 'Transaction Charge'), money('outflow', 'Total Cash Outflow'),
  text('status', 'Payment Status', 13), text('receipt', 'Receipt Reference', 18), text('note', 'Note', 28),
];

/**
 * One row per item. Paid, due, charge and cash are on the first row of an entry
 * only, so every column adds up. Charges of the period follow as their own rows.
 */
export function fullRows(ctx: Pick<Ctx, 'books' | 'slips'>, docs: Doc[], charges: Pay[], upTo: string | null): Record<string, any>[] {
  const { books, slips } = ctx;
  const items: { date: string; at: number; rows: Record<string, any>[] }[] = [];
  for (const d of docs) {
    const paid = books.settledBy(d, upTo);
    const due = round2(Math.max(0, d.total - paid));
    const charge = books.chargesOn(d, upTo);
    const base = {
      _id: d.id, no: d.expense_no, date: d.date, category: category(d), party: d.party_name ?? '', place: place(d),
      status: due < CENT ? 'Paid' : paid > CENT ? 'Partial Paid' : 'Due',
    };
    const first = {
      paid, due, method: books.methodsOn(d), charge: charge || null, outflow: round2(books.cashOn(d, upTo) + charge),
      receipt: [d.bill_no, slips.get(d.id)].filter(Boolean).join(' · '), note: [d.description, d.note].filter(Boolean).join(' — '),
    };
    const rows: Record<string, any>[] = [];
    if (d.lines.length) {
      for (const l of d.lines) {
        rows.push({ ...base, name: l.name, code: l.code ?? '', variant: [l.color, l.thickness, l.size && `size ${l.size}`, sizes(l)].filter(Boolean).join(' / '), qty: l.qty, unit: l.unit, price: l.unit_price, incurred: l.total, ...(d.kind === 'purchase' ? { category: `Raw Material › ${l.type_name ?? 'Other'}` } : {}) });
      }
      if (d.discount) rows.push({ ...base, name: 'Discount', incurred: -d.discount });
      if (d.extra_charges) rows.push({ ...base, name: d.meta?.extra_note ? `Additional charges — ${d.meta.extra_note}` : 'Additional charges', incurred: d.extra_charges });
    } else {
      rows.push({ ...base, name: d.name, code: d.meta?.machine_code ?? '', qty: d.meta?.quantity ?? null, unit: d.meta?.quantity ? 'Piece' : '', price: d.meta?.quantity ? d.meta.purchase_price : null, incurred: d.total });
    }
    Object.assign(rows[0], first);
    items.push({ date: d.date, at: new Date(d.created_at).getTime(), rows });
  }
  for (const p of charges) {
    const on = books.chargeDoc(p);
    items.push({
      date: p.date, at: new Date(p.created_at).getTime() + 1, rows: [{
        _pay: p.id, no: p.payment_no, date: p.date, category: 'Financial & Transaction Charges', name: p.charge_name ?? 'Transaction Charge', party: p.account_name ?? p.method_name,
        place: on ? place(on) : '', incurred: p.charge, paid: p.charge, due: 0, method: p.method_name, status: 'Paid', note: `${p.charge_note ? `${p.charge_note} — ` : ''}charge of ${on ? on.expense_no : payFor(p, books)}`,
      }],
    });
  }
  return items.sort((a, b) => (a.date !== b.date ? (a.date < b.date ? -1 : 1) : a.at - b.at)).flatMap((x) => x.rows).map((r, i) => ({ serial: i + 1, ...r }));
}

const sizes = (l: Line) => (l.size_qty ? Object.entries(l.size_qty).map(([k, v]) => `${k}:${v}`).join(' ') : '');

// ── Totals under headings ────────────────────────────────────────────────────

function headTable(ctx: Ctx, entries: Entry[], docs: Doc[]): Table {
  const by = Books.byHead(entries);
  const upTo = null;
  const rows = HEADS.map((h) => {
    const mine = docs.filter((d) => d.head === h.key || (h.key === 'overtime' && d.head === 'salary'));
    let paid = 0; let due = 0;
    for (const d of mine) {
      const settled = ctx.books.settledBy(d, upTo);
      const ot = d.head === 'salary' ? round2(Math.min(d.total, d.meta?.overtime ?? 0)) : 0;
      const main = round2(d.total - ot);
      const part = h.key === 'overtime' ? { total: ot, settled: Math.max(0, settled - main) } : { total: main, settled: Math.min(settled, main) };
      paid += Math.min(part.total, part.settled); due += Math.max(0, part.total - part.settled);
    }
    const charges = h.key === 'charges' ? sum(entries.filter((e) => e.what === 'charge'), (e) => e.amount) : 0;
    return { head: h.label, cls: CLASS_LABEL[h.cls], count: h.key === 'charges' ? entries.filter((e) => e.head === 'charges').length : h.key === 'overtime' ? mine.filter((d) => d.meta?.overtime > 0).length : mine.length, total: by[h.key] ?? 0, paid: round2(paid + charges), due: round2(due) };
  }).filter((r) => r.total || r.count);
  return { key: 'heads', title: 'Expense by heading', cols: [text('head', 'Heading', 30), text('cls', 'Type', 34), int('count', 'Entries'), money('total', 'Total Incurred'), money('paid', 'Paid'), money('due', 'Due')], rows };
}

function classTable(entries: Entry[]): Table {
  const by = Books.byClass(entries);
  return { key: 'classes', title: 'Operating, raw material and capital — kept apart', cols: [text('cls', 'Type', 40), money('total', 'Total Incurred')], rows: Object.entries(CLASS_LABEL).map(([k, cls]) => ({ cls, total: by[k] ?? 0 })) };
}

export function closeTables(books: Books, range: { from: string; to: string }): Table[] {
  const c = books.close(range);
  const line = (label: string, value: number, strong = false) => ({ label, value, ...(strong ? { _strong: true } : {}) });
  return [
    {
      key: 'incurred', title: 'Expense incurred', noTotal: true, note: 'Salary, machine rent and transport have their own lines; they are not inside Factory or Showroom Operating.', cols: [text('label', 'Particulars', 52), money('value', 'Amount')], rows: [
        ...HEADS.map((h) => line(h.label, c.heads[h.key] ?? 0)),
        line('Total Expense Incurred', c.total_incurred, true),
        line('— of which operating expense', c.classes.operating), line('— of which raw material purchase', c.classes.purchase), line('— of which capital expenditure', c.classes.capital),
      ],
    },
    {
      key: 'salary', title: 'Salary, advance and bonus', noTotal: true, cols: [text('label', 'Particulars', 52), money('value', 'Amount')], rows: [
        line('Salary Incurred (with overtime)', c.salary.incurred), line('Salary Paid (cash and advance adjusted)', c.salary.paid), line('Salary Due', c.salary.due, true),
        line('Employee Advance Disbursed', c.advance.given), line('Employee Advance Adjusted (no cash)', c.advance.adjusted),
        line('Eid Bonus Incurred', c.bonus.incurred), line('Eid Bonus Paid', c.bonus.paid), line('Eid Bonus Due', c.bonus.due),
      ],
    },
    {
      key: 'cash', title: 'Cash outflow', noTotal: true, note: 'By payment date. An old due paid now is cash of this period, not a new expense.', cols: [text('label', 'Particulars', 52), money('value', 'Amount')], rows: [
        line('Paid for entries of this period', c.cash.current), line('Paid for dues of earlier periods', c.cash.previous),
        line('Advance to suppliers', c.cash.supplier_advance), line('Advance to employees', c.cash.employee_advance), line('Transaction charges on payments', c.cash.charges),
        line('Total Cash Outflow', c.cash.total, true),
      ],
    },
    {
      key: 'dues', title: 'Outstanding due', noTotal: true, cols: [text('label', 'Particulars', 52), money('value', 'Amount')], rows: [
        line("Previous Month's Outstanding Due", c.dues.previous), line('Previous Due Paid This Month', c.dues.previous_settled),
        ...(c.dues.previous_by_advance > CENT ? [line('— of which adjusted from advance (no cash)', c.dues.previous_by_advance)] : []),
        line("Current Month's Remaining Due", c.dues.current), line('Total Outstanding Due to Date', c.dues.total, true),
      ],
    },
  ];
}

// ── Lists ────────────────────────────────────────────────────────────────────

export function entryTable(ctx: Pick<Ctx, 'books' | 'slips'>, docs: Doc[], title: string, key = 'entries', upTo: string | null = null): Table {
  return {
    key, title, empty: 'No entries in this period.',
    cols: [text('no', 'Expense ID', 13), date(), text('category', 'Category', 24), text('name', 'Name', 34), text('place', 'Location', 12), text('party', 'Supplier / Employee', 22), money('total', 'Total'), money('paid', 'Paid'), money('due', 'Due'), text('method', 'Method', 16), money('charge', 'Charge'), text('status', 'Status', 12), text('receipt', 'Bill / Receipt', 18), text('note', 'Note', 26)],
    rows: [...docs].sort(byDate).map((d) => {
      const paid = ctx.books.settledBy(d, upTo);
      const due = round2(Math.max(0, d.total - paid));
      return {
        _id: d.id, no: d.expense_no, date: d.date, category: category(d), name: d.name, place: place(d), party: d.party_name ?? '', total: d.total, paid, due,
        method: ctx.books.methodsOn(d), charge: ctx.books.chargesOn(d, upTo), status: due < CENT ? 'Paid' : paid > CENT ? 'Partial Paid' : 'Due',
        receipt: [d.bill_no, ctx.slips.get(d.id)].filter(Boolean).join(' · '), note: [d.description, d.note].filter(Boolean).join(' — '),
      };
    }),
  };
}

export function paymentTable(books: Books, pays: Pay[], title: string, key = 'payments'): Table {
  return {
    key, title, empty: 'No payments in this period.',
    cols: [text('no', 'Payment ID', 13), date('date', 'Payment Date'), text('party', 'Paid To', 24), text('what', 'For', 38), text('method', 'Method', 14), text('account', 'Account', 18), money('amount', 'Actual Paid'), money('charge', 'Extra Charge'), money('outflow', 'Total Cash Outflow'), text('reference', 'Transaction ID', 18), text('note', 'Note', 24)],
    rows: [...pays].sort(byDate).map((p) => ({ _pay: p.id, no: p.payment_no, date: p.date, party: p.party_name ?? '', what: payFor(p, books), method: p.method_name, account: p.account_name ?? '', amount: p.amount, charge: p.charge, outflow: round2(p.amount + p.charge), reference: p.reference ?? '', note: [p.charge_note, p.note].filter(Boolean).join(' — ') })),
  };
}

export function salaryTable(books: Books, docs: Doc[], title = 'Salary by employee', upTo: string | null = null): Table {
  return {
    key: 'salary', title, empty: 'No salary in this period.',
    cols: [text('month', 'Month', 12), text('name', 'Employee', 24), text('place', 'Location', 12), { key: 'days', label: 'Days', type: 'text', width: 8 }, money('basic', 'Basic'), money('overtime', 'Overtime'), money('allowance', 'Allowance'), money('bonus', 'Bonus'), money('deduction', 'Deduction'), money('total', 'Total Payable'), money('cash', 'Paid (weekly + final)'), money('advance', 'Advance Adjusted'), money('due', 'Final Due'), text('status', 'Status', 12)],
    rows: [...docs].filter((d) => d.head === 'salary').sort((a, b) => (a.month !== b.month ? (a.month! < b.month! ? -1 : 1) : (a.party_name ?? '').localeCompare(b.party_name ?? ''))).map((d) => {
      const m = d.meta ?? {};
      const paid = books.settledBy(d, upTo);
      const cash = books.cashOn(d, upTo);
      const due = round2(Math.max(0, d.total - paid));
      return { _id: d.id, month: d.month ? monthLabel(d.month) : '', name: d.party_name ?? d.name, place: place(d), days: m.month_days ? `${m.days ?? ''}/${m.month_days}` : '', basic: m.basic ?? d.total, overtime: m.overtime ?? 0, allowance: m.allowance ?? 0, bonus: m.bonus ?? 0, deduction: m.deduction ?? 0, total: d.total, cash, advance: round2(paid - cash), due, status: due < CENT ? 'Paid' : paid > CENT ? 'Partial Paid' : 'Due' };
    }),
  };
}

export function advanceTables(books: Books, range: { from: string | null; to: string | null }, employees: any[], keep: (p: Pay) => boolean): Table[] {
  const mine = books.pays.filter((p) => p.employee_id && keep(p));
  const direct = (p: Pay) => sum(p.settlements.filter((s) => s.kind === 'payment'), (s) => s.amount);
  const given = (p: Pay) => round2(p.amount - direct(p));
  const adj = (p: Pay, test: (day: string) => boolean) => sum(p.settlements.filter((s) => s.kind === 'advance' && test(s.date)), (s) => s.amount);
  const before = (day: string) => !!range.from && day < range.from;
  const inside = (day: string) => inRange(day, range);
  const rows = employees.map((e) => {
    const ps = mine.filter((p) => p.employee_id === e.id);
    const opening = round2(sum(ps.filter((p) => p.opening ? !range.to || p.date <= range.to : before(p.date)), given) - sum(ps, (p) => adj(p, before)));
    const now = sum(ps.filter((p) => !p.opening && inside(p.date)), given);
    const back = sum(ps, (p) => adj(p, inside));
    return { name: e.name, code: e.emp_no, opening, given: now, adjusted: back, left: round2(opening + now - back) };
  }).filter((r) => r.opening || r.given || r.adjusted || r.left);
  const moves = mine.flatMap((p) => [
    ...(given(p) > CENT && inside(p.date) ? [{ _pay: p.id, date: p.date, name: p.party_name, no: p.payment_no, what: p.opening ? 'Opening advance' : p.reason ? `Advance — ${p.reason}` : p.purpose === 'advance' ? 'Advance' : 'Paid more than the salary due', given: given(p), adjusted: 0, method: p.method_name }] : []),
    ...p.settlements.filter((s) => s.kind === 'advance' && inside(s.date)).map((s) => ({ _id: s.expense_id, date: s.date, name: p.party_name, no: books.byId.get(s.expense_id)?.expense_no ?? '', what: `Adjusted from ${books.byId.get(s.expense_id)?.name ?? 'salary'}`, given: 0, adjusted: s.amount, method: 'No cash' })),
  ]).sort(byDate);
  return [
    { key: 'balances', title: 'Advance balance per employee', empty: 'No advances.', cols: [text('code', 'Employee ID', 12), text('name', 'Employee', 26), money('opening', 'Before This Period'), money('given', 'Advance Given'), money('adjusted', 'Adjusted from Salary'), money('left', 'Remaining Balance')], rows },
    { key: 'moves', title: 'Advances and adjustments', empty: 'Nothing in this period.', cols: [date(), text('no', 'Reference', 13), text('name', 'Employee', 24), text('what', 'Details', 36), money('given', 'Given'), money('adjusted', 'Adjusted'), text('method', 'Method', 16)], rows: moves },
  ];
}

export const overtimeTable = (rows: any[]): Table => ({
  key: 'overtime', title: 'Overtime', empty: 'No overtime in this period.',
  cols: [date(), text('name', 'Employee', 24), { key: 'hours', label: 'Hours', type: 'qty', total: true, width: 9 }, money('salary', 'Monthly Salary', false), money('rate', 'Rate / Hour', false), { key: 'multiplier', label: '×', type: 'qty', width: 6 }, money('amount', 'Amount'), text('approval', 'Approval', 12), money('paid', 'Paid'), text('status', 'Payment', 12), text('note', 'Note', 24)],
  rows: [...rows].sort(byDate).map((o) => ({ date: o.date, name: o.employee?.name, hours: o.hours, salary: o.monthly_salary, rate: round2(o.hourly_rate), multiplier: o.multiplier, amount: o.approval === 'approved' ? o.amount : 0, approval: o.approval === 'approved' ? 'Approved' : o.approval === 'rejected' ? 'Rejected' : 'Pending', paid: o.paid ?? 0, status: o.approval === 'approved' ? STATUS_TEXT[o.pay_status] ?? 'Due' : '', note: o.approval === 'approved' ? o.note ?? '' : `${tk(o.amount)} not counted${o.note ? ` — ${o.note}` : ''}` })),
});

export function bonusTable(books: Books, docs: Doc[], upTo: string | null = null): Table {
  return {
    key: 'bonus', title: 'Eid bonus', empty: 'No bonus in this period.',
    cols: [text('no', 'Bonus ID', 12), date(), text('name', 'Employee', 24), text('type', 'Bonus Type', 16), { key: 'year', label: 'Year', type: 'text', width: 7 }, money('salary', 'Monthly Salary', false), text('rate', 'Percentage', 11), money('total', 'Total Payable'), money('paid', 'Paid'), money('due', 'Due'), text('status', 'Status', 12)],
    rows: docs.filter((d) => d.head === 'bonus').sort(byDate).map((d) => {
      const old = d.kind !== 'bonus';
      const paid = books.settledBy(d, upTo); const due = round2(Math.max(0, d.total - paid));
      return { _id: d.id, no: d.expense_no, date: d.date, name: d.party_name ?? d.name, type: old ? d.name : d.meta?.label || BONUS_TYPES[d.meta?.type] || '', year: old ? d.date.slice(0, 4) : String(d.meta?.year ?? ''), salary: old ? null : d.meta?.monthly_salary ?? 0, rate: old ? '' : d.meta?.percent != null ? `${d.meta.percent}%` : 'Fixed', total: d.total, paid, due, status: due < CENT ? 'Paid' : paid > CENT ? 'Partial Paid' : 'Due' };
    }),
  };
}

export function transportTables(books: Books, docs: Doc[], upTo: string | null = null): Table[] {
  const list = docs.filter((d) => d.kind === 'transport').sort(byDate);
  const shares = list.flatMap((t) => {
    if (t.meta?.landed === false) return [];
    const carried = t.link_ids.map((id) => books.byId.get(id)).filter((d): d is Doc => !!d);
    const share = landedShares(t.total, carried.map((d) => ({ id: d.id, total: d.total })));
    return carried.map((d) => ({ _id: d.id, purchase: d.expense_no, name: d.name, supplier: d.party_name ?? '', value: d.total, transport: t.expense_no, share: share[d.id] ?? 0, landed: round2(d.total + (share[d.id] ?? 0)) }));
  });
  return [
    {
      key: 'transport', title: 'Transport expenses', empty: 'No transport in this period.',
      cols: [text('no', 'Transport ID', 13), date(), text('party', 'Transport Company', 22), text('receipt', 'Receipt No.', 13), text('goods', 'Material Supplier', 20), text('route', 'Route', 24), { key: 'packages', label: 'Packages', type: 'int', width: 9, total: true }, money('intercity', 'Intercity Cost'), money('local', 'Local Cost'), money('loading', 'Loading / Unloading'), money('additional', 'Additional'), money('total', 'Total'), money('paid', 'Paid'), money('due', 'Due'), text('links', 'Purchase ID', 20)],
      rows: list.map((d) => ({ _id: d.id, no: d.expense_no, date: d.date, party: d.party_name ?? '', receipt: d.bill_no ?? '', goods: d.meta?.goods_supplier ?? '', route: [d.meta?.origin, d.meta?.destination].filter(Boolean).join(' → '), packages: d.meta?.packages ?? null, intercity: d.meta?.intercity ?? 0, local: d.meta?.local ?? 0, loading: d.meta?.loading ?? 0, additional: d.meta?.additional ?? 0, total: d.total, paid: books.settledBy(d, upTo), due: round2(Math.max(0, d.total - books.settledBy(d, upTo))), links: d.link_ids.map((id) => books.byId.get(id)?.expense_no).filter(Boolean).join(', ') })),
    },
    ...(shares.length ? [{ key: 'landed', title: 'Landed cost of the purchases carried', noTotal: true, note: 'For information. The transport is already counted once above and is not added to the purchase again.', cols: [text('purchase', 'Purchase ID', 13), text('name', 'Material', 28), text('supplier', 'Supplier', 22), money('value', 'Purchase Price'), text('transport', 'Transport ID', 13), money('share', 'Transport Share'), money('landed', 'Landed Cost')], rows: shares } as Table] : []),
  ];
}

export function machineTables(books: Books, docs: Doc[], machines: any[], upTo: string | null = null): Table[] {
  const bought = docs.filter((d) => d.kind === 'machine').sort(byDate);
  const running = docs.filter((d) => d.kind === 'expense' && (d.machine_id || d.head === 'machine_rent')).sort(byDate);
  const m = (d: Doc) => machines.find((x) => x.id === d.machine_id);
  return [
    {
      key: 'machines', title: 'Machines bought (capital expenditure)', empty: 'No machine bought in this period.',
      cols: [text('no', 'Expense ID', 13), date('date', 'Purchase Date'), text('name', 'Machine', 26), text('code', 'Code', 11), text('brand', 'Brand / Model', 20), text('party', 'Supplier', 22), int('quantity', 'Quantity'), money('price', 'Purchase Price', false), money('installation', 'Installation'), money('transport', 'Transport'), money('total', 'Total Acquisition Cost'), money('paid', 'Paid'), money('due', 'Due')],
      rows: bought.map((d) => ({ _id: d.id, no: d.expense_no, date: d.date, name: d.name, code: d.meta?.machine_code ?? '', brand: [m(d)?.brand, m(d)?.model].filter(Boolean).join(' '), party: d.party_name ?? '', quantity: d.meta?.quantity ?? 1, price: d.meta?.purchase_price ?? d.subtotal, installation: d.meta?.installation_cost ?? 0, transport: d.meta?.transport_cost ?? 0, total: d.total, paid: books.settledBy(d, upTo), due: round2(Math.max(0, d.total - books.settledBy(d, upTo))) })),
    },
    {
      key: 'machine_running', title: 'Machine rent and repairs (operating expense)', empty: 'No rent or repair in this period.',
      cols: [text('no', 'Expense ID', 13), date(), text('machine', 'Machine', 24), text('kind', 'Type', 20), text('period', 'Period', 24), text('party', 'Owner / Mechanic', 22), money('total', 'Total'), money('paid', 'Paid'), money('due', 'Due'), text('note', 'Details', 28)],
      rows: running.map((d) => ({ _id: d.id, no: d.expense_no, date: d.date, machine: d.meta?.machine ?? '', kind: d.head === 'machine_rent' ? 'Rent' : d.category_name ?? '', period: d.month ? monthLabel(d.month) : [d.meta?.rent_from, d.meta?.rent_to].filter(Boolean).map(dayLabel).join(' – '), party: d.party_name ?? '', total: d.total, paid: books.settledBy(d, upTo), due: round2(Math.max(0, d.total - books.settledBy(d, upTo))), note: d.description ?? d.note ?? '' })),
    },
  ];
}

export function chargeTables(books: Books, entries: Entry[]): Table[] {
  const mine = entries.filter((e) => e.head === 'charges').sort(byDate);
  const names = new Map<string, { name: string; count: number; base: number; total: number }>();
  const rows = mine.map((e) => {
    const name = e.pay ? e.pay.charge_name ?? 'Transaction Charge' : e.doc?.subcategory_name ?? e.doc?.category_name ?? 'Other Charges';
    const n = names.get(name) ?? { name, count: 0, base: 0, total: 0 };
    n.count += 1; n.total = round2(n.total + e.amount); n.base = round2(n.base + (e.pay?.amount ?? 0));
    names.set(name, n);
    return e.pay
      ? { _pay: e.pay.id, date: e.date, no: e.pay.payment_no, name, method: e.pay.method_name, account: e.pay.account_name ?? '', what: `${payFor(e.pay, books)}${e.pay.party_name ? ` — ${e.pay.party_name}` : ''}`, base: e.pay.amount, charge: e.amount, note: e.pay.charge_note ?? '' }
      : { _id: e.doc?.id, date: e.date, no: e.doc?.expense_no, name, method: '', account: '', what: e.doc?.name ?? '', base: null, charge: e.amount, note: e.doc?.description ?? e.doc?.note ?? '' };
  });
  return [
    { key: 'charge_types', title: 'Charges by type', empty: 'No charges in this period.', cols: [text('name', 'Charge', 30), int('count', 'Transactions'), money('base', 'Amount Sent'), money('total', 'Total Charge')], rows: [...names.values()].sort((a, b) => b.total - a.total) },
    { key: 'charges', title: 'Every charge', empty: 'No charges in this period.', cols: [date(), text('no', 'Payment ID', 13), text('name', 'Charge', 24), text('method', 'Method', 14), text('account', 'Account', 18), text('what', 'For', 38), money('base', 'Amount Sent'), money('charge', 'Charge'), text('note', 'Note', 24)], rows },
  ];
}

export function supplierTables(books: Books, suppliers: any[], range: { from: string | null; to: string | null }): Table {
  const rows = suppliers.map((s) => {
    const docs = books.docs.filter((d) => d.supplier_id === s.id && (!range.to || d.date <= range.to));
    const pays = books.pays.filter((p) => p.supplier_id === s.id && (!range.to || p.date <= range.to));
    const early = (day: string) => !!range.from && day < range.from;
    const opening = round2(sum(docs.filter((d) => early(d.date) || d.kind === 'opening'), (d) => d.total) - sum(pays.filter((p) => early(p.date)), (p) => p.amount));
    const bought = sum(docs.filter((d) => !early(d.date) && d.kind !== 'opening'), (d) => d.total);
    const paid = sum(pays.filter((p) => !early(p.date)), (p) => p.amount);
    return { name: s.name, company: s.company_name ?? '', phone: s.phone ?? '', opening, bought, paid, closing: round2(opening + bought - paid), advance: sum(pays, (p) => books.advanceLeft(p, range.to)), due: sum(docs, (d) => books.dueOn(d, range.to)) };
  }).filter((r) => r.opening || r.bought || r.paid || r.due || r.advance);
  return { key: 'suppliers', title: 'Supplier balances', empty: 'No supplier activity.', note: 'Balance = opening + purchases − payments. A minus balance is money paid in advance.', cols: [text('name', 'Supplier', 26), text('company', 'Company', 22), text('phone', 'Phone', 15), money('opening', 'Opening Balance'), money('bought', 'Purchases'), money('paid', 'Paid'), money('closing', 'Closing Balance'), money('due', 'Outstanding Due'), money('advance', 'Advance Held')], rows };
}

// ── One report ───────────────────────────────────────────────────────────────

export function build(type: string, ctx: Ctx): Built {
  const { books, range, basis } = ctx;
  const filtered = books.docs.filter(ctx.keepDoc);
  const docs = filtered.filter((d) => d.kind !== 'opening' && inRange(d.date, range));
  const kept = new Set(filtered.map((d) => d.id));
  const keepEntry = (e: Entry) => (e.doc ? kept.has(e.doc.id) && (!e.pay || ctx.keepPay(e.pay)) : e.pay ? ctx.keepPay(e.pay) && ctx.keepLoose(e.pay) : true);
  const incurred = books.incurred(range).filter(keepEntry);
  const cash = books.cash(range).filter(keepEntry);
  const entries = basis === 'payment' ? cash : incurred;
  const chargePays = [...new Set(incurred.filter((e) => e.what === 'charge').map((e) => e.pay!))];
  const pays = [...new Set(cash.map((e) => e.pay!))];
  const notes: string[] = [];
  const cards: Built['cards'] = [
    { label: 'Total expense incurred', value: Books.total(incurred) }, { label: 'Total cash outflow', value: Books.total(cash) },
    { label: 'Due on these entries', value: sum(docs, (d) => books.dueOn(d, null)) }, { label: 'Transaction charges', value: sum(incurred.filter((e) => e.head === 'charges'), (e) => e.amount) },
  ];
  const basisNote = basis === 'payment' ? 'Counted by payment date: what was paid in this period, whenever the expense was made.' : 'Counted by expense date. Paid and due are as they stand today.';
  const done = (tables: Table[], more: Partial<Built> = {}): Built => ({ tables, notes: [...notes, ...(more.notes ?? [])], cards: more.cards ?? cards });

  switch (type) {
    case 'summary': {
      notes.push(basisNote);
      if (basis === 'payment') return done([periodHeads(cash, 'Cash paid by heading')]);
      const tables = [headTable(ctx, incurred, docs), classTable(incurred)];
      if (range.from && range.to) tables.push(...closeTables(books, { from: range.from, to: range.to }).slice(2).map((t) => ({ ...t, rows: t.rows.map((r) => ({ ...r, label: r.label.replace("Previous Month's", 'Earlier').replace('Previous Due Paid This Month', 'Earlier Due Paid in This Period').replace("Current Month's", "This Period's") })) })));
      return done(tables, { notes: range.from ? ['Cash outflow and outstanding due are for the whole business, whatever filters are chosen.'] : [] });
    }
    case 'daily': case 'weekly': case 'monthly': case 'yearly': {
      notes.push(basisNote);
      const by: Bucket = type === 'daily' ? 'day' : type === 'weekly' ? 'week' : type === 'monthly' ? 'month' : 'year';
      return done([bucketTable(ctx, entries, cash, by)]);
    }
    case 'detailed': {
      notes.push(basisNote);
      if (basis === 'payment') return done([paymentTable(books, pays, 'Payments of the period')]);
      const cols = FULL_COLS.filter((c) => !['charge', 'outflow'].includes(c.key));
      return done([{ key: 'detailed', title: 'All entries', cols, rows: fullRows(ctx, docs, chargePays, null), empty: 'No entries in this period.' }]);
    }
    case 'category': { notes.push(basisNote); return done([categoryTable(books, entries, basis)]); }
    case 'factory': case 'showroom': {
      const mine = docs.filter((d) => d.location_type === type && ['expense', 'salary', 'bonus'].includes(d.kind));
      const bills = mine.filter((d) => d.kind === 'expense' && !['salary', 'bonus'].includes(d.head));
      const people = mine.filter((d) => !bills.includes(d));
      const by = new Map<string, { name: string; count: number; total: number; paid: number; due: number }>();
      for (const d of mine) {
        const name = d.kind === 'salary' ? 'Employee Salary' : d.kind === 'bonus' ? 'Eid Bonus' : d.category_name ?? 'Other';
        const r = by.get(name) ?? { name, count: 0, total: 0, paid: 0, due: 0 };
        r.count += 1; r.total = round2(r.total + d.total); r.paid = round2(r.paid + books.settledBy(d, null)); r.due = round2(r.due + books.dueOn(d, null));
        by.set(name, r);
      }
      const label = PLACE[type];
      return done([
        { key: 'by_category', title: `${label} expense by category`, cols: [text('name', 'Category', 30), int('count', 'Entries'), money('total', 'Total'), money('paid', 'Paid'), money('due', 'Due')], rows: [...by.values()].sort((a, b) => b.total - a.total), empty: 'No entries in this period.' },
        entryTable(ctx, bills, `${label} bills`), entryTable(ctx, people, `${label} employees (from the salary system)`, 'people'),
      ], { cards: [{ label: `${label} total`, value: sum(mine, (d) => d.total) }, { label: 'Paid', value: sum(mine, (d) => books.settledBy(d, null)) }, { label: 'Due', value: sum(mine, (d) => books.dueOn(d, null)) }], notes: ['Raw material, machine purchase and transport have their own reports.'] });
    }
    case 'material': return done(materialTables(ctx, docs), purchaseCards(docs, ctx));
    case 'leather_color': return done([leatherTable(ctx, docs)], purchaseCards(docs, ctx, ['leather', 'leather_lining']));
    case 'sole': return done([soleTable(ctx, docs)], purchaseCards(docs, ctx, ['sole']));
    case 'price_history': return done([priceTable(ctx, filtered)], { cards: [], notes: ['The change compares with the purchase before it of the same material, colour, thickness and size.'] });
    case 'supplier_ledger': {
      if (!ctx.supplierId) return done([supplierTables(books, ctx.suppliers, range)], { cards: [], notes: ['Choose one supplier to see every purchase and payment with the running balance.'] });
      const sup = ctx.suppliers.find((s) => s.id === ctx.supplierId);
      return done([ledgerTable(books, sup, range)], { cards: supplierCards(books, sup) });
    }
    case 'supplier_due': {
      const rows = ctx.suppliers.filter((s) => !ctx.supplierId || s.id === ctx.supplierId).map((s) => {
        const open = books.docs.filter((d) => d.supplier_id === s.id && books.dueOn(d, null) > CENT).sort(byDate);
        const adv = sum(books.pays.filter((p) => p.supplier_id === s.id), (p) => books.advanceLeft(p));
        const due = sum(open, (d) => books.dueOn(d, null));
        return { name: s.name, company: s.company_name ?? '', phone: s.phone ?? '', count: open.length, oldest: open[0]?.date ?? null, age: open[0] ? daysBetween(open[0].date, ctx.today) : null, due, advance: adv, net: round2(due - adv) };
      }).filter((r) => r.due > 0).sort((a, b) => b.due - a.due);
      const open = books.docs.filter((d) => d.supplier_id && (!ctx.supplierId || d.supplier_id === ctx.supplierId) && books.dueOn(d, null) > CENT);
      return done([
        { key: 'supplier_due', title: 'Due per supplier', empty: 'Nothing is due to any supplier.', cols: [text('name', 'Supplier', 26), text('company', 'Company', 22), text('phone', 'Phone', 15), int('count', 'Unpaid Entries'), date('oldest', 'Oldest Due'), { key: 'age', label: 'Days', type: 'int', width: 8 }, money('due', 'Outstanding Due'), money('advance', 'Advance Held'), money('net', 'Net Payable')], rows },
        entryTable(ctx, open, 'Unpaid purchases and bills'),
      ], { cards: [{ label: 'Total supplier due', value: sum(rows, (r) => r.due) }, { label: 'Advance held', value: sum(rows, (r) => r.advance) }], notes: ['As of today, for every date.'] });
    }
    case 'due': {
      const open = filtered.filter((d) => books.dueOn(d, null) > CENT && (!range.to || d.date <= range.to || d.kind === 'opening') && (!range.from || d.date >= range.from || d.kind === 'opening')).sort(byDate);
      const t = entryTable(ctx, open, 'Unpaid entries');
      t.cols = [...t.cols.filter((c) => !['method', 'charge', 'receipt'].includes(c.key)), { key: 'age', label: 'Days Old', type: 'int', width: 9 }];
      t.rows.forEach((r) => { r.age = Math.max(0, daysBetween(r.date, ctx.today)); });
      t.empty = 'Nothing is due.';
      const group = (label: string, test: (d: Doc) => boolean) => ({ label, value: sum(open.filter(test), (d) => books.dueOn(d, null)) });
      return done([t], { cards: [group('Total outstanding due', () => true), group('Suppliers', (d) => !!d.supplier_id), group('Employees', (d) => !!d.employee_id), group('Others', (d) => !d.supplier_id && !d.employee_id)], notes: ['Dues as of today.'] });
    }
    case 'salary': {
      const mine = docs.filter((d) => d.head === 'salary');
      return done([salaryTable(books, mine)], { cards: [{ label: 'Total payable', value: sum(mine, (d) => d.total) }, { label: 'Paid', value: sum(mine, (d) => books.settledBy(d, null)) }, { label: 'Due', value: sum(mine, (d) => books.dueOn(d, null)) }], notes: ['Weekly payments are part of the monthly salary; they are never added on top.'] });
    }
    case 'advance': {
      const tables = advanceTables(books, range, ctx.employees, ctx.keepPay);
      return done(tables, { cards: [{ label: 'Given in this period', value: sum(tables[0].rows, (r) => r.given) }, { label: 'Adjusted from salary', value: sum(tables[0].rows, (r) => r.adjusted) }, { label: 'Remaining balance', value: sum(tables[0].rows, (r) => r.left) }], notes: ['Giving an advance is cash going out. Adjusting it from a salary moves no cash and is not a new expense.'] });
    }
    case 'overtime': {
      const live = ctx.overtime.filter((o) => o.approval === 'approved');
      return done([overtimeTable(ctx.overtime)], { cards: [{ label: 'Approved overtime', value: sum(live, (o) => o.amount) }, { label: 'Paid', value: sum(live, (o) => o.paid ?? 0) }], notes: ['Approved overtime is paid with the salary of its month.'] });
    }
    case 'bonus': {
      const mine = docs.filter((d) => d.head === 'bonus');
      return done([bonusTable(books, mine)], { cards: [{ label: 'Total bonus', value: sum(mine, (d) => d.total) }, { label: 'Paid', value: sum(mine, (d) => books.settledBy(d, null)) }, { label: 'Due', value: sum(mine, (d) => books.dueOn(d, null)) }] });
    }
    case 'machine': {
      const tables = machineTables(books, docs, ctx.machines);
      const [a, b] = tables;
      return done(tables, { cards: [{ label: 'Machine investment', value: sum(a.rows, (r) => r.total) }, { label: 'Rent and repairs', value: sum(b.rows, (r) => r.total) }] });
    }
    case 'capital': {
      const [t] = machineTables(books, docs, ctx.machines);
      return done([t], { cards: [{ label: 'Capital investment', value: sum(t.rows, (r) => r.total) }, { label: 'Paid', value: sum(t.rows, (r) => r.paid) }, { label: 'Due', value: sum(t.rows, (r) => r.due) }] });
    }
    case 'transport': {
      const tables = transportTables(books, docs);
      return done(tables, { cards: [{ label: 'Transport cost', value: sum(tables[0].rows, (r) => r.total) }, { label: 'Paid', value: sum(tables[0].rows, (r) => r.paid) }, { label: 'Due', value: sum(tables[0].rows, (r) => r.due) }] });
    }
    case 'cash_outflow':
      return done([periodHeads(cash, 'What the cash paid for'), paymentTable(books, pays, 'Every payment')], { cards: [{ label: 'Total cash outflow', value: Books.total(cash) }, { label: 'Paid', value: sum(cash.filter((e) => e.what !== 'charge'), (e) => e.amount) }, { label: 'Charges', value: sum(cash.filter((e) => e.what === 'charge'), (e) => e.amount) }], notes: ['By payment date. Adjusted advances are not here: no cash moved.'] });
    case 'method': {
      const table = (key: string, title: string, label: string, pick: (p: Pay) => string): Table => {
        const map = new Map<string, any>();
        for (const p of pays) {
          const k = pick(p); const r = map.get(k) ?? { name: k, count: 0, paid: 0, charge: 0, outflow: 0 };
          r.count += 1; r.paid = round2(r.paid + p.amount); r.charge = round2(r.charge + p.charge); r.outflow = round2(r.paid + r.charge); map.set(k, r);
        }
        return { key, title, empty: 'No payments in this period.', cols: [text('name', label, 28), int('count', 'Transactions'), money('paid', 'Paid'), money('charge', 'Charges'), money('outflow', 'Total Cash Outflow')], rows: [...map.values()].sort((a, b) => b.outflow - a.outflow) };
      };
      return done([table('methods', 'By payment method', 'Method', (p) => p.method_name), table('accounts', 'By payment account', 'Account', (p) => p.account_name ?? 'No account chosen'), paymentTable(books, pays, 'Payment history')]);
    }
    case 'charges': {
      const tables = chargeTables(books, incurred);
      return done(tables, { cards: [{ label: 'Total charges', value: sum(tables[0].rows, (r) => r.total) }], notes: ['Charges come from the payments by themselves; they are never part of what a supplier or employee received.'] });
    }
    case 'cancelled': return done(cancelledTables(ctx), { cards: [], notes: ['Cancelled entries are in no total. They stay here so nothing disappears without a reason.'] });
    default: return done([]);
  }
}

function periodHeads(cash: Entry[], title: string): Table {
  const by = Books.byHead(cash);
  const keys = [...HEAD_ORDER, 'opening', 'supplier_advance', 'employee_advance'];
  return { key: 'cash_heads', title, empty: 'No cash went out in this period.', cols: [text('head', 'Paid for', 36), money('amount', 'Cash Out')], rows: keys.filter((k) => by[k]).map((k) => ({ head: HEAD_LABEL[k], amount: by[k] })) };
}

function bucketTable(ctx: Ctx, entries: Entry[], cash: Entry[], by: Bucket): Table {
  const label = (k: string) => (by === 'day' ? dayLabel(k) : by === 'week' ? `${dayLabel(k)} – ${dayLabel(addDays(k, 6))}` : by === 'month' ? monthLabel(k, true) : k);
  const a = Books.buckets(entries, by, ctx.weekStartsOn);
  const b = Books.buckets(cash, by, ctx.weekStartsOn);
  const keys = [...new Set([...a.keys(), ...b.keys()])].sort();
  const heads = ctx.basis === 'payment' ? [...HEAD_ORDER, 'opening', 'supplier_advance', 'employee_advance'] : HEAD_ORDER;
  const used = heads.filter((h) => entries.some((e) => e.head === h));
  return {
    key: 'periods', title: by === 'day' ? 'Day by day' : by === 'week' ? 'Week by week' : by === 'month' ? 'Month by month' : 'Year by year', empty: 'No entries in this period.',
    cols: [text('period', by === 'day' ? 'Date' : by === 'week' ? 'Week' : by === 'month' ? 'Month' : 'Year', by === 'week' ? 28 : 16), ...used.map((h) => money(h, HEAD_LABEL[h])), ...(ctx.basis === 'payment' ? [money('total', 'Total Cash Outflow')] : [money('total', 'Total Incurred'), money('cash', 'Cash Outflow')])],
    rows: keys.map((k) => { const mine = a.get(k) ?? []; return { _key: k, period: label(k), ...Books.byHead(mine), total: Books.total(mine), cash: Books.total(b.get(k) ?? []) }; }),
  };
}

function categoryTable(books: Books, entries: Entry[], basis: string): Table {
  const map = new Map<string, any>();
  const add = (head: string, cat: string, sub: string, total: number, paid: number, due: number) => {
    const k = `${head}|${cat}|${sub}`; const r = map.get(k) ?? { head: HEAD_LABEL[head] ?? head, cat, sub, count: 0, total: 0, paid: 0, due: 0, _o: HEAD_ORDER.indexOf(head) };
    r.count += 1; r.total = round2(r.total + total); r.paid = round2(r.paid + paid); r.due = round2(r.due + due); map.set(k, r);
  };
  for (const e of entries) {
    if (e.what === 'charge') { add('charges', 'Financial & Transaction Charges', e.pay?.charge_name ?? 'Transaction Charge', e.amount, e.amount, 0); continue; }
    if (!e.doc) { add(e.head, HEAD_LABEL[e.head] ?? e.head, '', e.amount, e.amount, 0); continue; }
    const d = e.doc;
    if (basis === 'payment') { add(e.head, d.category_name ?? '', d.subcategory_name && d.kind === 'expense' ? d.subcategory_name : '', e.amount, e.amount, 0); continue; }
    const share = d.total ? e.amount / d.total : 0;
    if (d.kind === 'purchase' && d.lines.length) {
      // A purchase holds several materials: its discount, extra charges, paid and due are shared by value.
      const settled = books.settledBy(d, null);
      const types = new Map<string, number>();
      for (const l of d.lines) types.set(`${l.group_name ?? 'Raw Material'}|${l.type_name ?? 'Other'}`, (types.get(`${l.group_name ?? 'Raw Material'}|${l.type_name ?? 'Other'}`) ?? 0) + l.total);
      let left = d.total; let leftPaid = settled; const list = [...types];
      list.forEach(([k, v], i) => {
        const last = i === list.length - 1;
        const t = last ? left : round2(d.subtotal ? (d.total * v) / d.subtotal : 0); const p = last ? leftPaid : round2(d.total ? (settled * t) / d.total : 0);
        left = round2(left - t); leftPaid = round2(leftPaid - p);
        const [g, ty] = k.split('|'); add('raw_material', g, ty, t, p, round2(t - p));
      });
      continue;
    }
    const settled = books.settledBy(d, null);
    const paid = d.head === 'salary' ? (e.head === 'overtime' ? Math.max(0, settled - (d.total - e.amount)) : Math.min(settled, e.amount)) : settled * share;
    add(e.head, e.head === 'overtime' ? HEAD_LABEL.overtime : d.category_name ?? HEAD_LABEL[e.head] ?? '', d.kind === 'expense' || d.kind === 'bonus' ? d.subcategory_name ?? '' : '', e.amount, round2(paid), round2(e.amount - paid));
  }
  const rows = [...map.values()].sort((a, b) => (a._o === b._o ? b.total - a.total : (a._o < 0 ? 99 : a._o) - (b._o < 0 ? 99 : b._o)));
  return {
    key: 'categories', title: basis === 'payment' ? 'Paid by category' : 'Expense by category', empty: 'No entries in this period.',
    cols: [text('head', 'Heading', 28), text('cat', 'Category', 28), text('sub', 'Subcategory / Type', 24), int('count', 'Entries'), money('total', basis === 'payment' ? 'Cash Paid' : 'Total'), ...(basis === 'payment' ? [] : [money('paid', 'Paid'), money('due', 'Due')])], rows,
  };
}

// ── Materials ────────────────────────────────────────────────────────────────

const linesOf = (docs: Doc[], keep: (l: Line) => boolean) => docs.filter((d) => d.kind === 'purchase').flatMap((d) => d.lines.filter(keep).map((l) => ({ ...l, doc: d })));

function purchaseCards(docs: Doc[], ctx: Ctx, types?: string[]): Partial<Built> {
  const lines = linesOf(docs, (l) => ctx.keepLine(l) && (!types || types.includes(l.type_key ?? '')));
  return { cards: [{ label: 'Purchase value', value: sum(lines, (l) => l.total) }, { label: 'Purchases', value: new Set(lines.map((l) => l.doc.id)).size, type: 'int' }], notes: ['Item prices, before discount and additional charges of the purchase. Bought is not the same as used in production.'] };
}

function materialTables(ctx: Ctx, docs: Doc[]): Table[] {
  const map = new Map<string, any>();
  for (const l of linesOf(docs, ctx.keepLine)) {
    const k = [l.type_key, l.code ?? l.name, l.color, l.thickness, l.base_unit].join('|');
    const r = map.get(k) ?? { _image: l.image, code: l.code ?? '', name: l.name, type: l.type_name ?? '', variant: [l.color, l.thickness].filter(Boolean).join(' / '), detail: attr(l, 'striker_number', 'buckle_type', 'last_number', 'leather_type', 'type', 'brand'), base: 0, unit: l.unit, base_unit: l.base_unit, factor: unitBase(l.unit, l.base_unit === 'Pair' ? 'pair' : 'piece').factor, count: 0, total: 0 };
    r.base = round3(r.base + l.base_qty); r.total = round2(r.total + l.total); r.count += 1; map.set(k, r);
  }
  const rows = [...map.values()].map((r) => ({ ...r, qty: round3(r.base / r.factor), quantity: quantityText(r.base, r.base_unit), avg: r.base ? round2((r.total / r.base) * r.factor) : 0 })).sort((a, b) => b.total - a.total);
  const types = new Map<string, any>();
  for (const l of linesOf(docs, ctx.keepLine)) { const t = types.get(l.type_name ?? 'Other') ?? { group: l.group_name ?? '', type: l.type_name ?? 'Other', count: 0, total: 0 }; t.count += 1; t.total = round2(t.total + l.total); types.set(l.type_name ?? 'Other', t); }
  return [
    { key: 'types', title: 'By material type', empty: 'No material bought in this period.', cols: [text('group', 'Category', 28), text('type', 'Type', 24), int('count', 'Times Bought'), money('total', 'Total')], rows: [...types.values()].sort((a, b) => b.total - a.total) },
    { key: 'materials', title: 'By material', empty: 'No material bought in this period.', cols: [text('code', 'Code', 13), text('name', 'Material', 28), text('type', 'Type', 20), text('variant', 'Color / Thickness', 18), text('detail', 'Details', 18), { key: 'qty', label: 'Quantity', type: 'qty', width: 11 }, text('unit', 'Unit', 10), money('avg', 'Average Price', false), int('count', 'Times'), money('total', 'Total')], rows },
  ];
}

function leatherTable(ctx: Ctx, docs: Doc[]): Table {
  const map = new Map<string, any>();
  for (const l of linesOf(docs, (x) => ctx.keepLine(x) && ['leather', 'leather_lining'].includes(x.type_key ?? ''))) {
    const color = l.color ?? 'Not set'; const k = `${l.type_name}|${color.toLowerCase()}|${l.unit}`;
    const r = map.get(k) ?? { type: l.type_name, color, qty: 0, unit: l.unit, total: 0, min: Infinity, max: 0, count: 0 };
    r.qty = round3(r.qty + l.qty); r.total = round2(r.total + l.total); r.min = Math.min(r.min, l.unit_price); r.max = Math.max(r.max, l.unit_price); r.count += 1; map.set(k, r);
  }
  return { key: 'leather', title: 'Leather by colour', empty: 'No leather bought in this period.', cols: [text('type', 'Material', 18), text('color', 'Color', 18), { key: 'qty', label: 'Quantity', type: 'qty', width: 12, total: true }, text('unit', 'Unit', 10), money('avg', 'Average Price', false), money('min', 'Lowest', false), money('max', 'Highest', false), int('count', 'Times'), money('total', 'Total')], rows: [...map.values()].map((r) => ({ ...r, avg: round2(r.total / r.qty) })).sort((a, b) => a.type.localeCompare(b.type) || b.total - a.total) };
}

function soleTable(ctx: Ctx, docs: Doc[]): Table {
  const map = new Map<string, any>();
  for (const l of linesOf(docs, (x) => ctx.keepLine(x) && x.type_key === 'sole')) {
    const k = `${l.code ?? l.name}|${(l.color ?? '').toLowerCase()}`;
    const r = map.get(k) ?? { code: l.code ?? '', name: l.name, color: l.color ?? '', pairs: 0, sizes: {} as Record<string, number>, total: 0, count: 0 };
    r.pairs = round3(r.pairs + l.base_qty); r.total = round2(r.total + l.total); r.count += 1;
    for (const [s, n] of Object.entries(l.size_qty ?? (l.size ? { [l.size]: l.base_qty } : {}))) r.sizes[s] = round3((r.sizes[s] ?? 0) + (n as number));
    map.set(k, r);
  }
  const rows = [...map.values()].map((r) => ({ ...r, sizes: undefined, dozen: quantityText(r.pairs, 'Pair'), size_text: Object.entries(r.sizes as Record<string, number>).sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true })).map(([s, n]) => `${s}: ${n}`).join(', '), avg: round2((r.total / r.pairs) * 12) })).sort((a, b) => b.pairs - a.pairs);
  return { key: 'soles', title: 'Soles bought', empty: 'No soles bought in this period.', cols: [text('code', 'Sole Code', 13), text('name', 'Sole', 26), text('color', 'Color', 14), int('pairs', 'Pairs'), text('dozen', 'In Dozen', 18), text('size_text', 'Size-wise (pairs)', 34), money('avg', 'Average / Dozen', false), int('count', 'Times'), money('total', 'Total')], rows };
}

function priceTable(ctx: Ctx, docs: Doc[]): Table {
  // Prices before the period are needed to say what the first one changed from.
  const all = linesOf(docs.filter((d) => !ctx.range.to || d.date <= ctx.range.to).sort(byDate), ctx.keepLine);
  const last = new Map<string, number>();
  const rows: any[] = [];
  for (const l of all) {
    const factor = unitBase(l.unit, l.base_unit === 'Pair' ? 'pair' : 'piece').factor;
    const k = [l.code ?? l.name, l.color, l.thickness, l.size, l.base_unit].join('|');
    const before = last.has(k) ? round2(last.get(k)! * factor) : null;
    last.set(k, l.unit_price / factor);
    if (!inRange(l.doc.date, ctx.range)) continue;
    rows.push({ _id: l.doc.id, date: l.doc.date, no: l.doc.expense_no, code: l.code ?? '', name: l.name, variant: [l.color, l.thickness, l.size].filter(Boolean).join(' / '), supplier: l.doc.party_name ?? '', qty: l.qty, unit: l.unit, before, price: l.unit_price, change: before === null ? null : round2(l.unit_price - before), pct: before ? round2(((l.unit_price - before) / before) * 100) : null });
  }
  return { key: 'prices', title: 'Prices paid', noTotal: true, empty: 'No material bought in this period.', cols: [date(), text('no', 'Purchase ID', 13), text('code', 'Code', 13), text('name', 'Material', 26), text('variant', 'Color / Thickness', 18), text('supplier', 'Supplier', 22), { key: 'qty', label: 'Quantity', type: 'qty', width: 10 }, text('unit', 'Unit', 10), money('before', 'Previous Price', false), money('price', 'Unit Price', false), money('change', 'Change', false), { key: 'pct', label: 'Change %', type: 'percent', width: 10 }], rows: rows.reverse() };
}

// ── Suppliers ────────────────────────────────────────────────────────────────

function ledgerTable(books: Books, sup: any, range: { from: string | null; to: string | null }): Table {
  const docs = books.docs.filter((d) => d.supplier_id === sup?.id);
  const pays = books.pays.filter((p) => p.supplier_id === sup?.id);
  const moves = [
    ...docs.map((d) => ({ _id: d.id, date: d.date, created_at: d.created_at, o: d.kind === 'opening' ? 0 : 1, no: d.expense_no, what: d.kind === 'opening' ? 'Opening due' : d.name, ref: d.bill_no ?? '', debit: d.total, credit: 0 })),
    ...pays.map((p) => ({ _pay: p.id, date: p.date, created_at: p.created_at, o: 2, no: p.payment_no, what: `Paid by ${p.method_name}${p.account_name ? ` (${p.account_name})` : ''}`, ref: p.reference ?? '', debit: 0, credit: p.amount })),
  ].sort((a, b) => (a.date !== b.date ? (a.date < b.date ? -1 : 1) : a.o - b.o || new Date(a.created_at).getTime() - new Date(b.created_at).getTime()));
  let balance = 0;
  const rows: any[] = [];
  let started = !range.from;
  for (const m of moves) {
    if (range.to && m.date > range.to) break;
    if (!started && m.date >= range.from!) { rows.push({ date: range.from, no: '', what: 'Balance brought forward', ref: '', debit: null, credit: null, balance }); started = true; }
    balance = round2(balance + m.debit - m.credit);
    if (started) rows.push({ ...m, created_at: undefined, o: undefined, balance });
  }
  if (!started) rows.push({ date: range.from, no: '', what: 'Balance brought forward', ref: '', debit: null, credit: null, balance });
  return { key: 'ledger', title: `Account of ${sup?.name ?? 'supplier'}`, empty: 'No activity.', note: 'A minus balance is money paid in advance.', cols: [date(), text('no', 'ID', 13), text('what', 'Details', 38), text('ref', 'Bill / Reference', 18), money('debit', 'Purchase'), money('credit', 'Payment'), money('balance', 'Balance', false)], rows };
}

function supplierCards(books: Books, sup: any) {
  const docs = books.docs.filter((d) => d.supplier_id === sup?.id);
  const pays = books.pays.filter((p) => p.supplier_id === sup?.id);
  return [{ label: 'Total purchase', value: sum(docs.filter((d) => d.kind !== 'opening'), (d) => d.total) }, { label: 'Total paid', value: sum(pays, (p) => p.amount) }, { label: 'Outstanding due', value: sum(docs, (d) => books.dueOn(d, null)) }, { label: 'Advance held', value: sum(pays, (p) => books.advanceLeft(p)) }];
}

function cancelledTables(ctx: Ctx): Table[] {
  const when = (v: any) => (v ? new Date(new Date(v).getTime() + 6 * 3600_000).toISOString().slice(0, 10) : null);
  return [
    { key: 'void_entries', title: 'Cancelled entries', empty: 'None in this period.', cols: [text('no', 'Expense ID', 13), date('date', 'Expense Date'), text('name', 'Name', 32), text('party', 'Supplier / Employee', 22), money('total', 'Amount', false), text('reason', 'Reason', 34), text('by', 'Cancelled By', 16), date('on', 'Cancelled On')], rows: ctx.voided.docs.map((d) => ({ _id: d.id, no: d.expense_no, date: d.date, name: d.name, party: d.party_name ?? '', total: d.total, reason: d.void_reason ?? '', by: d.voided_by ?? '', on: when(d.voided_at) })) },
    { key: 'void_payments', title: 'Cancelled payments', empty: 'None in this period.', cols: [text('no', 'Payment ID', 13), date('date', 'Payment Date'), text('party', 'Paid To', 24), text('method', 'Method', 14), money('amount', 'Amount', false), money('charge', 'Charge', false), text('reason', 'Reason', 34), text('by', 'Cancelled By', 16), date('on', 'Cancelled On')], rows: ctx.voided.pays.map((p) => ({ _pay: p.id, no: p.payment_no, date: p.date, party: p.party_name ?? '', method: p.method_name, amount: p.amount, charge: p.charge, reason: p.void_reason ?? '', by: p.voided_by ?? '', on: when(p.voided_at) })) },
  ];
}
