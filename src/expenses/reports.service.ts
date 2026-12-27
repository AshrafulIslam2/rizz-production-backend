import { BadRequestException, Injectable } from '@nestjs/common';
import { Books, type Doc, type Line, type Pay } from './books';
import { type Actor, NOT_PEOPLE, can, mustHave } from './expense-access';
import { ExpenseCore, monthValue } from './expense-core.service';
import {
  CENT, HEADS, HEAD_LABEL, type Range, addMonths, dayLabel, dhakaToday, inRange, monthEnd, monthLabel, monthOf, monthStart, monthsBetween, presetRange, round2, sum,
} from './expense-rules';
import { leftOver } from './payments.service';
import { PayrollService } from './payroll.service';
import {
  type Ctx, FULL_COLS, STATUS_TEXT, advanceTables, bonusTable, build, chargeTables, closeTables, entryTable, fullRows, machineTables, overtimeTable, paymentTable, salaryTable, supplierTables, transportTables,
} from './report-builder';
import { REPORTS, type Report, type Table } from './report-types';
import { type Sheet, csv, workbook } from './xlsx';

const PEOPLE = ['salary', 'advance', 'overtime', 'bonus'];
/** These look further back than the chosen period. */
const WHOLE = ['price_history', 'supplier_ledger', 'supplier_due', 'advance', 'transport', 'due'];

@Injectable()
export class ReportsService {
  constructor(private readonly core: ExpenseCore, private readonly payroll: PayrollService) {}

  // ── Loading the books ─────────────────────────────────────────────────────

  /**
   * Everything that touches the period: entries of it, entries still unpaid, and
   * entries something was paid on since. `from` null loads all of it.
   */
  private async books(actor: Actor, from: string | null): Promise<Books> {
    const db = this.core.db;
    const all = can(actor, 'payroll');
    const live = { status: 'active', approval: 'approved' };
    const docWhere: any = { ...live, ...(all ? {} : NOT_PEOPLE.entries), ...(from ? { OR: [{ date: { gte: from } }, { due: { gt: 0 } }, { settlements: { some: { voided_at: null, date: { gte: from } } } }] } : {}) };
    const settlements = { where: { voided_at: null }, orderBy: [{ date: 'asc' }, { created_at: 'asc' }] };
    const [docs, pays] = await Promise.all([
      db.expense.findMany({ where: docWhere, include: { lines: { orderBy: { sort: 'asc' } }, settlements }, orderBy: [{ date: 'asc' }, { created_at: 'asc' }] }),
      db.expensePayment.findMany({
        where: { ...live, ...(all ? {} : NOT_PEOPLE.payments), ...(from ? { OR: [{ date: { gte: from } }, { settlements: { some: { voided_at: null, expense: docWhere } } }] } : {}) },
        include: { settlements, employee: { select: { location_type: true, location_id: true } } }, orderBy: [{ date: 'asc' }, { created_at: 'asc' }],
      }),
    ]);
    return new Books(docs as Doc[], pays as Pay[]);
  }

  /** File names of the slips on each entry, its payments included. */
  private async slips(docs: Doc[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const files = await this.core.db.expenseAttachment.findMany({ where: { removed_at: null, entity: { in: ['expense', 'payment'] } }, select: { entity: true, entity_id: true, filename: true } });
    const by = new Map<string, string[]>();
    for (const f of files) { const k = `${f.entity}:${f.entity_id}`; (by.get(k) ?? by.set(k, []).get(k)!).push(f.filename); }
    for (const d of docs) {
      const names = [...(by.get(`expense:${d.id}`) ?? []), ...new Set(d.settlements.flatMap((x) => by.get(`payment:${x.payment_id}`) ?? []))];
      if (names.length) out.set(d.id, names.join(', '));
    }
    return out;
  }

  // ── Dashboard ─────────────────────────────────────────────────────────────

  async dashboard(actor: Actor, q: any) {
    await this.payroll.ensure();
    const db = this.core.db;
    const today = dhakaToday();
    const month = monthValue(q?.month, 'Month') ?? monthOf(today);
    const firstTrend = addMonths(month, -11);
    const yearStart = `${month.slice(0, 4)}-01-01`;
    const from = monthStart(firstTrend) < yearStart ? monthStart(firstTrend) : yearStart;
    const people = can(actor, 'payroll');
    const [books, spent, pending, held, otPending] = await Promise.all([
      this.books(actor, from), this.spent(actor),
      db.expense.findMany({ where: { status: 'active', approval: 'pending', ...(people ? {} : NOT_PEOPLE.entries) }, orderBy: { created_at: 'desc' }, take: 8, select: { id: true, expense_no: true, name: true, total: true, date: true, created_by: true } }),
      db.expensePayment.findMany({ where: { status: 'active', approval: 'approved', OR: [{ supplier_id: { not: null } }, ...(people ? [{ employee_id: { not: null } }] : [])] }, select: { employee_id: true, amount: true, status: true, settlements: { where: { voided_at: null }, select: { amount: true } } } }),
      people ? db.overtimeEntry.count({ where: { status: 'active', approval: 'pending' } }) : 0,
    ]);
    const range = { from: monthStart(month), to: monthEnd(month) };
    const c = books.close(range);
    const inMonth = books.incurred(range);
    const total = (a: string, b: string) => Books.total(books.incurred({ from: a, to: b }));
    const charge = (a: string, b: string) => sum(books.incurred({ from: a, to: b }).filter((e) => e.head === 'charges'), (e) => e.amount);
    const year = month.slice(0, 4);

    const byMethod = new Map<string, number>();
    for (const e of inMonth.filter((x) => x.head === 'charges')) { const k = e.pay?.method_name ?? 'Entered by hand'; byMethod.set(k, round2((byMethod.get(k) ?? 0) + e.amount)); }

    const places = ['factory', 'showroom', 'other'].map((type) => {
      const mine = inMonth.filter((e) => (e.doc?.location_type ?? (e.pay ? books.chargeDoc(e.pay)?.location_type : null) ?? 'other') === type);
      const pick = (...heads: string[]) => sum(mine.filter((e) => heads.includes(e.head)), (e) => e.amount);
      return { type, bills: pick('factory_operating', 'showroom_operating', 'machine_rent', 'other', 'charges'), people: pick('salary', 'overtime', 'bonus'), material: pick('raw_material'), machine: pick('machine_purchase'), transport: pick('transport'), total: sum(mine, (e) => e.amount) };
    });
    const trend = monthsBetween(firstTrend, month).map((m) => {
      const r = { from: monthStart(m), to: monthEnd(m) };
      const inc = books.incurred(r); const cls = Books.byClass(inc);
      return { month: m, label: monthLabel(m), incurred: Books.total(inc), cash: Books.total(books.cash(r)), material: cls.purchase, operating: cls.operating, machine: cls.capital };
    });
    const suppliers = new Map<string, { id: string; name: string; due: number }>();
    for (const d of books.docs) if (d.supplier_id && d.due > CENT) { const r = suppliers.get(d.supplier_id) ?? { id: d.supplier_id, name: d.party_name ?? '', due: 0 }; r.due = round2(r.due + d.due); suppliers.set(d.supplier_id, r); }
    return {
      today, month, label: monthLabel(month, true), payroll_hidden: !people, spent,
      totals: { today: total(today, today), month: c.total_incurred, year: total(`${year}-01-01`, `${year}-12-31`), year_label: year, cash_today: Books.total(books.cash({ from: today, to: today })) },
      heads: HEADS.map((h) => ({ key: h.key, label: h.label, cls: h.cls, amount: c.heads[h.key] ?? 0 })),
      close: c, places, trend,
      charges: { today: charge(today, today), month: charge(range.from, range.to), year: charge(`${year}-01-01`, `${year}-12-31`), by_method: [...byMethod].map(([name, amount]) => ({ name, amount })).sort((a, b) => b.amount - a.amount) },
      supplier_due: sum([...suppliers.values()], (x) => x.due), top_dues: [...suppliers.values()].sort((a, b) => b.due - a.due).slice(0, 6),
      employee_due: sum(books.docs.filter((d) => d.employee_id), (d) => d.due), total_due: sum(books.docs, (d) => d.due),
      advance: { employees: sum(held.filter((p: any) => p.employee_id), (p: any) => leftOver(p)), suppliers: sum(held.filter((p: any) => !p.employee_id), (p: any) => leftOver(p)) },
      pending: { entries: pending, overtime: otPending },
    };
  }

  /** Every taka that has gone out since the first entry, and how much of it in each year: "cash out" of all time. */
  private async spent(actor: Actor) {
    const days = await this.core.db.expensePayment.groupBy({
      by: ['date'], where: { status: 'active', approval: 'approved', opening: false, ...(can(actor, 'payroll') ? {} : NOT_PEOPLE.payments) }, _sum: { amount: true, charge: true }, orderBy: { date: 'asc' },
    });
    const years = new Map<string, number>();
    for (const d of days) { const y = d.date.slice(0, 4); years.set(y, round2((years.get(y) ?? 0) + (d._sum.amount ?? 0) + (d._sum.charge ?? 0))); }
    return { total: sum([...years.values()], (x) => x), since: days[0]?.date ?? null, years: [...years].map(([year, amount]) => ({ year, amount })) };
  }

  // ── Reports ───────────────────────────────────────────────────────────────

  catalog(actor: Actor) {
    return REPORTS.filter((r) => can(actor, 'payroll') || !PEOPLE.includes(r.key));
  }

  private async context(actor: Actor, type: string, q: any): Promise<{ ctx: Ctx; filters: string[] }> {
    await this.payroll.ensure();
    const db = this.core.db;
    const today = dhakaToday();
    const { week_starts_on } = await this.core.settings();
    const preset = q?.preset ? String(q.preset) : q?.from || q?.to ? 'custom' : 'this_month';
    const range: Range = presetRange(preset, today, week_starts_on, q?.from, q?.to);
    const books = await this.books(actor, WHOLE.includes(type) ? null : range.from);
    const people = can(actor, 'payroll');
    const [suppliers, employees, machines, locations, categories, accounts, methods] = await Promise.all([
      db.supplier.findMany({ orderBy: { name: 'asc' }, select: { id: true, name: true, company_name: true, phone: true } }),
      people ? db.employee.findMany({ orderBy: { name: 'asc' }, select: { id: true, name: true, emp_no: true, location_type: true, location_id: true } }) : [],
      db.machine.findMany({ select: { id: true, name: true, code: true, brand: true, model: true } }),
      db.expenseLocation.findMany({ select: { id: true, name: true } }), db.expenseCategory.findMany({ select: { id: true, name: true } }),
      db.expenseAccount.findMany({ select: { id: true, name: true } }), db.expensePaymentMethod.findMany({ select: { code: true, name: true } }),
    ]);

    const has = (v: string | null | undefined, t: unknown) => String(v ?? '').toLowerCase().includes(String(t).trim().toLowerCase());
    const eq = (v: string | null | undefined, t: unknown) => String(v ?? '').toLowerCase() === String(t).trim().toLowerCase();
    const lineFilters = ['material', 'material_code', 'color', 'thickness', 'material_id', 'type_key'].some((k) => q?.[k]);
    const keepLine = (l: Line) => (!q?.material || has(l.name, q.material) || has(l.type_name, q.material)) && (!q?.material_code || has(l.code, q.material_code)) && (!q?.color || eq(l.color, q.color))
      && (!q?.thickness || eq(l.thickness, q.thickness)) && (!q?.material_id || l.material_id === q.material_id) && (!q?.type_key || l.type_key === q.type_key);
    const keepPay = (p: Pay) => (!q?.supplier_id || p.supplier_id === q.supplier_id) && (!q?.employee_id || p.employee_id === q.employee_id) && (!q?.method || p.method_code === q.method) && (!q?.account_id || p.account_id === q.account_id);
    const keepDoc = (d: Doc) => (!q?.location_type || d.location_type === q.location_type) && (!q?.location_id || d.location_id === q.location_id)
      && (!q?.head || d.head === q.head || (q.head === 'overtime' && d.head === 'salary')) && (!q?.category_id || d.category_id === q.category_id || d.subcategory_id === q.category_id) && (!q?.subcategory_id || d.subcategory_id === q.subcategory_id)
      && (!q?.supplier_id || d.supplier_id === q.supplier_id) && (!q?.employee_id || d.employee_id === q.employee_id) && (!q?.machine_id || d.machine_id === q.machine_id)
      && (!q?.pay_status || (q.pay_status === 'outstanding' ? d.due > CENT : d.pay_status === q.pay_status)) && (!lineFilters || d.lines.some(keepLine))
      && (!(q?.method || q?.account_id) || d.settlements.some((s) => { const p = books.payById.get(s.payment_id); return !!p && keepPay(p); }));
    // A payment without an entry (an advance, a charge) follows the place of its employee or of the entry it paid.
    const placed = q?.location_type || q?.location_id;
    const other = q?.head || q?.category_id || q?.subcategory_id || q?.machine_id || q?.pay_status || lineFilters;
    const keepLoose = (p: Pay) => {
      if (!placed && !other) return true;
      const on = books.chargeDoc(p);
      if (on) return keepDoc(on);
      if (other) return false;
      return !!p.employee && (!q?.location_type || p.employee.location_type === q.location_type) && (!q?.location_id || p.employee.location_id === q.location_id);
    };

    const name = (rows: any[], id: unknown, key = 'id') => rows.find((r: any) => r[key] === id)?.name ?? String(id);
    const filters = [
      q?.location_id ? `Location: ${name(locations, q.location_id)}` : q?.location_type ? `Location: ${q.location_type === 'factory' ? 'Factory' : q.location_type === 'showroom' ? 'Showroom' : 'Other'}` : '',
      q?.head ? `Heading: ${HEAD_LABEL[q.head] ?? q.head}` : '', q?.category_id ? `Category: ${name(categories, q.category_id)}` : '', q?.subcategory_id ? `Subcategory: ${name(categories, q.subcategory_id)}` : '',
      q?.supplier_id ? `Supplier: ${name(suppliers, q.supplier_id)}` : '', q?.employee_id ? `Employee: ${name(employees, q.employee_id)}` : '', q?.material ? `Material: ${q.material}` : '', q?.material_code ? `Code: ${q.material_code}` : '',
      q?.color ? `Color: ${q.color}` : '', q?.thickness ? `Thickness: ${q.thickness}` : '', q?.method ? `Method: ${name(methods, q.method, 'code')}` : '', q?.account_id ? `Account: ${name(accounts, q.account_id)}` : '',
      q?.pay_status ? `Status: ${q.pay_status === 'outstanding' ? 'Not fully paid' : STATUS_TEXT[q.pay_status] ?? q.pay_status}` : '',
    ].filter(Boolean);

    let overtime: any[] = [];
    if (type === 'overtime') {
      overtime = (await this.payroll.overtime({ from: range.from ?? undefined, to: range.to ?? undefined, employee_id: q?.employee_id, location_type: q?.location_type })).rows;
    }
    let voided: Ctx['voided'] = { docs: [], pays: [] };
    if (type === 'cancelled') {
      const w = { status: 'void', ...(range.from || range.to ? { date: { ...(range.from ? { gte: range.from } : {}), ...(range.to ? { lte: range.to } : {}) } } : {}) };
      const [docs, pays] = await Promise.all([
        db.expense.findMany({ where: { ...w, ...(people ? {} : NOT_PEOPLE.entries), NOT: { kind: 'salary' } }, orderBy: { voided_at: 'desc' } }), db.expensePayment.findMany({ where: { ...w, ...(people ? {} : NOT_PEOPLE.payments) }, orderBy: { voided_at: 'desc' } }),
      ]);
      voided = { docs, pays };
    }
    const slips = ['detailed', 'factory', 'showroom', 'due', 'supplier_due'].includes(type) ? await this.slips(books.docs) : new Map<string, string>();
    return {
      filters,
      ctx: {
        books, range, today, weekStartsOn: week_starts_on, basis: q?.basis === 'payment' ? 'payment' : 'expense', keepDoc, keepLine, keepPay, keepLoose,
        suppliers, employees: employees.filter((e: any) => (!q?.employee_id || e.id === q.employee_id) && (!q?.location_type || e.location_type === q.location_type)), machines, overtime, voided, slips, supplierId: q?.supplier_id || null,
      },
    };
  }

  async run(actor: Actor, type: string, q: any): Promise<Report> {
    const about = REPORTS.find((r) => r.key === type);
    if (!about) throw new BadRequestException('Unknown report.');
    if (PEOPLE.includes(type)) mustHave(actor, 'payroll');
    const { ctx, filters } = await this.context(actor, type, q);
    const made = build(type, ctx);
    return {
      type, title: about.label, period: ctx.range.label, from: ctx.range.from, to: ctx.range.to, basis: ctx.basis, filters, cards: made.cards, tables: made.tables,
      notes: [...made.notes, ...(can(actor, 'payroll') ? [] : ['Salaries, bonuses and employee advances are left out: your login may not see them.'])],
      generated_at: new Date().toISOString(), generated_by: actor.name, company: await this.core.company(),
    };
  }

  // ── Monthly Expense Sheet ─────────────────────────────────────────────────

  /** The 13 tabs, all from the same books, closed on the last day of the month. */
  async monthly(actor: Actor, q: any) {
    mustHave(actor, 'payroll');
    await this.payroll.ensure();
    const month = monthValue(q?.month, 'Month', true)!;
    const range = { from: monthStart(month), to: monthEnd(month), label: monthLabel(month, true) };
    const db = this.core.db;
    const books = await this.books(actor, null);
    const [slips, suppliers, employees, machines, ot] = await Promise.all([
      this.slips(books.docs), db.supplier.findMany({ orderBy: { name: 'asc' } }), db.employee.findMany({ orderBy: { name: 'asc' } }), db.machine.findMany({}),
      this.payroll.overtime({ month }),
    ]);
    const to = range.to;
    const docs = books.docs.filter((d) => d.kind !== 'opening' && inRange(d.date, range));
    const incurred = books.incurred(range);
    const chargePays = [...new Set(incurred.filter((e) => e.what === 'charge').map((e) => e.pay!))];
    const pays = books.pays.filter((p) => !p.opening && inRange(p.date, range));
    const x = { books, slips };
    const of = (type: string) => docs.filter((d) => d.location_type === type && ['expense', 'salary', 'bonus'].includes(d.kind));
    const full = (list: Doc[], charges: Pay[] = []): Table => ({ key: 'full', title: '', cols: FULL_COLS, rows: fullRows(x, list, charges, to), empty: 'No entries in this month.' });
    const summary = closeTables(books, range);
    const tabs: { name: string; tables: Table[] }[] = [
      { name: 'Monthly Summary', tables: summary },
      { name: 'All Expenses', tables: [full(docs, chargePays)] },
      { name: 'Raw Material Purchases', tables: [full(docs.filter((d) => d.kind === 'purchase'))] },
      { name: 'Factory Expenses', tables: [entryTable(x, of('factory'), 'Factory expenses', 'factory', to)] },
      { name: 'Showroom Expenses', tables: [entryTable(x, of('showroom'), 'Showroom expenses', 'showroom', to)] },
      { name: 'Employee Salary', tables: [salaryTable(books, docs, 'Employee salary', to)] },
      { name: 'Employee Advance', tables: advanceTables(books, range, employees, () => true) },
      { name: 'Overtime & Bonus', tables: [overtimeTable(ot.rows), bonusTable(books, docs, to)] },
      { name: 'Machine & Assets', tables: machineTables(books, docs, machines, to) },
      { name: 'Transport Expenses', tables: transportTables(books, docs, to) },
      { name: 'Supplier Payments & Due', tables: [supplierTables(books, suppliers, range), paymentTable(books, pays.filter((p) => p.supplier_id), 'Payments to suppliers this month')] },
      { name: 'Transaction Charges', tables: chargeTables(books, incurred) },
      { name: 'Payment History', tables: [paymentTable(books, pays, 'Every payment of the month')] },
    ];
    const close = books.close(range);
    return {
      month, title: 'Monthly Expense Sheet', period: range.label, tabs, close,
      cards: [{ label: 'Total Expense Incurred', value: close.total_incurred }, { label: 'Total Cash Outflow', value: close.cash.total }, { label: 'Total Outstanding Due', value: close.dues.total }],
      running: to > dhakaToday() ? `${range.label} is still running: the salary of the whole month is counted, bills and payments up to ${dayLabel(dhakaToday())}.` : null,
      generated_at: new Date().toISOString(), generated_by: actor.name, company: await this.core.company(),
    };
  }

  // ── Files ─────────────────────────────────────────────────────────────────

  private stamp(iso: string) {
    const d = new Date(new Date(iso).getTime() + 6 * 3600_000).toISOString();
    return `${dayLabel(d.slice(0, 10))}, ${d.slice(11, 16)}`;
  }

  async exportReport(actor: Actor, type: string, q: any) {
    const r = await this.run(actor, type, q);
    const heading = [`${r.company.name} — ${r.title}`, r.company.tagline, `Period: ${r.period}${r.filters.length ? ` · ${r.filters.join(' · ')}` : ''}`, `Generated ${this.stamp(r.generated_at)} by ${r.generated_by}`, ...r.notes];
    const file = `RIZZ-${type.replace(/_/g, '-')}-${(r.from ?? 'all')}${r.to && r.to !== r.from ? `-to-${r.to}` : ''}`;
    if (q?.format === 'csv') return { name: `${file}.csv`, mime: 'text/csv; charset=utf-8', data: csv(heading, r.tables) };
    // Small summaries share a sheet; lists get a sheet each, with their own filter and frozen header.
    const small = r.tables.every((t) => t.rows.length < 30) && ['summary', 'charges'].includes(type);
    const sheets: Sheet[] = small || r.tables.length < 2 ? [{ name: r.title.replace(/ Report$/, ''), heading, tables: r.tables }] : r.tables.map((t) => ({ name: t.title, heading: [`${r.company.name} — ${r.title}`, t.title, ...heading.slice(2)], tables: [t] }));
    return { name: `${file}.xlsx`, mime: XLSX, data: workbook(sheets, r.generated_by) };
  }

  async exportMonthly(actor: Actor, q: any) {
    const m = await this.monthly(actor, q);
    const stamp = `Generated ${this.stamp(m.generated_at)} by ${m.generated_by}`;
    const head = (tab: string) => [`${m.company.name} — ${tab}`, `${m.company.tagline}  ${m.company.address}`, `${m.title}: ${m.period}`, stamp];
    if (q?.format === 'csv') {
      return { name: `RIZZ-expense-sheet-${m.month}.csv`, mime: 'text/csv; charset=utf-8', data: csv(head('Monthly Expense Sheet').concat(m.running ? [m.running] : []), [{ ...m.tabs[1].tables[0], title: 'All Expenses' }, ...m.tabs[0].tables]) };
    }
    const sheets: Sheet[] = m.tabs.map((t, i) => ({ name: `${t.name}`, heading: i === 0 && m.running ? [...head(t.name), m.running] : head(t.name), tables: i === 0 ? t.tables.map(liveTotals) : t.tables }));
    return { name: `RIZZ-expense-sheet-${m.month}.xlsx`, mime: XLSX, data: workbook(sheets, m.generated_by) };
  }
}

export const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** The summary's own totals become formulas over the lines above them. */
function liveTotals(t: Table): Table {
  const rows = t.rows.map((r, i) => {
    if (r.label === 'Total Expense Incurred' || r.label === 'Total Cash Outflow') return { ...r, _f: `SUM({-${i}}:{-1})` };
    if (r.label === 'Total Outstanding Due to Date') return { ...r, _f: `{-${i}}-{-${i - 1}}+{-1}` };
    return r;
  });
  return { ...t, rows };
}
