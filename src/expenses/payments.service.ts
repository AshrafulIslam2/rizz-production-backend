import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { type Actor, NOT_PEOPLE, aboutPeople, can, mustHave } from './expense-access';
import { ExpenseCore, changes, dayValue, duplicate, money, s, strings } from './expense-core.service';
import { CENT, chargeName, dayLabel, dhakaToday, monthLabel, round2, splitPayments, tk, toNumber } from './expense-rules';

export type CleanPayRow = {
  method_code: string; method_name: string; account_id: string | null; account_name: string | null;
  amount: number; charge: number; charge_name: string | null; charge_note: string | null;
  reference: string | null; note: string | null; attachment_ids: string[];
};

export type PostInput = {
  rows: CleanPayRow[];
  date: string;
  purpose: 'expense' | 'supplier' | 'supplier_advance' | 'salary' | 'bonus' | 'advance';
  targets?: { id: string; amount: number }[];
  /** Money beyond the targets stays with the supplier / employee as an advance. */
  allowAdvance?: boolean;
  supplier?: { id: string; name: string } | null;
  employee?: { id: string; name: string } | null;
  party_name?: string | null;
  approval?: string;
  batch_id?: string | null;
  client_key?: string | null;
  salary_month?: string | null;
  week_no?: number | null;
  reason?: string | null;
  monthly_adjust?: number | null;
  opening?: boolean;
  note?: string | null;
  confirm_duplicate?: boolean;
};

/** What is still not used of each payment: the advance a supplier or employee holds. */
export function leftOver(p: { amount: number; status?: string; settlements?: { amount: number; voided_at?: any }[] }): number {
  if (p.status === 'void') return 0;
  return round2(Math.max(0, p.amount - (p.settlements ?? []).filter((x) => !x.voided_at).reduce((t, x) => t + x.amount, 0)));
}

/**
 * Money going out. A payment is one transfer: its own number, method, account,
 * reference and charge. Settlements say which entries it covers. The charge is
 * never part of what the supplier or employee received.
 */
@Injectable()
export class PaymentsService {
  constructor(private readonly core: ExpenseCore) {}

  // ── Reading what was typed ────────────────────────────────────────────────

  /** Rows of the payment form. Empty rows are skipped; the default charge fills in when none was sent. */
  async rows(tx: any, raw: unknown): Promise<CleanPayRow[]> {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) throw new BadRequestException('Payments are not valid.');
    const out: CleanPayRow[] = [];
    for (const [i, r] of raw.entries()) {
      const amount = money(r?.amount, `Payment ${i + 1} amount`);
      if (amount < CENT) {
        if (toNumber(r?.charge)) throw new BadRequestException(`Payment ${i + 1}: enter the amount paid, not only the charge.`);
        continue;
      }
      const method = await tx.expensePaymentMethod.findUnique({ where: { code: String(r?.method_code ?? '') } });
      if (!method) throw new BadRequestException(`Payment ${i + 1}: choose a payment method.`);
      const account = r?.account_id ? await tx.expenseAccount.findUnique({ where: { id: String(r.account_id) } }) : null;
      if (r?.account_id && !account) throw new BadRequestException(`Payment ${i + 1}: that account was not found.`);
      const typed = toNumber(r?.charge);
      const charge = typed === null ? round2(method.default_charge) : money(r.charge, `Payment ${i + 1} charge`);
      out.push({
        method_code: method.code, method_name: method.name,
        account_id: account?.id ?? null, account_name: account?.name ?? null,
        amount, charge,
        charge_name: charge > 0 ? chargeName(method.code, method.name) : null,
        charge_note: charge > 0 ? s(r?.charge_note, 200) : null,
        reference: s(r?.reference, 120), note: s(r?.note, 500), attachment_ids: strings(r?.attachment_ids),
      });
    }
    return out;
  }

  // ── Paying ────────────────────────────────────────────────────────────────

  /** Records the payments inside the caller's transaction and settles the entries. */
  async post(tx: any, actor: Actor, input: PostInput): Promise<any[]> {
    if (!input.rows.length) return [];
    if (!input.opening) mustHave(actor, 'pay');
    const targets = (input.targets ?? []).filter((t) => t.amount > 0);
    const split = splitPayments(input.rows.map((r) => r.amount), targets);
    const extra = round2(split.reduce((t, p) => t + p.left, 0));
    if (extra > CENT && !input.allowAdvance) {
      const due = round2(targets.reduce((t, x) => t + x.amount, 0));
      throw new BadRequestException(`Only ${tk(due)} is due — the payment is ${tk(extra)} more than that.`);
    }
    if (!input.confirm_duplicate && !input.opening) await this.checkRepeat(tx, input);

    const batch = input.batch_id ?? (input.rows.length > 1 ? randomUUID() : null);
    const party = input.supplier?.name ?? input.employee?.name ?? input.party_name ?? null;
    const made: any[] = [];
    for (const [i, row] of input.rows.entries()) {
      const p = await tx.expensePayment.create({
        data: {
          payment_no: await this.core.nextNo(tx, 'PAY'),
          client_key: input.client_key ? `${input.client_key}:${i}` : null,
          batch_id: batch, purpose: input.purpose,
          supplier_id: input.supplier?.id ?? null, employee_id: input.employee?.id ?? null, party_name: party,
          date: input.date,
          method_code: row.method_code, method_name: row.method_name, account_id: row.account_id, account_name: row.account_name,
          amount: row.amount, charge: input.opening ? 0 : row.charge, charge_name: row.charge_name, charge_note: row.charge_note,
          reference: row.reference, note: row.note ?? input.note ?? null,
          salary_month: input.salary_month ?? null, week_no: input.week_no ?? null,
          reason: input.reason ?? null, monthly_adjust: input.monthly_adjust ?? null,
          opening: input.opening ?? false, approval: input.approval ?? 'approved', created_by: actor.name,
        },
      });
      for (const part of split[i].parts) {
        await tx.expenseSettlement.create({
          data: { payment_id: p.id, expense_id: part.id, amount: part.amount, date: input.date, kind: 'payment', created_by: actor.name },
        });
        await this.core.log(tx, 'expense', part.id, 'payment',
          `Paid ${tk(part.amount)} by ${row.method_name}${row.account_name ? ` (${row.account_name})` : ''}${row.charge ? ` + ${tk(row.charge)} charge` : ''} — ${p.payment_no}, ${dayLabel(input.date)}`, actor.name);
      }
      await this.core.linkFiles(tx, row.attachment_ids, 'payment', p.id);
      const text = input.opening ? 'Opening balance'
        : `${tk(row.amount)} by ${row.method_name}${row.charge ? ` + ${tk(row.charge)} charge` : ''}${party ? ` to ${party}` : ''}`;
      await this.core.log(tx, 'payment', p.id, 'created', text, actor.name);
      made.push(p);
    }
    for (const t of targets) await this.core.recalc(tx, t.id);
    return made;
  }

  /** Has this payment been typed already? */
  private async checkRepeat(tx: any, input: PostInput) {
    for (const row of input.rows) {
      if (row.reference && row.reference.length >= 4) {
        const same = await tx.expensePayment.findFirst({ where: { status: 'active', method_code: row.method_code, reference: { equals: row.reference, mode: 'insensitive' } } });
        if (same) {
          throw duplicate(`Transaction / reference ${row.reference} is already on ${same.payment_no} (${tk(same.amount)}, ${dayLabel(same.date)}${same.party_name ? `, ${same.party_name}` : ''}).`, [this.brief(same)]);
        }
      }
      const where: any = { status: 'active', opening: false, date: input.date, amount: row.amount, method_code: row.method_code };
      if (input.supplier) where.supplier_id = input.supplier.id;
      else if (input.employee) where.employee_id = input.employee.id;
      else if (input.targets?.length) where.settlements = { some: { voided_at: null, expense_id: { in: input.targets.map((t) => t.id) } } };
      else continue;
      const twin = await tx.expensePayment.findFirst({ where });
      if (twin) {
        throw duplicate(`${tk(row.amount)} by ${row.method_name} on ${dayLabel(input.date)}${twin.party_name ? ` to ${twin.party_name}` : ''} is already recorded as ${twin.payment_no}.`, [this.brief(twin)]);
      }
    }
  }

  private brief(p: any) {
    return { id: p.id, no: p.payment_no, type: 'payment', date: p.date, name: p.party_name ?? p.purpose, amount: p.amount };
  }

  /** Pays one entry (bill, purchase, machine, transport, salary month, bonus, opening due). */
  async payEntry(actor: Actor, expenseId: string, dto: any) {
    mustHave(actor, 'pay');
    await this.core.write(async (tx) => {
      if (await this.repeated(tx, dto?.client_key)) return;
      const e = await this.core.entry(tx, expenseId);
      if (e.status === 'void') throw new BadRequestException('This entry is cancelled.');
      if (e.approval !== 'approved') throw new BadRequestException('Approve this entry first, then record the payment.');
      if (aboutPeople(e)) mustHave(actor, 'payroll');
      const rows = await this.rows(tx, dto?.payments);
      if (!rows.length) throw new BadRequestException('Enter the amount paid.');
      await this.post(tx, actor, {
        rows, date: dayValue(dto?.date ?? dhakaToday(), 'Payment date', { required: true })!,
        purpose: e.head === 'salary' || e.head === 'bonus' ? e.head : 'expense',
        targets: [{ id: e.id, amount: e.due }],
        supplier: e.supplier_id ? { id: e.supplier_id, name: e.party_name } : null,
        employee: e.employee_id ? { id: e.employee_id, name: e.party_name } : null,
        party_name: e.party_name ?? e.name,
        salary_month: e.head === 'salary' ? e.month : null,
        week_no: weekNo(dto?.week_no), note: s(dto?.note, 500),
        client_key: s(dto?.client_key, 80), confirm_duplicate: dto?.confirm_duplicate === true,
      });
    });
  }

  async repeated(tx: any, key: unknown): Promise<boolean> {
    const k = s(key, 80);
    return k ? !!(await tx.expensePayment.findFirst({ where: { client_key: { startsWith: `${k}:` } }, select: { id: true } })) : false;
  }

  /**
   * Pays a supplier: oldest due first, or the purchases picked by hand. What is
   * left over is kept as an advance. `advance_only` keeps all of it as advance.
   */
  async paySupplier(actor: Actor, supplierId: string, dto: any) {
    mustHave(actor, 'pay');
    await this.core.write(async (tx) => {
      if (await this.repeated(tx, dto?.client_key)) return;
      const sup = await this.core.supplier(tx, supplierId);
      if (!sup) throw new NotFoundException('Supplier not found.');
      const rows = await this.rows(tx, dto?.payments);
      if (!rows.length) throw new BadRequestException('Enter the amount paid.');
      const total = round2(rows.reduce((t, r) => t + r.amount, 0));
      const dues = dto?.advance_only ? [] : await this.openEntries(tx, { supplier_id: sup.id });
      let targets: { id: string; amount: number }[];
      if (Array.isArray(dto?.allocations) && dto.allocations.length) {
        targets = this.pickTargets(dto.allocations, dues, total);
      } else {
        targets = dues.map((d: any) => ({ id: d.id, amount: d.due }));
      }
      const owed = round2(targets.reduce((t, x) => t + x.amount, 0));
      if (!dto?.advance_only && total > owed + CENT && dto?.extra_as_advance !== true) {
        throw new BadRequestException(owed > 0
          ? `Only ${tk(owed)} is due to ${sup.name}. Tick "keep the extra ${tk(total - owed)} as advance" if you paid more on purpose.`
          : `Nothing is due to ${sup.name}. Record this as an advance.`);
      }
      await this.post(tx, actor, {
        rows, date: dayValue(dto?.date ?? dhakaToday(), 'Payment date', { required: true })!,
        purpose: dto?.advance_only ? 'supplier_advance' : 'supplier', targets, allowAdvance: true,
        supplier: { id: sup.id, name: sup.name }, note: s(dto?.note, 500),
        client_key: s(dto?.client_key, 80), confirm_duplicate: dto?.confirm_duplicate === true,
      });
    });
  }

  private pickTargets(raw: any[], dues: any[], total: number) {
    const targets: { id: string; amount: number }[] = [];
    for (const a of raw) {
      const amount = money(a?.amount, 'Amount');
      if (amount < CENT) continue;
      const d = dues.find((x) => x.id === a?.expense_id);
      if (!d) throw new BadRequestException('One of the chosen entries is no longer due. Reload the page.');
      if (amount > d.due + CENT) throw new BadRequestException(`Only ${tk(d.due)} is due on ${d.expense_no}.`);
      targets.push({ id: d.id, amount });
    }
    const sum = round2(targets.reduce((t, x) => t + x.amount, 0));
    if (sum > total + CENT) throw new BadRequestException(`The purchases you picked add up to ${tk(sum)}, but the payment is ${tk(total)}.`);
    return targets;
  }

  /** Unpaid, approved entries of a supplier or employee, oldest first. */
  openEntries(tx: any, party: { supplier_id?: string; employee_id?: string }) {
    return tx.expense.findMany({
      where: { ...party, status: 'active', approval: 'approved', due: { gt: 0 } },
      orderBy: [{ date: 'asc' }, { created_at: 'asc' }],
    });
  }

  // ── Advances ──────────────────────────────────────────────────────────────

  /** Payments of a supplier or employee that still have money left on them. */
  async advances(tx: any, party: { supplier_id?: string; employee_id?: string }) {
    const rows = await tx.expensePayment.findMany({
      where: { ...party, status: 'active', approval: 'approved' },
      orderBy: [{ date: 'asc' }, { created_at: 'asc' }],
      include: { settlements: { where: { voided_at: null } } },
    });
    return rows.map((p: any) => ({ ...p, left: leftOver(p) })).filter((p: any) => p.left > CENT);
  }

  /** Uses an advance given earlier to settle an entry. No cash moves. */
  async useAdvance(tx: any, actor: Actor, input: { party: { supplier_id?: string; employee_id?: string }; expense: any; amount: number; date: string; payment_id?: string | null }) {
    const { expense } = input;
    if (expense.status !== 'active' || expense.approval !== 'approved') throw new BadRequestException(`${expense.expense_no} is not open.`);
    if (input.amount < CENT) throw new BadRequestException('Enter the amount to adjust.');
    if (input.amount > expense.due + CENT) throw new BadRequestException(`Only ${tk(expense.due)} is due on ${expense.expense_no}.`);
    let pool = await this.advances(tx, input.party);
    if (input.payment_id) pool = pool.filter((p: any) => p.id === input.payment_id);
    const have = round2(pool.reduce((t: number, p: any) => t + p.left, 0));
    if (input.amount > have + CENT) throw new BadRequestException(`The advance left is ${tk(have)}, not ${tk(input.amount)}.`);
    let left = input.amount;
    for (const p of pool) {
      if (left < CENT) break;
      const take = round2(Math.min(left, p.left));
      await tx.expenseSettlement.create({
        data: { payment_id: p.id, expense_id: expense.id, amount: take, date: input.date, kind: 'advance', created_by: actor.name },
      });
      await this.core.log(tx, 'payment', p.id, 'adjusted', `${tk(take)} adjusted against ${expense.expense_no}`, actor.name);
      left = round2(left - take);
    }
    await this.core.log(tx, 'expense', expense.id, 'advance_adjusted', `${tk(input.amount)} adjusted from advance (no cash paid)`, actor.name);
    return this.core.recalc(tx, expense.id);
  }

  async useSupplierAdvance(actor: Actor, supplierId: string, dto: any) {
    mustHave(actor, 'pay');
    await this.core.write(async (tx) => {
      const expense = await this.core.entry(tx, String(dto?.expense_id ?? ''));
      if (expense.supplier_id !== supplierId) throw new BadRequestException('That entry belongs to another supplier.');
      await this.useAdvance(tx, actor, {
        party: { supplier_id: supplierId }, expense, amount: money(dto?.amount, 'Amount', { required: true }),
        date: dayValue(dto?.date ?? dhakaToday(), 'Date', { required: true })!, payment_id: s(dto?.payment_id, 60),
      });
    });
  }

  /** Takes back an adjustment made by mistake: the due and the advance both return. */
  async undoAdjustment(actor: Actor, settlementId: string, reason: unknown) {
    mustHave(actor, 'pay');
    const why = s(reason, 300);
    if (!why) throw new BadRequestException('Write the reason.');
    await this.core.write(async (tx) => {
      const st = await tx.expenseSettlement.findUnique({ where: { id: settlementId }, include: { expense: true, payment: true } });
      if (!st || st.voided_at) throw new NotFoundException('That adjustment was not found.');
      if (st.kind !== 'advance') throw new BadRequestException('This is a real payment. Cancel the payment instead.');
      if (aboutPeople(st.payment)) mustHave(actor, 'payroll');
      await tx.expenseSettlement.update({ where: { id: st.id }, data: { voided_at: new Date(), void_reason: why } });
      await this.core.log(tx, 'payment', st.payment_id, 'adjustment_undone', `${tk(st.amount)} taken back from ${st.expense.expense_no} — ${why}`, actor.name);
      await this.core.log(tx, 'expense', st.expense_id, 'adjustment_undone', `${tk(st.amount)} advance adjustment taken back — ${why}`, actor.name);
      await this.core.recalc(tx, st.expense_id);
    });
  }

  // ── Correcting ────────────────────────────────────────────────────────────

  /** Date, account, reference, charge … The amount is never edited: cancel the payment and enter it again. */
  async update(actor: Actor, id: string, dto: any) {
    mustHave(actor, 'pay');
    await this.core.write(async (tx) => {
      const p = await tx.expensePayment.findUnique({ where: { id } });
      if (!p) throw new NotFoundException('Payment not found.');
      if (p.status === 'void') throw new BadRequestException('This payment is cancelled.');
      if (p.opening) throw new BadRequestException('Change the opening balance on the employee instead.');
      if (aboutPeople(p)) mustHave(actor, 'payroll');
      const [row] = await this.rows(tx, [{ ...p, ...dto, amount: p.amount, charge: dto?.charge ?? p.charge }]);
      const data: any = {
        date: dayValue(dto?.date ?? p.date, 'Payment date', { required: true }),
        method_code: row.method_code, method_name: row.method_name, account_id: row.account_id, account_name: row.account_name,
        charge: row.charge, charge_name: row.charge_name, charge_note: row.charge_note, reference: row.reference, note: row.note,
      };
      const text = changes(p, data, {
        date: 'Date', method_name: 'Method', account_name: 'Account', charge: 'Charge', charge_note: 'Charge note', reference: 'Reference', note: 'Note',
      });
      if (!text) return;
      await tx.expensePayment.update({ where: { id }, data: { ...data, updated_by: actor.name } });
      if (data.date !== p.date) await tx.expenseSettlement.updateMany({ where: { payment_id: id, kind: 'payment', voided_at: null }, data: { date: data.date } });
      await this.core.log(tx, 'payment', id, 'edited', text, actor.name, p);
    });
  }

  /** A payment entered by mistake or returned: it stays on record, crossed out, and the due comes back. */
  async cancel(actor: Actor, id: string, reason: unknown) {
    mustHave(actor, 'approve');
    const why = s(reason, 300);
    if (!why) throw new BadRequestException('Write the reason for cancelling this payment.');
    await this.core.write((tx) => this.cancelTx(tx, actor, id, why));
  }

  async cancelTx(tx: any, actor: Actor, id: string, why: string) {
    const p = await tx.expensePayment.findUnique({ where: { id }, include: { settlements: { where: { voided_at: null } } } });
    if (!p) throw new NotFoundException('Payment not found.');
    if (p.status === 'void') throw new BadRequestException(`${p.payment_no} is already cancelled.`);
    if (aboutPeople(p)) mustHave(actor, 'payroll');
    await tx.expensePayment.update({ where: { id }, data: { status: 'void', void_reason: why, voided_by: actor.name, voided_at: new Date() } });
    await tx.expenseSettlement.updateMany({ where: { payment_id: id, voided_at: null }, data: { voided_at: new Date(), void_reason: why } });
    await this.core.log(tx, 'payment', id, 'cancelled', `${tk(p.amount)}${p.charge ? ` + ${tk(p.charge)} charge` : ''} cancelled — ${why}`, actor.name);
    for (const st of p.settlements) {
      await this.core.log(tx, 'expense', st.expense_id, 'payment_cancelled', `${p.payment_no} (${tk(st.amount)}) cancelled — ${why}`, actor.name);
      await this.core.recalc(tx, st.expense_id);
    }
  }

  // ── Lists ─────────────────────────────────────────────────────────────────

  async one(actor: Actor, id: string) {
    const p = await this.core.db.expensePayment.findUnique({
      where: { id },
      include: {
        settlements: { orderBy: { created_at: 'asc' }, include: { expense: { select: { id: true, expense_no: true, name: true, date: true, kind: true, total: true } } } },
      },
    });
    if (!p) throw new NotFoundException('Payment not found.');
    if (aboutPeople(p)) mustHave(actor, 'payroll');
    const [files, history] = await Promise.all([
      this.core.db.expenseAttachment.findMany({ where: { entity: 'payment', entity_id: id, removed_at: null }, select: FILE_FIELDS, orderBy: { created_at: 'asc' } }),
      this.core.db.expenseHistory.findMany({ where: { entity: 'payment', entity_id: id }, orderBy: { created_at: 'desc' }, select: HISTORY_FIELDS }),
    ]);
    return { ...p, left: leftOver(p), outflow: p.opening ? 0 : round2(p.amount + p.charge), attachments: files, history };
  }

  describe(p: any): string {
    if (p.purpose === 'salary') return `Salary${p.salary_month ? ` ${monthLabel(p.salary_month)}` : ''}${p.week_no ? ` · week ${p.week_no}` : ''}`;
    if (p.purpose === 'advance') return p.opening ? 'Opening advance' : 'Employee advance';
    if (p.purpose === 'supplier_advance') return 'Supplier advance';
    if (p.purpose === 'bonus') return 'Eid bonus';
    return (p.settlements ?? []).filter((x: any) => !x.voided_at).map((x: any) => x.expense?.expense_no).filter(Boolean).join(', ') || (p.supplier_id ? 'Supplier advance' : 'Payment');
  }

  async list(q: any, range: { from: string | null; to: string | null }, actor: Actor) {
    const where: any = { opening: false, AND: [] };
    if (range.from) where.AND.push({ date: { gte: range.from } });
    if (range.to) where.AND.push({ date: { lte: range.to } });
    if (q.supplier_id) where.supplier_id = String(q.supplier_id);
    if (q.employee_id) where.employee_id = String(q.employee_id);
    if (q.party === 'supplier') where.supplier_id = { not: null };
    if (q.party === 'employee') where.employee_id = { not: null };
    if (q.method) where.method_code = String(q.method);
    if (q.account_id) where.account_id = String(q.account_id);
    if (q.purpose) where.purpose = String(q.purpose);
    if (q.status !== 'all') where.status = q.status === 'void' ? 'void' : 'active';
    if (!can(actor, 'payroll')) where.AND.push(NOT_PEOPLE.payments);
    const term = s(q.search, 80);
    if (term) {
      const has = { contains: term, mode: 'insensitive' };
      where.AND.push({ OR: [{ payment_no: has }, { party_name: has }, { reference: has }, { note: has }, { settlements: { some: { expense: { expense_no: has } } } }] });
    }
    const per = Math.min(200, Math.max(10, Number(q.per) || 30));
    const page = Math.max(1, Number(q.page) || 1);
    const [count, sums, rows] = await Promise.all([
      this.core.db.expensePayment.count({ where }),
      this.core.db.expensePayment.aggregate({ where: q.status === 'void' ? where : { ...where, status: 'active', approval: 'approved' }, _sum: { amount: true, charge: true } }),
      this.core.db.expensePayment.findMany({
        where, orderBy: [{ date: 'desc' }, { created_at: 'desc' }], skip: (page - 1) * per, take: per,
        include: { settlements: { include: { expense: { select: { id: true, expense_no: true, name: true, kind: true } } } } },
      }),
    ]);
    const files = await this.core.db.expenseAttachment.groupBy({ by: ['entity_id'], where: { entity: 'payment', entity_id: { in: rows.map((r: any) => r.id) }, removed_at: null }, _count: true });
    const slips = new Map(files.map((f: any) => [f.entity_id, f._count]));
    const paid = round2(sums._sum.amount ?? 0);
    const charge = round2(sums._sum.charge ?? 0);
    return {
      rows: rows.map((p: any) => ({ ...p, title: this.describe(p), left: leftOver(p), outflow: round2(p.amount + p.charge), slips: slips.get(p.id) ?? 0 })),
      total: count, page, pages: Math.max(1, Math.ceil(count / per)), sums: { paid, charge, outflow: round2(paid + charge) },
    };
  }
}

export const FILE_FIELDS = { id: true, entity: true, entity_id: true, kind: true, filename: true, mime: true, size: true, uploaded_by: true, created_at: true };
export const HISTORY_FIELDS = { id: true, action: true, summary: true, by: true, created_at: true };

export function weekNo(v: unknown): number | null {
  const n = toNumber(v);
  if (n === null) return null;
  if (!Number.isInteger(n) || n < 1 || n > 6) throw new BadRequestException('Week number must be 1 to 6.');
  return n;
}
