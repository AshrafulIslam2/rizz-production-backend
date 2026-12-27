import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { EntriesService } from './entries.service';
import type { Actor } from './expense-access';
import { ExpenseCore, s } from './expense-core.service';
import { addDays, dhakaToday, round2, sum, tk } from './expense-rules';
import { hasStaff, planStaff } from './import-people';
import { COLUMNS, type Item, LOT, OLD_PAY, OLD_SALARY, type Plan, type Refs, findMaterial, findSupplier, hasEntries, outline, plan, printOf } from './import-plan';
import { MaterialsService } from './materials.service';
import { PartiesService } from './parties.service';
import { PayrollService } from './payroll.service';
import type { Col } from './report-types';
import { SetupService } from './setup.service';
import { type Sheet, workbook } from './xlsx';
import { NotExcel, type Workbook, readWorkbook } from './xlsx-read';

type Upload = { buffer: Buffer; originalname: string } | undefined;
type Entered = { id: string; no: string; rows: string[]; total: number; print: string };
type Batch = { id: string; file: string; at: Date; by: string; entries: Entered[]; undone: Set<string>; undone_at: Date | null; undone_by: string | null };

/** Entries made (or cancelled) in one request: a long file goes in several short steps. */
const STEP = 40;
/** Payments to employees remember their ID in the Excel, so they are never entered twice. */
const KEY = 'excel:';

/**
 * Old months from Excel. A file is read twice: once to show what will happen,
 * once to do it. What went in is kept in the history (entity "import"), which is
 * how a row is known to be in already and how a whole import can be undone.
 */
@Injectable()
export class ImportService {
  constructor(
    private readonly core: ExpenseCore, private readonly entries: EntriesService, private readonly materials: MaterialsService,
    private readonly parties: PartiesService, private readonly setup: SetupService, private readonly payroll: PayrollService,
  ) {}

  /** It writes suppliers, materials, categories, salaries and payments at once, so it is the owner's. */
  private owner(actor: Actor) {
    if (!actor.owner) throw new ForbiddenException('Only the owner login can import old entries.');
  }

  private read(file: Upload): { name: string; book: Workbook } {
    if (!file?.buffer?.length) throw new BadRequestException('Choose the Excel file.');
    return { name: Buffer.from(file.originalname, 'latin1').toString('utf8').slice(0, 150), book: this.told(() => readWorkbook(file.buffer)) };
  }
  /** What is wrong with the file is said to the person, not logged as a crash. */
  private told<T>(fn: () => T): T {
    try { return fn(); } catch (e) { if (e instanceof NotExcel) throw new BadRequestException(e.message); throw e; }
  }

  // ── What went in before ───────────────────────────────────────────────────

  private async batches(tx: any): Promise<Batch[]> {
    const rows = await tx.expenseHistory.findMany({ where: { entity: 'import' }, orderBy: { created_at: 'asc' } });
    const out = new Map<string, Batch>();
    for (const r of rows) {
      const b: Batch = out.get(r.entity_id) ?? { id: r.entity_id, file: r.before?.file ?? '', at: r.created_at, by: r.by, entries: [], undone: new Set(), undone_at: null, undone_by: null };
      if (r.action === 'imported') b.entries.push(...(r.before?.entries ?? []));
      if (r.action === 'undone') { for (const id of r.before?.entries ?? []) b.undone.add(id); b.undone_at = r.created_at; b.undone_by = r.by; }
      out.set(r.entity_id, b);
    }
    return [...out.values()];
  }

  private async plan(tx: any, book: Workbook): Promise<Plan> {
    const about = this.told(() => outline(book));
    const mine = new Set(about.ids.map((id) => id.toLowerCase()));
    const entered: Refs['entered'] = new Map(); const own = new Set<string>();
    for (const b of await this.batches(tx)) {
      for (const e of b.entries) {
        if (b.undone.has(e.id)) continue;
        for (const id of e.rows.map((x) => x.toLowerCase())) { entered.set(id, e); if (mine.has(id)) own.add(e.id); }
      }
    }
    const [locations, methods, units, categories, types, materials, suppliers, there, salaries] = await Promise.all([
      tx.expenseLocation.findMany({ orderBy: [{ sort: 'asc' }, { name: 'asc' }] }), tx.expensePaymentMethod.findMany({ select: { code: true, name: true } }),
      tx.expenseOption.findMany({ where: { list: 'unit' }, select: { value: true } }), tx.expenseCategory.findMany({ orderBy: { sort: 'asc' } }),
      tx.materialCategory.findMany({ where: { parent_id: { not: null } }, include: { parent: { select: { name: true } } }, orderBy: { sort: 'asc' } }),
      tx.material.findMany({ select: { id: true, code: true, name: true, category_id: true }, orderBy: { created_at: 'asc' } }), tx.supplier.findMany({ select: { id: true, name: true, phone: true }, orderBy: { created_at: 'asc' } }),
      about.from ? tx.expense.findMany({
        where: { status: 'active', kind: { in: ['expense', 'purchase', 'machine', 'transport'] }, date: { gte: about.from, lte: about.to } },
        select: { id: true, expense_no: true, kind: true, date: true, total: true, name: true, party_name: true, supplier_id: true },
      }) : [],
      tx.expense.findMany({ where: { kind: { in: ['salary', 'bonus'] }, status: 'active', total: { gt: 0 } }, select: { kind: true, month: true, date: true, party_name: true, expense_no: true } }),
    ]);
    const refs: Refs = {
      today: dhakaToday(), locations, methods, units: units.map((u: any) => u.value), categories, materials, suppliers, entered, salaries,
      types: types.map((t: any) => ({ id: t.id, key: t.key, name: t.name, group_name: t.parent?.name ?? '' })), there: there.filter((e: any) => !own.has(e.id)),
    };
    return this.told(() => plan(book, refs));
  }

  // ── Showing ───────────────────────────────────────────────────────────────

  /** Everything the import would do, without doing it. */
  async preview(actor: Actor, file: Upload) {
    this.owner(actor);
    const { name, book } = this.read(file);
    // One file can hold the entries of a month, its employees and what they were paid.
    const staff = hasStaff(book) ? await this.staff(this.core.db, book) : null;
    if (staff && !hasEntries(book)) return { kind: 'people', file: name, ...staff };
    const p = await this.plan(this.core.db, book);
    return {
      kind: 'entries', staff, file: name, sheet: p.sheet, totals: p.totals, changed: p.changed, problems: p.rows.filter((r) => r.state === 'problem'), waiting: p.rows.filter((r) => r.state === 'waiting'), skipped: p.rows.filter((r) => r.state === 'skipped'),
      new_categories: p.new_categories, new_suppliers: p.new_suppliers, same_phone: p.same_phone,
      new_materials: p.new_materials.map((m) => ({ name: m.name, code: m.code, type: m.type.name, detail: [m.brand, ...m.colors, ...m.thicknesses, ...m.sizes].filter(Boolean).join(', ') })),
      entries: p.items.map((i) => ({
        rows: i.rows.map((r) => r.at), state: i.state, like: i.like, kind: i.kind, date: i.date, category: headline(i), name: i.name, place: i.place.name, party: i.party, method: i.method_name, note: i.note, total: i.total, due: round2(i.total - i.paid),
        lines: i.lines.map((l) => ({ name: l.name, detail: [l.code, l.color, l.thickness, l.size && `size ${l.size}`].filter(Boolean).join(' · '), qty: l.qty, unit: l.unit, unit_price: l.unit_price, total: l.total, note: l.note })),
      })),
    };
  }

  /** The imports so far, newest first. */
  async list(actor: Actor) {
    this.owner(actor);
    const all = await this.batches(this.core.db);
    const ids = all.flatMap((b) => b.entries.map((e) => e.id));
    const live = new Set((ids.length ? await this.core.db.expense.findMany({ where: { id: { in: ids }, status: 'active' }, select: { id: true } }) : []).map((e: any) => e.id));
    return all.reverse().map((b) => {
      const mine = b.entries.filter((e) => live.has(e.id));
      return { id: b.id, file: b.file, at: b.at, by: b.by, entries: b.entries.length, amount: sum(b.entries, (e) => e.total), live: mine.length, live_amount: sum(mine, (e) => e.total), undone_at: b.undone_at, undone_by: b.undone_by, undone: b.entries.every((e) => b.undone.has(e.id)) };
    });
  }

  // ── Entering ──────────────────────────────────────────────────────────────

  /**
   * Enters the next entries of the file. The screen calls it until nothing is
   * left; if it stops half way, starting again goes on where it stopped.
   */
  async run(actor: Actor, file: Upload, dto: any) {
    this.owner(actor);
    const { name, book } = this.read(file);
    const batch = s(dto?.batch, 60);
    if (!batch || !/^[\w-]{8,60}$/.test(batch)) throw new BadRequestException('Load the file again.');
    const staff = hasStaff(book);
    if (hasEntries(book) || !staff) {
      const r = await this.enterSome(actor, book, name, batch, dto);
      if (r.entered || !staff) return { ...r, left: r.left + (staff ? this.stillNew(await this.staff(this.core.db, book)) : 0) };
    }
    return this.addStaff(actor, book, name);
  }

  private enterSome(actor: Actor, book: Workbook, name: string, batch: string, dto: any) {
    return this.core.write(async (tx) => {
      const p = await this.plan(tx, book);
      // Entries that look like one already there go in only when they were ticked, by their first row.
      const ticked = new Set(String(dto?.similar ?? '').split(',').map(Number));
      const open = p.items.filter((i) => i.state === 'ready' || ticked.has(i.rows[0].at));
      const now = open.slice(0, STEP);
      const made: Entered[] = [];
      for (const item of now) made.push(await this.enter(tx, actor, item, p, name));
      if (made.length) await this.core.log(tx, 'import', batch, 'imported', `${name}: ${made.length} entries, ${tk(sum(made, (e) => e.total))}`, actor.name, { file: name, entries: made });
      return { entered: made.length, amount: sum(made, (e) => e.total), left: open.length - now.length };
    });
  }

  // ── Employees, and what they were paid ────────────────────────────────────

  private async staff(tx: any, book: Workbook) {
    const [locations, methods, employees, paid] = await Promise.all([
      tx.expenseLocation.findMany({ orderBy: [{ sort: 'asc' }, { name: 'asc' }] }), tx.expensePaymentMethod.findMany({ select: { code: true, name: true } }), tx.employee.findMany({ select: { emp_no: true, name: true } }),
      tx.expensePayment.findMany({ where: { client_key: { startsWith: KEY } }, select: { client_key: true } }),
    ]);
    // "excel:DEC-W63:0" → "DEC-W63". A payment that was cancelled afterwards stays known, so it does not come back by itself.
    return planStaff(book, { today: dhakaToday(), locations, methods, employees, paid: new Set(paid.map((p: any) => p.client_key.slice(KEY.length).replace(/:\d+$/, ''))) });
  }
  private stillNew(p: { totals: { people: number; pays: number } }) { return p.totals.people + p.totals.pays; }

  /** Adds the employees that are not there yet, with the advance they hold; when all are in, the payments. */
  private async addStaff(actor: Actor, book: Workbook, file: string) {
    await this.payroll.ensure();
    return this.core.write(async (tx) => {
      const p = await this.staff(tx, book);
      const people = p.people.filter((x) => x.state === 'new').slice(0, STEP);
      const pays = people.length ? [] : p.pays.filter((x) => x.state === 'new').slice(0, STEP);
      const told = async (row: number, name: string, fn: () => Promise<unknown>) => {
        try { await fn(); } catch (e: any) { if (e?.getStatus?.() < 500) throw new BadRequestException(`${file}, row ${row} (${name}): ${e.message}`); throw e; }
      };
      for (const x of people) {
        await told(x.at, x.name, async () => {
          const id = await this.payroll.createTx(tx, actor, {
            name: x.name, designation: x.designation, department: x.department, location_id: x.place!.id, phone: x.phone, note: x.note, joining_date: x.joined, monthly_salary: x.salary, payroll_start: x.start,
            salary_type: x.weekly ? 'weekly' : 'monthly', weekly_amount: x.weekly, ot_eligible: x.overtime, opening_due: x.due, opening_advance: x.advance, confirm_duplicate: true,
          }, x.emp_no);
          await this.core.log(tx, 'employee', id, 'imported', `From Excel: ${file}, row ${x.at}`, actor.name);
          if (x.paid) await this.payroll.payOneTx(tx, actor, { employee_id: id, method_code: x.method, amount: x.paid, charge: 0 }, { month: x.start, date: x.paid_on!, note: `From Excel: ${file}` });
        });
      }
      for (const x of pays) {
        await told(x.at, x.name, async () => {
          const e = await tx.employee.findUnique({ where: { emp_no: x.emp_no! }, select: { id: true } });
          const row = { method_code: x.method, amount: x.amount, charge: 0 }; const key = `${KEY}${x.id}`; const note = [x.note, `From Excel: ${file}`].filter(Boolean).join('. ');
          if (x.advance) await this.payroll.giveAdvanceTx(tx, actor, { employee_id: e.id, payments: [row], date: x.date, note, client_key: key, confirm_duplicate: true });
          else await this.payroll.payOneTx(tx, actor, { employee_id: e.id, ...row }, { month: x.month, date: x.date!, note, key });
        });
      }
      return { entered: 0, people: people.length, pays: pays.length, amount: round2(sum(people, (x) => x.paid) + sum(pays, (x) => x.amount)), left: this.stillNew(p) - people.length - pays.length };
    });
  }

  private async enter(tx: any, actor: Actor, i: Item, p: Plan, file: string): Promise<Entered> {
    const at = `row ${i.rows.map((r) => r.at).join(', ')}`;
    try {
      const base = { kind: i.kind, date: i.date, location_id: i.place.id, confirm_duplicate: true, payments: i.paid > 0 ? [{ method_code: i.method, amount: i.paid, charge: 0 }] : [] };
      const supplier = i.kind === 'purchase' || i.kind === 'machine' ? await this.supplierOf(tx, actor, i) : null;
      const party = { supplier_id: supplier?.id ?? null, party_name: i.party };
      let dto: any;
      if (i.kind === 'purchase') {
        const lines: any[] = [];
        for (const l of i.lines) {
          const m = l.type && l.unit !== LOT ? await this.materialOf(tx, actor, l, p) : null;
          lines.push({ material_id: m?.id ?? null, type_key: l.type?.key ?? l.type?.id, type_name: l.type?.name, group_name: l.type?.group_name, name: l.name, code: l.code, color: l.color, thickness: l.thickness, size: l.size, qty: l.qty, unit: l.unit, unit_price: l.unit_price, note: l.note });
        }
        dto = { ...base, ...party, lines };
      } else if (i.kind === 'machine') {
        dto = { ...base, ...party, machine_name: i.name, quantity: i.quantity, purchase_price: round2(i.total / i.quantity), brand: i.brand, note: i.note };
      } else if (i.kind === 'transport') {
        dto = { ...base, ...party, name: i.name, local: i.total, note: i.note };
      } else {
        const category = await this.categoryOf(tx, actor, i);
        dto = { ...base, ...party, ...category, name: i.name, month: i.month, amount: i.total, note: i.note };
      }
      const e = await this.entries.createTx(tx, actor, dto);
      const old = [...new Set(i.rows.map((r) => r.source).filter(Boolean))].join('; ');
      await this.core.log(tx, 'expense', e.id, 'imported', `From old Excel: ${file}, ${at}${old ? ` — ${old}` : ''}`, actor.name);
      return { id: e.id, no: e.expense_no, rows: i.rows.map((r) => r.id), total: i.total, print: printOf(i.rows) };
    } catch (e: any) {
      if (e?.getStatus?.() < 500) throw new BadRequestException(`${file}, ${at} (${i.name}): ${e.message}`);
      throw e;
    }
  }

  private async supplierOf(tx: any, actor: Actor, i: Item) {
    if (!i.party) return null;
    const list = await tx.supplier.findMany({ select: { id: true, name: true, phone: true }, orderBy: { created_at: 'asc' } });
    const sells = i.kind === 'machine' ? ['Machine & Asset'] : [...new Set(i.lines.map((l) => l.type?.group_name).filter(Boolean))];
    return findSupplier<{ id: string; name: string; phone: string | null }>(list, i) ?? this.parties.createSupplierTx(tx, actor, { name: i.party, phone: i.phone, material_categories: sells, confirm_duplicate: true });
  }

  private async materialOf(tx: any, actor: Actor, l: Item['lines'][number], p: Plan) {
    const list = await tx.material.findMany({ where: l.code ? { code: l.code } : { category_id: l.type!.id }, select: { id: true, code: true, name: true, category_id: true }, orderBy: { created_at: 'asc' } });
    const found = findMaterial<{ id: string; code: string; name: string; category_id: string }>(list, l);
    if (found) return found;
    const m = p.new_materials.find((x) => findMaterial([{ code: x.code ?? '', name: x.name, category_id: x.type.id }], l));
    return this.materials.createTx(tx, actor, { name: l.name, code: l.code, category_id: l.type!.id, unit: m?.unit ?? l.unit, brand: m?.brand ?? l.brand, colors: m?.colors ?? [], thicknesses: m?.thicknesses ?? [], sizes: m?.sizes ?? [], confirm_duplicate: true });
  }

  private async categoryOf(tx: any, actor: Actor, i: Item): Promise<{ category_id: string; subcategory_id: string | null }> {
    const c = i.category!;
    const find = (name: string, parent_id: string | null, group: string) => tx.expenseCategory.findFirst({ where: { name: { equals: name, mode: 'insensitive' }, parent_id, group } });
    let main = c.id ? { id: c.id } : c.key ? await tx.expenseCategory.findUnique({ where: { key: c.key } }) : await find(c.name, null, c.group);
    const old = OLD_PAY.find((o) => o.key === c.key);
    if (!main && old) {
      // Switched off, so it is not offered in Add Expense: new ones belong in Salary Management and Eid Bonus Management.
      main = await tx.expenseCategory.create({ data: { ...old, active: false, sort: 900 } });
      await this.core.log(tx, 'settings', main.id, 'category', `Category ${old.name} added for what was paid before this system`, actor.name);
    }
    main ??= await this.setup.saveCategoryTx(tx, actor, { name: c.name, group: c.group });
    if (!i.sub) return { category_id: main.id, subcategory_id: null };
    const sub = i.sub.id ? { id: i.sub.id } : (await find(i.sub.name, main.id, c.group)) ?? (await this.setup.saveCategoryTx(tx, actor, { name: i.sub.name, parent_id: main.id }));
    return { category_id: main.id, subcategory_id: sub.id };
  }

  // ── Undoing ───────────────────────────────────────────────────────────────

  /** Cancels what an import entered, with its payments. The rows can then be imported again. */
  async undo(actor: Actor, id: string, dto: any) {
    this.owner(actor);
    const why = s(dto?.reason, 200);
    if (!why) throw new BadRequestException('Write why the import is undone.');
    return this.core.write(async (tx) => {
      const b = (await this.batches(tx)).find((x) => x.id === id);
      if (!b) throw new NotFoundException('That import was not found.');
      const open = b.entries.filter((e) => !b.undone.has(e.id));
      const now = open.slice(0, STEP);
      const live = new Set((await tx.expense.findMany({ where: { id: { in: now.map((e) => e.id) }, status: 'active' }, select: { id: true } })).map((e: any) => e.id));
      for (const e of now) {
        if (!live.has(e.id)) continue;
        try { await this.entries.cancelTx(tx, actor, e.id, { reason: `Import undone: ${why}`, payments: 'void' }); } catch (x: any) {
          if (x?.getStatus?.() < 500) throw new BadRequestException(`${e.no} could not be cancelled: ${x.message}`);
          throw x;
        }
      }
      if (now.length) await this.core.log(tx, 'import', id, 'undone', `${b.file}: ${now.length} entries undone — ${why}`, actor.name, { entries: now.map((e) => e.id) });
      return { cancelled: live.size, left: open.length - now.length };
    });
  }

  // ── The empty format ──────────────────────────────────────────────────────

  async template() {
    const db = this.core.db;
    const [categories, types, units, methods, locations] = await Promise.all([
      db.expenseCategory.findMany({ where: { parent_id: null, active: true }, orderBy: { sort: 'asc' }, select: { name: true } }),
      db.materialCategory.findMany({ where: { parent_id: { not: null }, active: true }, include: { parent: true }, orderBy: { sort: 'asc' } }),
      db.expenseOption.findMany({ where: { list: 'unit', active: true }, orderBy: { sort: 'asc' }, select: { value: true } }),
      db.expensePaymentMethod.findMany({ where: { active: true }, orderBy: { sort: 'asc' }, select: { name: true } }), db.expenseLocation.findMany({ where: { active: true }, orderBy: { sort: 'asc' }, select: { name: true } }),
    ]);
    const text = (key: string, label: string, width = 26): Col => ({ key, label, type: 'text', width });
    const typed = (k: string): Col['type'] => (k === 'date' ? 'date' : k === 'amount' || k === 'paid' ? 'money' : k === 'qty' ? 'qty' : 'text');
    const lists = [['Raw Material Purchase', 'Machine & Asset', 'Transport Expenses', ...OLD_PAY.map((o) => o.name), ...categories.map((c: any) => c.name)], types.map((t: any) => t.name), types.map((t: any) => t.parent?.name ?? ''), units.map((u: any) => u.value), [...methods.map((m: any) => m.name), 'Due'], locations.map((l: any) => l.name)];
    const day = (n: number) => addDays(dhakaToday(), -n);
    const sheets: Sheet[] = [
      { name: 'Entries', heading: ['Old entries', 'One row for each item, under the black line. The sheets "Example", "How to fill" and "Lists" show how.'], tables: [{ key: 'entries', title: '', noTotal: true, empty: '', cols: COLUMNS.map((c) => ({ key: c.key, label: c.label, type: typed(c.key), width: c.width })), rows: [] }] },
      {
        name: 'Example', heading: ['Example', 'Only to look at. Nothing on this sheet is entered.'], tables: [{
          key: 'example', title: '', noTotal: true, cols: COLUMNS.map((c) => ({ key: c.key === 'date' ? 'day' : c.key, label: c.label === 'Date' ? 'Date (example)' : c.label, type: typed(c.key), width: c.width })),
          rows: [
            { id: 'A1', day: day(40), category: 'Raw Material Purchase', type: 'Sole', name: '624 Sole', code: 'SL-624', color: 'Black', qty: 48, unit: 'Pair', amount: 13200, party: 'Rubber Store', phone: '01700000000', method: 'Bank Transfer', bill: 'B1' },
            { id: 'A2', day: day(40), category: 'Raw Material Purchase', type: 'SRS Sheet', name: 'SRS Sheet', thickness: '3 mm', qty: 4, unit: 'Sheet', amount: 500, party: 'Rubber Store', phone: '01700000000', method: 'Bank Transfer', bill: 'B1' },
            { id: 'A3', day: day(38), category: 'Snacks Bill', name: 'Snacks for the workers', amount: 170, method: 'Cash' },
            { id: 'A4', day: day(35), category: 'Transport Expenses', name: 'Soles from Dhaka', amount: 430, method: 'Cash' },
            { id: 'A5', day: day(30), category: OLD_SALARY.name, name: '', amount: 20000, party: 'Name of the worker', method: 'Cash' },
          ],
        }],
      },
      { name: 'How to fill', heading: ['How to fill'], tables: [{ key: 'help', title: '', noTotal: true, cols: [text('label', 'Column', 20), text('must', 'Needed?', 10), text('help', 'What to write', 90)], rows: COLUMNS.map((c) => ({ label: c.label, must: c.must ? 'Yes' : '', help: c.help })) }] },
      { name: 'Lists', heading: ['Lists', 'The names the website knows today.'], tables: [{ key: 'lists', title: '', noTotal: true, cols: [text('a', 'Category', 30), text('b', 'Material type', 24), text('c', 'Its group', 30), text('d', 'Unit', 14), text('e', 'Paid by', 16), text('f', 'Location', 14)], rows: Array.from({ length: Math.max(...lists.map((l) => l.length)) }, (_, n) => ({ a: lists[0][n], b: lists[1][n], c: lists[2][n], d: lists[3][n], e: lists[4][n], f: lists[5][n] })) }] },
    ];
    return { name: 'RIZZ-old-expense-format.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', data: workbook(sheets) };
  }
}

const headline = (i: Item): string => (i.kind === 'purchase' ? 'Raw Material Purchase' : i.kind === 'machine' ? 'Machine & Asset' : i.kind === 'transport' ? 'Transport Expenses' : `${i.category!.name}${i.sub ? ` › ${i.sub.name}` : ''}`);
