import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { Actor } from './expense-access';
import { ExpenseCore, changes, dayValue, duplicate, money, s, strings } from './expense-core.service';
import { CENT, HEAD_LABEL, addDays, dhakaToday, monthOf, monthStart, round2, sum, tk, toNumber } from './expense-rules';
import { FILE_FIELDS, HISTORY_FIELDS, PaymentsService, leftOver } from './payments.service';

/** Suppliers (with their running account) and machines. */
@Injectable()
export class PartiesService {
  constructor(private readonly core: ExpenseCore, private readonly payments: PaymentsService) {}

  // ── Suppliers ─────────────────────────────────────────────────────────────

  async suppliers(q: any) {
    const db = this.core.db;
    const open = { supplier_id: { not: null }, status: 'active', approval: 'approved' };
    const [rows, bought, opening, pays, last] = await Promise.all([
      db.supplier.findMany({ orderBy: { name: 'asc' }, include: { _count: { select: { purchase_orders: true } } } }),
      db.expense.groupBy({ by: ['supplier_id'], where: { ...open, kind: { not: 'opening' } }, _sum: { total: true, due: true }, _count: true }),
      db.expense.groupBy({ by: ['supplier_id'], where: { ...open, kind: 'opening' }, _sum: { total: true, due: true } }),
      db.expensePayment.findMany({ where: { supplier_id: { not: null }, status: 'active', approval: 'approved' }, select: { supplier_id: true, amount: true, status: true, settlements: { where: { voided_at: null }, select: { amount: true } } } }),
      db.expense.groupBy({ by: ['supplier_id'], where: { ...open, kind: 'purchase' }, _max: { date: true } }),
    ]);
    const term = String(q?.search ?? '').trim().toLowerCase();
    const list = rows.map((r: any) => {
      const b = bought.find((x: any) => x.supplier_id === r.id);
      const o = opening.find((x: any) => x.supplier_id === r.id);
      const mine = pays.filter((p: any) => p.supplier_id === r.id);
      return {
        ...r, purchase_orders: r._count.purchase_orders, _count: undefined, entries: b?._count ?? 0,
        purchased: round2(b?._sum.total ?? 0), opening_due: round2(o?._sum.total ?? 0), paid: sum(mine, (p: any) => p.amount),
        due: round2((b?._sum.due ?? 0) + (o?._sum.due ?? 0)), advance: sum(mine, (p: any) => leftOver(p)),
        last_purchase: last.find((x: any) => x.supplier_id === r.id)?._max.date ?? null,
      };
    }).filter((r: any) => (q?.active === 'true' ? r.active : q?.active === 'false' ? !r.active : true)
      && (q?.due !== 'true' || r.due > 0)
      && (!q?.category || r.material_categories.includes(q.category))
      && (!term || [r.name, r.company_name, r.phone, r.address].some((x) => String(x ?? '').toLowerCase().includes(term))));
    if (q?.sort === 'due') list.sort((a: any, b: any) => b.due - a.due);
    return {
      rows: list,
      totals: { purchased: sum(list, (r: any) => r.purchased), paid: sum(list, (r: any) => r.paid), due: sum(list, (r: any) => r.due), advance: sum(list, (r: any) => r.advance), opening_due: sum(list, (r: any) => r.opening_due) },
    };
  }

  /** The full account of one supplier: every purchase, every payment, and the balance after each. */
  async supplier(id: string) {
    const db = this.core.db;
    const sup = await db.supplier.findUnique({ where: { id }, include: { _count: { select: { purchase_orders: true } } } });
    if (!sup) throw new NotFoundException('Supplier not found.');
    const [entries, pays, history] = await Promise.all([
      db.expense.findMany({ where: { supplier_id: id }, orderBy: [{ date: 'desc' }, { created_at: 'desc' }], include: { _count: { select: { lines: true } } } }),
      db.expensePayment.findMany({ where: { supplier_id: id }, orderBy: [{ date: 'desc' }, { created_at: 'desc' }], include: { settlements: { orderBy: { created_at: 'asc' }, include: { expense: { select: { id: true, expense_no: true, name: true, kind: true } } } } } }),
      db.expenseHistory.findMany({ where: { entity: 'supplier', entity_id: id }, orderBy: { created_at: 'desc' }, select: HISTORY_FIELDS }),
    ]);
    const live = entries.filter((e: any) => e.status === 'active' && e.approval === 'approved');
    const paid = pays.filter((p: any) => p.status === 'active' && p.approval === 'approved');
    const opening = live.find((e: any) => e.kind === 'opening');
    return {
      ...sup, purchase_orders: sup._count.purchase_orders, _count: undefined,
      opening_due: round2(opening?.total ?? 0), opening_id: opening?.id ?? null,
      totals: {
        purchased: sum(live.filter((e: any) => e.kind !== 'opening'), (e: any) => e.total), opening_due: round2(opening?.total ?? 0), paid: sum(paid, (p: any) => p.amount),
        due: sum(live, (e: any) => e.due), advance: sum(paid, (p: any) => leftOver(p)), charges: sum(paid, (p: any) => p.charge),
      },
      entries: entries.map((e: any) => ({ ...e, line_count: e._count.lines, _count: undefined })),
      payments: pays.map((p: any) => ({ ...p, title: this.payments.describe(p), left: leftOver(p) })),
      statement: this.statement(live, paid), history,
    };
  }

  /** Purchases add to the balance, payments lower it. Below zero means we are ahead (advance). */
  statement(entries: any[], pays: any[]) {
    const rows = [
      ...entries.map((e) => ({ date: e.date, at: e.created_at, type: e.kind === 'opening' ? 'opening' : 'purchase', id: e.id, no: e.expense_no, text: e.name, bill_no: e.bill_no, debit: e.total, credit: 0 })),
      ...pays.map((p) => ({ date: p.date, at: p.created_at, type: 'payment', id: p.id, no: p.payment_no, text: `${p.method_name}${p.account_name ? ` · ${p.account_name}` : ''}`, bill_no: p.reference, debit: 0, credit: p.amount })),
    ].sort((a, b) => (a.date !== b.date ? (a.date < b.date ? -1 : 1) : rank(a.type) - rank(b.type) || (a.at < b.at ? -1 : 1)));
    let balance = 0;
    return rows.map(({ at, ...r }) => { balance = round2(balance + r.debit - r.credit); return { ...r, balance }; });
  }

  private clean(dto: any) {
    const name = s(dto?.name, 150);
    if (!name) throw new BadRequestException('Supplier name is required.');
    return {
      name, company_name: s(dto?.company_name, 150), phone: s(dto?.phone, 40), email: s(dto?.email, 150), address: s(dto?.address, 500),
      material_categories: strings(dto?.material_categories, 80), note: s(dto?.note, 1000), active: dto?.active !== false,
    };
  }

  /** What was owed before this system. It is a due, not a new purchase, so it is in no expense total. */
  private async openingDue(tx: any, actor: Actor, sup: any, dto: any) {
    if (dto?.opening_due === undefined) return;
    const amount = money(dto.opening_due, 'Opening due');
    const key = `OPN:SUP:${sup.id}`;
    const doc = await tx.expense.findUnique({ where: { auto_key: key } });
    if (doc) {
      if (Math.abs(doc.total - amount) < CENT) return;
      if (amount < doc.settled - CENT) throw new BadRequestException(`${tk(doc.settled)} of the opening due is already paid.`);
      await tx.expense.update({ where: { id: doc.id }, data: { total: amount, subtotal: amount, updated_by: actor.name } });
      await this.core.recalc(tx, doc.id);
      await this.core.log(tx, 'expense', doc.id, 'edited', `Opening due: ${tk(doc.total)} → ${tk(amount)}`, actor.name);
      await this.core.log(tx, 'supplier', sup.id, 'edited', `Opening due: ${tk(doc.total)} → ${tk(amount)}`, actor.name);
    } else if (amount > 0) {
      const made = await tx.expense.create({
        data: {
          expense_no: await this.core.nextNo(tx, 'OPN'), kind: 'opening', head: 'opening', auto_key: key, name: `Opening due — ${sup.name}`,
          date: addDays(monthStart(monthOf(dhakaToday())), -1), category_name: HEAD_LABEL.opening, supplier_id: sup.id, party_name: sup.name,
          subtotal: amount, total: amount, due: amount, created_by: actor.name, approved_by: actor.name, approved_at: new Date(),
        },
      });
      await this.core.log(tx, 'expense', made.id, 'created', `Opening due ${tk(amount)}`, actor.name);
    }
  }

  async createSupplier(actor: Actor, dto: any) {
    const sup = await this.core.write((tx) => this.createSupplierTx(tx, actor, dto));
    return this.supplier(sup.id);
  }

  async createSupplierTx(tx: any, actor: Actor, dto: any): Promise<{ id: string; name: string; phone: string | null }> {
    const data = this.clean(dto);
    if (dto?.confirm_duplicate !== true) {
      const digits = (data.phone ?? '').replace(/\D/g, '').slice(-10);
      const twin = (await tx.supplier.findMany({ select: { id: true, name: true, phone: true } }))
        .find((x: any) => x.name.trim().toLowerCase() === data.name.toLowerCase() || (digits.length === 10 && String(x.phone ?? '').replace(/\D/g, '').endsWith(digits)));
      if (twin) throw duplicate(`${twin.name}${twin.phone ? ` (${twin.phone})` : ''} is already on the list.`, [{ id: twin.id, type: 'supplier', name: twin.name }]);
    }
    const sup = await tx.supplier.create({ data });
    await this.core.log(tx, 'supplier', sup.id, 'created', sup.name, actor.name);
    await this.openingDue(tx, actor, sup, dto);
    return { id: sup.id, name: sup.name, phone: sup.phone };
  }

  async updateSupplier(actor: Actor, id: string, dto: any) {
    await this.core.write(async (tx) => {
      const sup = await tx.supplier.findUnique({ where: { id } });
      if (!sup) throw new NotFoundException('Supplier not found.');
      const data = this.clean({ ...sup, ...dto });
      await tx.supplier.update({ where: { id }, data });
      const text = changes(sup, data, { name: 'Name', company_name: 'Company', phone: 'Phone', email: 'Email', address: 'Address', material_categories: 'Materials', note: 'Note', active: 'Active' });
      if (text) await this.core.log(tx, 'supplier', id, 'edited', text, actor.name);
      await this.openingDue(tx, actor, { ...sup, ...data }, dto);
    });
    return this.supplier(id);
  }

  // ── Machines and assets ───────────────────────────────────────────────────

  async machines(q: any) {
    const db = this.core.db;
    const [rows, spent] = await Promise.all([
      db.machine.findMany({
        where: { ...(q?.ownership ? { ownership: String(q.ownership) } : {}), ...(q?.status === 'all' ? {} : q?.status ? { status: String(q.status) } : { status: { not: 'void' } }), ...(q?.location_type ? { location_type: String(q.location_type) } : {}) },
        orderBy: [{ created_at: 'desc' }],
      }),
      db.expense.findMany({ where: { machine_id: { not: null }, status: 'active', approval: 'approved' }, select: { machine_id: true, head: true, kind: true, total: true, settled: true, due: true, date: true, category_name: true } }),
    ]);
    const term = String(q?.search ?? '').trim().toLowerCase();
    const list = rows.filter((m: any) => !term || [m.name, m.code, m.brand, m.model, m.serial, m.owner_name].some((x) => String(x ?? '').toLowerCase().includes(term))).map((m: any) => {
      const mine = spent.filter((x: any) => x.machine_id === m.id);
      const purchase = mine.find((x: any) => x.kind === 'machine');
      const rent = mine.filter((x: any) => x.head === 'machine_rent');
      const repair = mine.filter((x: any) => x.kind === 'expense' && x.head !== 'machine_rent');
      return {
        ...m, paid: purchase?.settled ?? 0, due: purchase?.due ?? 0, rent_total: sum(rent, (x: any) => x.total), rent_due: sum(rent, (x: any) => x.due),
        repair_total: sum(repair, (x: any) => x.total), repairs: repair.length, last_repair: repair.map((x: any) => x.date).sort().pop() ?? null,
      };
    });
    const owned = list.filter((m: any) => m.ownership === 'owned');
    return {
      rows: list,
      totals: { count: owned.reduce((t: number, m: any) => t + m.quantity, 0), invested: sum(owned, (m: any) => m.total_cost), due: sum(owned, (m: any) => m.due), rent: sum(list, (m: any) => m.rent_total), repair: sum(list, (m: any) => m.repair_total), rented: list.length - owned.length },
    };
  }

  async machine(id: string) {
    const db = this.core.db;
    const m = await db.machine.findUnique({ where: { id }, include: { expenses: { orderBy: [{ date: 'desc' }, { created_at: 'desc' }] } } });
    if (!m) throw new NotFoundException('Machine not found.');
    const [supplier, history, files] = await Promise.all([
      m.supplier_id ? db.supplier.findUnique({ where: { id: m.supplier_id }, select: { id: true, name: true, phone: true } }) : null,
      db.expenseHistory.findMany({ where: { entity: 'machine', entity_id: id }, orderBy: { created_at: 'desc' }, select: HISTORY_FIELDS }),
      db.expenseAttachment.findMany({ where: { removed_at: null, OR: [{ entity: 'machine', entity_id: id }, { entity: 'expense', entity_id: { in: m.expenses.map((e: any) => e.id) } }] }, select: FILE_FIELDS }),
    ]);
    const live = m.expenses.filter((e: any) => e.status === 'active');
    const { expenses, ...rest } = m;
    return {
      ...rest, supplier, history, attachments: files,
      purchase: expenses.find((e: any) => e.kind === 'machine') ?? null,
      rents: expenses.filter((e: any) => e.head === 'machine_rent'), repairs: expenses.filter((e: any) => e.kind === 'expense' && e.head !== 'machine_rent'),
      totals: { rent: sum(live.filter((e: any) => e.head === 'machine_rent'), (e: any) => e.total), repair: sum(live.filter((e: any) => e.kind === 'expense' && e.head !== 'machine_rent'), (e: any) => e.total) },
    };
  }

  /** Details that are not money. What it cost is edited on the purchase entry. */
  private async machineData(tx: any, dto: any) {
    const name = s(dto?.name, 150);
    if (!name) throw new BadRequestException('Machine name is required.');
    const rent = toNumber(dto?.rent_amount);
    return {
      name, image: s(dto?.image, 600), brand: s(dto?.brand, 100), model: s(dto?.model, 100), serial: s(dto?.serial, 100), note: s(dto?.note, 1000),
      ...(await this.core.location(tx, dto?.location_id)), owner_name: s(dto?.owner_name, 150),
      warranty: s(dto?.warranty, 200), warranty_until: dayValue(dto?.warranty_until, 'Warranty date', { future: true }),
      rent_start: dayValue(dto?.rent_start, 'Start date', { future: true }), rent_end: dayValue(dto?.rent_end, 'End date', { future: true }),
      rent_amount: rent === null ? null : money(rent, 'Rent'),
    };
  }

  /** A rented machine, or an owned one bought before this system (no purchase entry, so no expense). */
  async addMachine(actor: Actor, dto: any) {
    const id = await this.core.write(async (tx) => {
      const data = await this.machineData(tx, dto);
      const owned = dto?.ownership === 'owned';
      if (!owned && !data.owner_name) throw new BadRequestException('Whose machine is it? Enter the owner / supplier.');
      let code = s(dto?.code, 40)?.toUpperCase() ?? null;
      if (code && (await tx.machine.findUnique({ where: { code } }))) throw new BadRequestException(`Machine code ${code} is already used.`);
      while (!code) { const next = await this.core.nextNo(tx, 'AST'); if (!(await tx.machine.findUnique({ where: { code: next } }))) code = next; }
      const m = await tx.machine.create({ data: { ...data, code, ownership: owned ? 'owned' : 'rented', quantity: Math.max(1, Math.round(toNumber(dto?.quantity) ?? 1)), created_by: actor.name } });
      await this.core.linkFiles(tx, dto?.attachment_ids, 'machine', m.id);
      await this.core.log(tx, 'machine', m.id, 'created', owned ? 'Added to the asset list (bought before this system)' : `Rented from ${data.owner_name}`, actor.name);
      return m.id as string;
    });
    return this.machine(id);
  }

  async updateMachine(actor: Actor, id: string, dto: any) {
    await this.core.write(async (tx) => {
      const m = await tx.machine.findUnique({ where: { id } });
      if (!m) throw new NotFoundException('Machine not found.');
      const data: any = await this.machineData(tx, { ...m, ...dto });
      if (dto?.status !== undefined) {
        if (!['active', 'inactive', 'sold', 'returned'].includes(dto.status)) throw new BadRequestException('Unknown machine status.');
        if (m.status === 'void') throw new BadRequestException('The purchase of this machine is cancelled.');
        data.status = dto.status;
      }
      await tx.machine.update({ where: { id }, data });
      await this.core.linkFiles(tx, dto?.attachment_ids, 'machine', id);
      const text = changes(m, data, { name: 'Name', brand: 'Brand', model: 'Model', serial: 'Serial', location_name: 'Location', owner_name: 'Owner', warranty: 'Warranty', warranty_until: 'Warranty until', rent_start: 'Rent from', rent_end: 'Rent to', rent_amount: 'Rent price', status: 'Status', note: 'Note' });
      if (text) await this.core.log(tx, 'machine', id, 'edited', text, actor.name);
    });
    return this.machine(id);
  }
}

const rank = (type: string) => (type === 'opening' ? 0 : type === 'purchase' ? 1 : 2);
