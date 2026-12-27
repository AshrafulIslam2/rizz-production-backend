import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { type Actor, NOT_PEOPLE, aboutPeople, can, mustHave } from './expense-access';
import { ExpenseCore, changes, dayValue, duplicate, money, monthValue, s, strings } from './expense-core.service';
import {
  CENT, type CleanLine, HEAD_LABEL, KIND_PREFIX, cleanLine, dayLabel, dhakaToday, docTotals, headFor, landedShares,
  linesTitle, monthEnd, monthLabel, monthStart, presetRange, round2, sum, tk, toNumber,
} from './expense-rules';
import { FILE_FIELDS, HISTORY_FIELDS, PaymentsService } from './payments.service';

const EDITABLE = ['expense', 'purchase', 'machine', 'transport'];

const LABELS: Record<string, string> = {
  name: 'Name', date: 'Date', month: 'Month', category_name: 'Category', subcategory_name: 'Subcategory', location_name: 'Location',
  party_name: 'Supplier / payee', bill_no: 'Bill no.', description: 'Description', note: 'Note', subtotal: 'Subtotal',
  discount: 'Discount', extra_charges: 'Additional charges', total: 'Total',
};

type Built = { data: any; lines: CleanLine[] | null; machine?: any };

/** Bills, material purchases, machine purchases and transport receipts. */
@Injectable()
export class EntriesService {
  constructor(private readonly core: ExpenseCore, private readonly payments: PaymentsService) {}

  // ── Building an entry from the form ───────────────────────────────────────

  private async common(tx: any, dto: any, opts: { location?: boolean } = {}) {
    const supplier = await this.core.supplier(tx, dto?.supplier_id);
    return {
      supplier,
      base: {
        date: dayValue(dto?.date, 'Date', { required: true })!,
        ...(await this.core.location(tx, dto?.location_id, opts.location !== false)),
        supplier_id: supplier?.id ?? null,
        party_name: supplier?.name ?? s(dto?.party_name, 150),
        bill_no: s(dto?.bill_no, 80), description: s(dto?.description, 1000), note: s(dto?.note, 1000),
      },
    };
  }

  private async lines(tx: any, raw: unknown): Promise<CleanLine[]> {
    if (!Array.isArray(raw) || !raw.length) throw new BadRequestException('Add at least one item.');
    if (raw.length > 200) throw new BadRequestException('Too many items in one entry.');
    const ids = strings(raw.map((r: any) => r?.material_id).filter(Boolean));
    const materials = ids.length ? await tx.material.findMany({ where: { id: { in: ids } }, include: { category: { include: { parent: true } } } }) : [];
    return raw.map((r: any, i: number) => {
      const m = materials.find((x: any) => x.id === r?.material_id);
      if (r?.material_id && !m) throw new BadRequestException(`Item ${i + 1}: that material was not found.`);
      const line = cleanLine(m ? {
        ...r, name: m.name, code: m.code, image: r?.image ?? m.image,
        group_name: m.category.parent?.name ?? m.category.name, type_key: m.category.key ?? m.category.id, type_name: m.category.name,
        attributes: { ...(m.attributes ?? {}), ...(m.brand ? { brand: m.brand } : {}), ...(r?.attributes ?? {}) },
      } : r ?? {}, m?.category?.count_base ?? 'piece', i);
      if (typeof line === 'string') throw new BadRequestException(line);
      return line;
    });
  }

  private async buildExpense(tx: any, dto: any): Promise<Built> {
    const category = dto?.category_id ? await tx.expenseCategory.findUnique({ where: { id: String(dto.category_id) }, include: { parent: true } }) : null;
    if (!category) throw new BadRequestException('Choose the category.');
    const sub = dto?.subcategory_id ? await tx.expenseCategory.findUnique({ where: { id: String(dto.subcategory_id) } }) : null;
    if (sub && sub.parent_id !== category.id) throw new BadRequestException('That subcategory belongs to another category.');
    const { base } = await this.common(tx, dto);
    const fields: string[] = [...new Set([...(category.fields ?? []), ...(sub?.fields ?? [])])];

    const machine = dto?.machine_id ? await tx.machine.findUnique({ where: { id: String(dto.machine_id) } }) : null;
    if (dto?.machine_id && !machine) throw new BadRequestException('That machine was not found.');
    const month = monthValue(dto?.month, 'Month', fields.includes('month'));
    const from = dayValue(dto?.rent_from, 'Start date', { future: true });
    const to = dayValue(dto?.rent_to, 'End date', { future: true });
    if (from && to && from > to) throw new BadRequestException('The end date is before the start date.');

    let lines: CleanLine[] | null = null;
    let totals: { subtotal: number; discount: number; extra_charges: number; total: number };
    if (Array.isArray(dto?.lines) && dto.lines.length) {
      lines = await this.lines(tx, dto.lines);
      const t = docTotals(lines.map((l) => l.total), dto?.discount, dto?.extra_charges);
      if ('error' in t) throw new BadRequestException(t.error);
      totals = t;
    } else {
      const amount = money(dto?.amount, 'Amount', { required: true, min: 0.01 });
      totals = { subtotal: amount, discount: 0, extra_charges: 0, total: amount };
    }
    const period = month ? ` — ${monthLabel(month, true)}` : from || to ? ` — ${[from, to].filter(Boolean).map((d) => dayLabel(d!)).join(' to ')}` : '';
    const name = s(dto?.name, 200) ?? `${sub?.name ?? category.name}${machine ? ` (${machine.name})` : ''}${period}`;
    return {
      lines,
      data: {
        ...base, ...totals, name, month,
        head: headFor(category, base.location_type),
        category_id: category.id, category_name: category.name, subcategory_id: sub?.id ?? null, subcategory_name: sub?.name ?? null,
        machine_id: machine?.id ?? null,
        party_name: base.party_name ?? (category.key === 'machine_rent' ? machine?.owner_name ?? null : null),
        meta: { ...(from ? { rent_from: from } : {}), ...(to ? { rent_to: to } : {}), ...(machine ? { machine: machine.name, machine_code: machine.code } : {}) },
        link_ids: [],
      },
    };
  }

  private async buildPurchase(tx: any, dto: any): Promise<Built> {
    const { base } = await this.common(tx, dto);
    const lines = await this.lines(tx, dto?.lines);
    const t = docTotals(lines.map((l) => l.total), dto?.discount, dto?.extra_charges);
    if ('error' in t) throw new BadRequestException(t.error);
    return {
      lines,
      data: {
        ...base, ...t, name: s(dto?.name, 200) ?? linesTitle(lines), month: null, head: 'raw_material',
        category_id: null, category_name: HEAD_LABEL.raw_material,
        subcategory_id: null, subcategory_name: [...new Set(lines.map((l) => l.type_name).filter(Boolean))].slice(0, 6).join(', ') || null,
        meta: s(dto?.extra_note, 200) ? { extra_note: s(dto.extra_note, 200) } : {}, link_ids: [],
      },
    };
  }

  private async buildMachine(tx: any, dto: any): Promise<Built> {
    const { base } = await this.common(tx, dto);
    const name = s(dto?.machine_name ?? dto?.name, 150);
    if (!name) throw new BadRequestException('Machine name is required.');
    const quantity = toNumber(dto?.quantity) ?? 1;
    if (!Number.isInteger(quantity) || quantity < 1) throw new BadRequestException('Quantity must be 1 or more.');
    const price = money(dto?.purchase_price, 'Purchase price', { required: true, min: 0.01 });
    const installation = money(dto?.installation_cost, 'Installation cost');
    const transport = money(dto?.transport_cost, 'Transport cost');
    const subtotal = round2(price * quantity);
    const total = round2(subtotal + installation + transport);
    const machine = {
      name, image: s(dto?.image, 600), brand: s(dto?.brand, 100), model: s(dto?.model, 100), serial: s(dto?.serial, 100),
      ownership: 'owned', quantity, location_id: base.location_id, location_name: base.location_name, location_type: base.location_type,
      supplier_id: base.supplier_id, purchase_date: base.date, purchase_price: price, installation_cost: installation, transport_cost: transport,
      total_cost: total, warranty: s(dto?.warranty, 200), warranty_until: dayValue(dto?.warranty_until, 'Warranty date', { future: true }), note: base.note,
    };
    return {
      lines: null, machine,
      data: {
        ...base, name, month: null, head: 'machine_purchase', category_id: null, category_name: HEAD_LABEL.machine_purchase,
        subcategory_id: null, subcategory_name: null, subtotal, discount: 0, extra_charges: round2(installation + transport), total,
        meta: { quantity, purchase_price: price, installation_cost: installation, transport_cost: transport }, link_ids: [],
      },
    };
  }

  private async buildTransport(tx: any, dto: any): Promise<Built> {
    const { base } = await this.common(tx, dto);
    const cost = {
      intercity: money(dto?.intercity, 'Intercity transport cost'), local: money(dto?.local, 'Local transport cost'),
      loading: money(dto?.loading, 'Loading / unloading cost'), additional: money(dto?.additional, 'Additional charge'),
    };
    const total = round2(cost.intercity + cost.local + cost.loading + cost.additional);
    if (total < CENT) throw new BadRequestException('Enter at least one transport cost.');
    const links = strings(dto?.purchase_ids);
    const purchases = links.length ? await tx.expense.findMany({ where: { id: { in: links }, kind: 'purchase' }, select: { id: true, expense_no: true, supplier_id: true, party_name: true } }) : [];
    if (purchases.length !== links.length) throw new BadRequestException('One of the linked purchases was not found.');
    const goodsOf = s(dto?.goods_supplier, 150) ?? ([...new Set(purchases.map((p: any) => p.party_name).filter(Boolean))].join(', ') || null);
    const origin = s(dto?.origin, 100);
    const destination = s(dto?.destination, 100);
    return {
      lines: null,
      data: {
        ...base, bill_no: s(dto?.receipt_no ?? dto?.bill_no, 80), month: null, head: 'transport', category_id: null, category_name: HEAD_LABEL.transport,
        subcategory_id: null, subcategory_name: null,
        name: s(dto?.name, 200) ?? `Transport${origin || destination ? ` ${[origin, destination].filter(Boolean).join(' → ')}` : ''}${purchases.length ? ` (${purchases.map((p: any) => p.expense_no).join(', ')})` : ''}`,
        subtotal: total, discount: 0, extra_charges: 0, total, link_ids: links,
        meta: {
          ...cost, origin, destination, packages: toNumber(dto?.packages) || null, material_description: s(dto?.material_description, 500),
          goods_supplier: goodsOf, landed: dto?.landed !== false,
        },
      },
    };
  }

  private build(tx: any, kind: string, dto: any): Promise<Built> {
    if (kind === 'purchase') return this.buildPurchase(tx, dto);
    if (kind === 'machine') return this.buildMachine(tx, dto);
    if (kind === 'transport') return this.buildTransport(tx, dto);
    if (kind === 'expense') return this.buildExpense(tx, dto);
    throw new BadRequestException('Unknown kind of entry.');
  }

  // ── Saving ────────────────────────────────────────────────────────────────

  async create(actor: Actor, dto: any) {
    const { id } = await this.core.write((tx) => this.createTx(tx, actor, dto));
    return this.one(actor, id);
  }

  /** Saves a new entry inside the caller's transaction. */
  async createTx(tx: any, actor: Actor, dto: any): Promise<{ id: string; expense_no: string }> {
    mustHave(actor, 'add');
    const kind = String(dto?.kind ?? 'expense');
    const key = s(dto?.client_key, 80);
    // The same press of Save arriving twice gives the same entry back.
    if (key) {
      const done = await tx.expense.findUnique({ where: { client_key: key }, select: { id: true, expense_no: true } });
      if (done) return done;
    }
    const { data, lines, machine } = await this.build(tx, kind, dto);
    if (aboutPeople(data)) mustHave(actor, 'payroll');
    if (dto?.confirm_duplicate !== true) await this.checkRepeat(tx, kind, data);
    const rows = await this.payments.rows(tx, dto?.payments);
    const paid = round2(rows.reduce((t, r) => t + r.amount, 0));
    if (paid > data.total + CENT) throw new BadRequestException(`Paid (${tk(paid)}) is more than the total (${tk(data.total)}).`);
    if (kind === 'purchase' && !data.supplier_id && paid < data.total - CENT) {
      throw new BadRequestException(`${tk(data.total - paid)} stays due — choose the supplier it is due to.`);
    }
    const approved = can(actor, 'approve');
    const e = await tx.expense.create({
      data: {
        ...data, kind, client_key: key, due: data.total, expense_no: await this.core.nextNo(tx, KIND_PREFIX[kind]),
        approval: approved ? 'approved' : 'pending', ...(approved ? { approved_by: actor.name, approved_at: new Date() } : {}),
        created_by: actor.name,
        ...(lines ? { lines: { create: lines.map((l, sort) => ({ ...this.lineData(l), sort })) } } : {}),
      },
    });
    if (machine) {
      const m = await tx.machine.create({ data: { ...machine, code: await this.machineCode(tx, dto?.machine_code), purchase_id: e.id, created_by: actor.name } });
      await tx.expense.update({ where: { id: e.id }, data: { machine_id: m.id, meta: { ...data.meta, machine: m.name, machine_code: m.code } } });
      await this.core.log(tx, 'machine', m.id, 'created', `Bought ${dayLabel(data.date)} — ${e.expense_no}, ${tk(data.total)}`, actor.name);
    }
    await this.core.linkFiles(tx, dto?.attachment_ids, 'expense', e.id);
    await this.core.log(tx, 'expense', e.id, 'created', `${tk(data.total)} — ${data.name}${approved ? '' : ' (waiting for approval)'}`, actor.name);
    if (rows.length) {
      const people = data.head === 'salary' || data.head === 'bonus';
      await this.payments.post(tx, actor, {
        rows, date: dayValue(dto?.payment_date ?? data.date, 'Payment date', { required: true })!, purpose: people ? data.head : 'expense', salary_month: data.head === 'salary' ? data.month : null,
        targets: [{ id: e.id, amount: data.total }], supplier: data.supplier_id ? { id: data.supplier_id, name: data.party_name } : null,
        party_name: data.party_name ?? data.name, approval: approved ? 'approved' : 'pending', client_key: key, confirm_duplicate: true,
      });
    }
    if (lines && approved) await this.refreshPrices(tx, lines.map((l) => l.material_id));
    return { id: e.id, expense_no: e.expense_no };
  }

  private lineData(l: CleanLine) {
    return { ...l, size_qty: l.size_qty ?? undefined, attributes: l.attributes ?? undefined };
  }

  private async machineCode(tx: any, typed: unknown): Promise<string> {
    const code = s(typed, 40)?.toUpperCase();
    if (code) {
      if (await tx.machine.findUnique({ where: { code } })) throw new BadRequestException(`Machine code ${code} is already used.`);
      return code;
    }
    for (;;) {
      const next = await this.core.nextNo(tx, 'AST');
      if (!(await tx.machine.findUnique({ where: { code: next } }))) return next;
    }
  }

  /** The latest price of each material, from its newest purchase that still counts. */
  async refreshPrices(tx: any, ids: (string | null)[]) {
    for (const id of new Set(ids.filter(Boolean) as string[])) {
      const last = await tx.expenseLine.findFirst({
        where: { material_id: id, expense: { status: 'active', approval: 'approved', kind: 'purchase' } },
        orderBy: [{ expense: { date: 'desc' } }, { expense: { created_at: 'desc' } }, { sort: 'desc' }], include: { expense: { select: { date: true } } },
      });
      await tx.material.update({ where: { id }, data: { last_price: last?.unit_price ?? null, last_unit: last?.unit ?? null, last_purchase_on: last?.expense.date ?? null } });
    }
  }

  /** The same bill typed twice: warns once, and saves when confirmed. */
  private async checkRepeat(tx: any, kind: string, d: any, except?: string) {
    const live: any = { status: 'active', kind, ...(except ? { id: { not: except } } : {}) };
    const found = async (where: any, say: (e: any) => string) => {
      const e = await tx.expense.findFirst({ where: { ...live, ...where }, orderBy: { created_at: 'desc' } });
      if (e) throw duplicate(say(e), [{ id: e.id, no: e.expense_no, type: 'entry', date: e.date, name: e.name, amount: e.total }]);
    };
    // An old salary or bonus is one per person, the other monthly bills are one per place.
    const person = d.head === 'salary' || d.head === 'bonus';
    const whose = person ? { party_name: { equals: d.party_name ?? '', mode: 'insensitive' } } : {};
    if (kind === 'expense' && d.month) {
      await found({ month: d.month, category_id: d.category_id, subcategory_id: d.subcategory_id, location_id: d.location_id, machine_id: d.machine_id, ...whose },
        (e) => `${d.category_name}${person ? ` of ${d.party_name}` : ''} for ${monthLabel(d.month, true)} (${d.location_name}) is already entered: ${e.expense_no}, ${tk(e.total)}.`);
    }
    if (d.bill_no) {
      const party = d.supplier_id ? { supplier_id: d.supplier_id } : d.party_name ? { party_name: { equals: d.party_name, mode: 'insensitive' } } : null;
      if (party) {
        await found({ ...party, bill_no: { equals: d.bill_no, mode: 'insensitive' } },
          (e) => `Bill ${d.bill_no} from ${d.party_name} is already entered: ${e.expense_no}, ${tk(e.total)}, ${dayLabel(e.date)}.`);
      }
    }
    await found({ date: d.date, total: d.total, name: d.name, location_id: d.location_id, supplier_id: d.supplier_id, ...whose },
      (e) => `The same entry is already there: ${e.expense_no} — ${e.name}, ${tk(e.total)}, ${dayLabel(e.date)}.`);
  }

  async update(actor: Actor, id: string, dto: any) {
    mustHave(actor, 'edit');
    await this.core.write(async (tx) => {
      const e = await tx.expense.findUnique({ where: { id }, include: { lines: { orderBy: { sort: 'asc' } }, settlements: { where: { voided_at: null } } } });
      if (!e) throw new NotFoundException('Entry not found.');
      if (!EDITABLE.includes(e.kind)) throw new BadRequestException('This entry is worked out by the system. Change it from Salary or Eid Bonus.');
      if (e.status === 'void') throw new BadRequestException('A cancelled entry cannot be edited.');
      if (e.approval === 'approved' && !can(actor, 'approve')) throw new ForbiddenException('This entry is already approved. Ask someone who can approve to change it.');
      if (aboutPeople(e)) mustHave(actor, 'payroll');
      if (dto?.updated_at && new Date(dto.updated_at).getTime() !== e.updated_at.getTime()) {
        throw new BadRequestException('Someone changed this entry while you had it open. Reload the page and try again.');
      }
      const { data, lines, machine } = await this.build(tx, e.kind, dto);
      if (aboutPeople(data)) mustHave(actor, 'payroll');
      if (dto?.confirm_duplicate !== true) await this.checkRepeat(tx, e.kind, data, id);
      if (data.total < e.settled - CENT) throw new BadRequestException(`${tk(e.settled)} is already paid on this entry — the total cannot go below that.`);
      if ((data.supplier_id ?? null) !== (e.supplier_id ?? null) && e.settlements.length) {
        throw new BadRequestException(`Money is already paid to ${e.party_name ?? 'the first payee'} on this entry. Cancel those payments first to change the supplier.`);
      }
      if (e.kind === 'purchase' && !data.supplier_id && data.total > e.settled + CENT) throw new BadRequestException('Part of this purchase is due — choose the supplier it is due to.');

      const text = [changes(e, data, LABELS), lines ? this.lineChanges(e.lines, lines) : ''].filter(Boolean).join(' · ');
      const { ...patch } = data;
      if (e.kind === 'machine') patch.meta = { ...patch.meta, machine: machine.name, machine_code: e.meta?.machine_code };
      await tx.expense.update({ where: { id }, data: { ...patch, updated_by: actor.name } });
      if (lines || e.lines.length) {
        await tx.expenseLine.deleteMany({ where: { expense_id: id } });
        for (const [sort, l] of (lines ?? []).entries()) await tx.expenseLine.create({ data: { ...this.lineData(l), sort, expense_id: id } });
        await this.refreshPrices(tx, [...e.lines.map((l: any) => l.material_id), ...(lines ?? []).map((l) => l.material_id)]);
      }
      if (machine && e.machine_id) await tx.machine.update({ where: { id: e.machine_id }, data: machine });
      await this.core.linkFiles(tx, dto?.attachment_ids, 'expense', id);
      await this.core.recalc(tx, id);
      const { settlements, ...snapshot } = e;
      await this.core.log(tx, 'expense', id, 'edited', text || 'Saved without changes', actor.name, snapshot);
    });
    return this.one(actor, id);
  }

  private lineChanges(before: any[], after: CleanLine[]): string {
    const say = (l: any) => `${l.name}${l.color ? ` ${l.color}` : ''}${l.thickness ? ` ${l.thickness}` : ''} ${l.qty} ${l.unit} × ${tk(l.unit_price)}`;
    const a = before.map(say);
    const b = after.map(say);
    if (JSON.stringify(a) === JSON.stringify(b)) return '';
    const gone = a.filter((x) => !b.includes(x));
    const added = b.filter((x) => !a.includes(x));
    return [gone.length ? `Items removed: ${gone.join('; ')}` : '', added.length ? `Items added: ${added.join('; ')}` : ''].filter(Boolean).join(' · ') || 'Item order changed';
  }

  async approve(actor: Actor, ids: string[]) {
    mustHave(actor, 'approve');
    await this.core.write(async (tx) => {
      for (const id of ids) {
        const e = await tx.expense.findUnique({ where: { id }, include: { lines: true, settlements: { where: { voided_at: null } } } });
        if (!e) throw new NotFoundException('Entry not found.');
        if (e.status === 'void') throw new BadRequestException(`${e.expense_no} is cancelled.`);
        if (e.approval === 'approved') continue;
        await tx.expense.update({ where: { id }, data: { approval: 'approved', approved_by: actor.name, approved_at: new Date() } });
        await tx.expensePayment.updateMany({ where: { id: { in: e.settlements.map((x: any) => x.payment_id) }, approval: 'pending' }, data: { approval: 'approved' } });
        await this.core.log(tx, 'expense', id, 'approved', `Approved — entered by ${e.created_by}`, actor.name);
        if (e.kind === 'purchase') await this.refreshPrices(tx, e.lines.map((l: any) => l.material_id));
      }
    });
    return { ok: true };
  }

  /**
   * Cancels an entry. If money was paid on it, the caller says what happens to
   * that money: `keep` (stays with the supplier / employee as an advance) or
   * `void` (it was never paid, or it came back).
   */
  async cancel(actor: Actor, id: string, dto: any) {
    await this.core.write((tx) => this.cancelTx(tx, actor, id, dto));
    return this.one(actor, id);
  }

  async cancelTx(tx: any, actor: Actor, id: string, dto: any): Promise<void> {
    const why = s(dto?.reason, 300);
    if (!why) throw new BadRequestException('Write the reason for cancelling.');
    const e = await tx.expense.findUnique({ where: { id }, include: { lines: true, settlements: { where: { voided_at: null }, include: { payment: { include: { settlements: { where: { voided_at: null } } } } } } } });
    if (!e) throw new NotFoundException('Entry not found.');
    if (e.status === 'void') throw new BadRequestException(`${e.expense_no} is already cancelled.`);
    if (!(e.approval === 'pending' && can(actor, 'edit'))) mustHave(actor, 'approve');
    if (e.kind === 'salary') throw new BadRequestException('A salary month is worked out by the system. Change the joining date, last working day or salary of the employee instead.');
    if (aboutPeople(e)) mustHave(actor, 'payroll');

    if (e.settlements.length) {
      const mode = dto?.payments;
      const keepable = !!(e.supplier_id || e.employee_id);
      if (mode === 'keep' && !keepable) throw new BadRequestException('This entry has no supplier or employee to keep the money with. Cancel the payments too.');
      if (mode !== 'keep' && mode !== 'void') throw new BadRequestException(`${tk(e.settled)} is paid on this entry. Choose what happens to that money.`);
      for (const st of e.settlements) {
        if (mode === 'keep' || st.kind === 'advance') {
          await tx.expenseSettlement.update({ where: { id: st.id }, data: { voided_at: new Date(), void_reason: `Entry cancelled: ${why}` } });
          await this.core.log(tx, 'payment', st.payment_id, 'released', `${tk(st.amount)} released from ${e.expense_no} (cancelled) — kept as advance`, actor.name);
        } else {
          if (st.payment.status === 'void') continue;
          if (st.payment.settlements.some((x: any) => x.expense_id !== id)) {
            throw new BadRequestException(`${st.payment.payment_no} also paid other entries. Keep the money as advance, or cancel that payment on its own first.`);
          }
          await this.payments.cancelTx(tx, actor, st.payment_id, `Entry ${e.expense_no} cancelled: ${why}`);
        }
      }
    }
    // A cancelled bonus or opening due frees its place, so the right one can be entered again.
    const free = ['bonus', 'opening'].includes(e.kind) && e.auto_key ? { auto_key: `${e.auto_key}#${e.id}` } : {};
    await tx.expense.update({ where: { id }, data: { status: 'void', void_reason: why, voided_by: actor.name, voided_at: new Date(), ...free } });
    await this.core.recalc(tx, id);
    if (e.kind === 'machine' && e.machine_id) await tx.machine.update({ where: { id: e.machine_id }, data: { status: 'void' } });
    if (e.kind === 'purchase') await this.refreshPrices(tx, e.lines.map((l: any) => l.material_id));
    await this.core.log(tx, 'expense', id, 'cancelled', `${tk(e.total)} cancelled — ${why}`, actor.name);
  }

  // ── Reading ───────────────────────────────────────────────────────────────

  async one(actor: Actor, id: string) {
    const db = this.core.db;
    const e = await db.expense.findUnique({
      where: { id },
      include: {
        lines: { orderBy: { sort: 'asc' } }, machine: true,
        supplier: { select: { id: true, name: true, company_name: true, phone: true, address: true } },
        employee: { select: { id: true, emp_no: true, name: true, designation: true, department: true } },
        settlements: { orderBy: { created_at: 'asc' }, include: { payment: true } },
      },
    });
    if (!e) throw new NotFoundException('Entry not found.');
    if (aboutPeople(e)) mustHave(actor, 'payroll');
    const payIds = [...new Set(e.settlements.map((x: any) => x.payment_id))];
    const [files, history, purchases, carriers] = await Promise.all([
      db.expenseAttachment.findMany({ where: { removed_at: null, OR: [{ entity: 'expense', entity_id: id }, { entity: 'payment', entity_id: { in: payIds } }] }, select: FILE_FIELDS, orderBy: { created_at: 'asc' } }),
      db.expenseHistory.findMany({ where: { entity: 'expense', entity_id: id }, orderBy: { created_at: 'desc' }, select: HISTORY_FIELDS }),
      e.link_ids.length ? db.expense.findMany({ where: { id: { in: e.link_ids } }, select: BRIEF }) : [],
      e.kind === 'purchase' ? db.expense.findMany({ where: { kind: 'transport', status: 'active', approval: 'approved', link_ids: { has: id } } }) : [],
    ]);
    const landed = await this.landed(e, carriers);
    const payments = e.settlements.map((x: any) => ({
      id: x.id, amount: x.amount, date: x.date, kind: x.kind, voided_at: x.voided_at, void_reason: x.void_reason,
      payment: { ...x.payment, left: undefined },
    }));
    const { settlements, ...rest } = e;
    return { ...rest, payments, attachments: files, history, purchases, landed };
  }

  /** Purchase price plus its share of the transport that carried it. For reading only, never added to the books. */
  private async landed(e: any, carriers: any[]) {
    if (e.kind !== 'purchase') return null;
    const used = carriers.filter((c) => c.meta?.landed !== false);
    if (!used.length) return { transport: 0, total: e.total, from: [] };
    const ids = [...new Set(used.flatMap((c) => c.link_ids as string[]))];
    const all = await this.core.db.expense.findMany({ where: { id: { in: ids }, status: 'active' }, select: { id: true, total: true } });
    const from = used.map((c) => ({ id: c.id, expense_no: c.expense_no, total: c.total, share: landedShares(c.total, all.filter((p: any) => c.link_ids.includes(p.id)))[e.id] ?? 0 }));
    const transport = sum(from, (f) => f.share);
    return { transport, total: round2(e.total + transport), from };
  }

  /** The filters shared by the entry lists and the reports. */
  async where(q: any, opts: { dates?: boolean } = {}): Promise<any> {
    const and: any[] = [];
    if (opts.dates !== false) {
      const r = await this.range(q);
      if (r.from) and.push({ date: { gte: r.from } });
      if (r.to) and.push({ date: { lte: r.to } });
    }
    const w: any = { AND: and };
    if (q.status === 'void') w.status = 'void'; else if (q.status !== 'all') w.status = 'active';
    if (q.approval === 'pending') w.approval = 'pending'; else if (q.approval === 'approved') w.approval = 'approved';
    if (q.kind) w.kind = { in: String(q.kind).split(',') };
    if (q.head) w.head = String(q.head) === 'overtime' ? 'salary' : { in: String(q.head).split(',') };
    if (q.location_type) w.location_type = String(q.location_type);
    if (q.location_id) w.location_id = String(q.location_id);
    if (q.category_id) and.push({ OR: [{ category_id: String(q.category_id) }, { subcategory_id: String(q.category_id) }] });
    if (q.subcategory_id) w.subcategory_id = String(q.subcategory_id);
    if (q.supplier_id) w.supplier_id = String(q.supplier_id);
    if (q.employee_id) w.employee_id = String(q.employee_id);
    if (q.machine_id) w.machine_id = String(q.machine_id);
    if (q.month) w.month = String(q.month);
    if (q.pay_status === 'outstanding') w.due = { gt: 0 }; else if (q.pay_status) w.pay_status = String(q.pay_status);
    const line: any = {};
    const like = (v: unknown) => ({ contains: String(v).trim(), mode: 'insensitive' });
    if (q.material_id) line.material_id = String(q.material_id);
    if (q.material) line.name = like(q.material);
    if (q.material_code) line.code = like(q.material_code);
    if (q.color) line.color = { equals: String(q.color), mode: 'insensitive' };
    if (q.thickness) line.thickness = { equals: String(q.thickness), mode: 'insensitive' };
    if (q.type_key) line.type_key = String(q.type_key);
    if (Object.keys(line).length) w.lines = { some: line };
    if (q.method || q.account_id) {
      w.settlements = { some: { voided_at: null, payment: { ...(q.method ? { method_code: String(q.method) } : {}), ...(q.account_id ? { account_id: String(q.account_id) } : {}) } } };
    }
    const term = s(q.search, 80);
    if (term) {
      const has = { contains: term, mode: 'insensitive' };
      and.push({ OR: [{ expense_no: has }, { name: has }, { party_name: has }, { bill_no: has }, { description: has }, { note: has }, { category_name: has }, { subcategory_name: has }, { lines: { some: { OR: [{ name: has }, { code: has }] } } }] });
    }
    return w;
  }

  async range(q: any) {
    if (q.month_of) { const m = String(q.month_of); return { from: monthStart(m), to: monthEnd(m), label: monthLabel(m, true) }; }
    const { week_starts_on } = await this.core.settings();
    const preset = q.preset ? String(q.preset) : q.from || q.to ? 'custom' : 'all';
    return presetRange(preset, dhakaToday(), week_starts_on, q.from, q.to);
  }

  async list(actor: Actor, q: any) {
    const where = await this.where(q);
    // Salaries are shown only to people who may see them.
    if (!can(actor, 'payroll')) where.AND.push(NOT_PEOPLE.entries);
    if (!q.kind && !q.head && q.with_opening !== 'true') where.AND.push({ kind: { not: 'opening' } });
    const per = Math.min(200, Math.max(10, Number(q.per) || 30));
    const page = Math.max(1, Number(q.page) || 1);
    const db = this.core.db;
    const sortBy = q.sort === 'total' ? [{ total: 'desc' }] : q.sort === 'due' ? [{ due: 'desc' }] : q.sort === 'oldest' ? [{ date: 'asc' }, { created_at: 'asc' }] : [{ date: 'desc' }, { created_at: 'desc' }];
    // Totals leave out cancelled and waiting entries, unless those are exactly what was asked for.
    const counted = q.status === 'void' || q.approval === 'pending' ? where : { ...where, status: 'active', approval: 'approved' };
    const [count, sums, pending, rows] = await Promise.all([
      db.expense.count({ where }),
      db.expense.aggregate({ where: counted, _sum: { total: true, settled: true, due: true } }),
      db.expense.count({ where: { status: 'active', approval: 'pending' } }),
      db.expense.findMany({
        where, orderBy: sortBy, skip: (page - 1) * per, take: per,
        include: { lines: { select: { name: true, code: true, image: true, color: true, thickness: true, qty: true, unit: true }, orderBy: { sort: 'asc' }, take: 6 }, _count: { select: { lines: true } } },
      }),
    ]);
    const ids = rows.map((r: any) => r.id);
    const pays = ids.length ? await db.expenseSettlement.findMany({ where: { expense_id: { in: ids }, voided_at: null }, select: { expense_id: true, payment_id: true } }) : [];
    const files = ids.length ? await db.expenseAttachment.findMany({
      where: { removed_at: null, OR: [{ entity: 'expense', entity_id: { in: ids } }, { entity: 'payment', entity_id: { in: pays.map((p: any) => p.payment_id) } }] },
      select: { id: true, entity: true, entity_id: true, filename: true, mime: true },
    }) : [];
    return {
      rows: rows.map((r: any) => {
        const mine = pays.filter((p: any) => p.expense_id === r.id).map((p: any) => p.payment_id);
        return { ...r, line_count: r._count.lines, _count: undefined, attachments: files.filter((f: any) => (f.entity === 'expense' ? f.entity_id === r.id : mine.includes(f.entity_id))) };
      }),
      total: count, page, pages: Math.max(1, Math.ceil(count / per)), pending,
      sums: { total: round2(sums._sum.total ?? 0), settled: round2(sums._sum.settled ?? 0), due: round2(sums._sum.due ?? 0) },
    };
  }

  /** Purchases to link to a transport receipt. */
  async purchaseOptions(q: any) {
    const term = s(q?.search, 60);
    const has = { contains: term ?? '', mode: 'insensitive' };
    return this.core.db.expense.findMany({
      where: {
        kind: 'purchase', status: 'active',
        ...(term ? { OR: [{ expense_no: has }, { name: has }, { party_name: has }, { bill_no: has }] } : {}),
      },
      orderBy: [{ date: 'desc' }, { created_at: 'desc' }], take: 30, select: BRIEF,
    });
  }
}

export const BRIEF = { id: true, expense_no: true, name: true, date: true, party_name: true, total: true, due: true, status: true, kind: true };
