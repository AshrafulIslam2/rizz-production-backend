import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { FACTORY_SETTINGS_KEY } from '../costing/costing.defaults';
import { type Actor, mustHave } from './expense-access';
import { ExpenseCore, changes, dayValue, duplicate, money, monthValue, s, strings } from './expense-core.service';
import {
  BONUS_TYPES, CENT, HEAD_LABEL, addDays, addMonths, basicForMonth, bonusAmount, dayLabel, dhakaToday, hourlyRate,
  monthEnd, monthLabel, monthOf, monthStart, monthsBetween, overtimeAmount, round2, salaryOn, salaryTotal, sum, tk, toNumber,
} from './expense-rules';
import { FILE_FIELDS, HISTORY_FIELDS, PaymentsService, leftOver, weekNo } from './payments.service';

const SALARY_LABELS: Record<string, string> = { basic: 'Basic', overtime: 'Overtime', allowance: 'Allowance', bonus: 'Bonus', deduction: 'Deduction' };

/**
 * Employees, monthly salary, weekly payments, advances, overtime and Eid bonus.
 *
 * Each employee has one salary entry per month. It is worked out from the salary
 * in force, the days on the job and the approved overtime. Weekly payments and
 * advance adjustments settle that entry, so nothing is counted twice.
 */
@Injectable()
export class PayrollService {
  /** Month the salary entries were last brought up to date for. */
  private ready = '';

  constructor(private readonly core: ExpenseCore, private readonly payments: PaymentsService) {}

  // ── Keeping the salary months up to date ──────────────────────────────────

  /** On the first look in a new month, every working employee gets that month's salary entry. */
  async ensure() {
    const month = monthOf(dhakaToday());
    if (this.ready === month) return;
    await this.core.write(async (tx) => {
      const flag = await tx.setting.findUnique({ where: { key: 'expense_payroll_month' } });
      if (flag?.value?.month !== month) {
        const staff = await tx.employee.findMany({ where: { OR: [{ status: 'active' }, { resigned_on: { gte: monthStart(addMonths(month, -2)) } }] }, select: { id: true } });
        for (const e of staff) await this.sync(tx, e.id, 'System');
        await tx.setting.upsert({ where: { key: 'expense_payroll_month' }, create: { key: 'expense_payroll_month', value: { month } }, update: { value: { month } } });
      }
    });
    this.ready = month;
  }

  private span(emp: any): string[] {
    const current = monthOf(dhakaToday());
    const joined = emp.joining_date ? monthOf(emp.joining_date) : emp.payroll_start;
    const from = joined > emp.payroll_start ? joined : emp.payroll_start;
    const left = emp.resigned_on ? monthOf(emp.resigned_on) : current;
    const to = left < current ? left : current;
    return from <= to ? monthsBetween(from, to) : [];
  }

  /** Works out every salary month of one employee again and saves what changed. */
  async sync(tx: any, employeeId: string, by: string) {
    const emp = await tx.employee.findUnique({ where: { id: employeeId }, include: { revisions: true } });
    const current = monthOf(dhakaToday());
    const months = this.span(emp);
    const [docs, ot] = await Promise.all([
      tx.expense.findMany({ where: { employee_id: employeeId, kind: 'salary' } }),
      tx.overtimeEntry.groupBy({ by: ['month'], where: { employee_id: employeeId, status: 'active', approval: 'approved' }, _sum: { amount: true, hours: true } }),
    ]);
    for (const month of months) {
      const calc = basicForMonth(month, emp.revisions, emp.joining_date, emp.resigned_on);
      const extra = ot.find((o: any) => o.month === month)?._sum;
      const doc = docs.find((d: any) => d.month === month);
      const old = doc?.meta ?? {};
      const meta = {
        allowance: old.allowance ?? 0, bonus: old.bonus ?? 0, deduction: old.deduction ?? 0, adjust_note: old.adjust_note ?? null,
        basic: calc.basic, days: calc.days, month_days: calc.month_days, parts: calc.parts,
        overtime: round2(extra?.amount ?? 0), ot_hours: round2(extra?.hours ?? 0),
      };
      const total = salaryTotal(meta);
      const place = { location_id: emp.location_id, location_name: emp.location_name, location_type: emp.location_type };
      if (!doc) {
        const made = await tx.expense.create({
          data: {
            expense_no: await this.core.nextNo(tx, 'SAL'), kind: 'salary', head: 'salary', auto_key: `SAL:${emp.id}:${month}`,
            name: `Salary — ${monthLabel(month, true)}`, date: monthEnd(month), month, category_name: HEAD_LABEL.salary, ...place,
            employee_id: emp.id, party_name: emp.name, subtotal: total, total, due: total, pay_status: total > 0 ? 'due' : 'paid', meta,
            approved_by: by, approved_at: new Date(), created_by: by,
          },
        });
        await this.core.log(tx, 'expense', made.id, 'created', `Salary for ${monthLabel(month, true)}: ${tk(total)}`, by);
        continue;
      }
      const back = doc.status === 'void';
      const moved = month >= current && doc.location_id !== emp.location_id;
      const renamed = doc.party_name !== emp.name;
      const same = Math.abs(doc.total - total) < CENT && same3(old, meta);
      if (same && !back && !moved && !renamed) continue;
      await tx.expense.update({
        where: { id: doc.id },
        data: {
          meta, subtotal: total, total, party_name: emp.name, ...(moved || back ? place : {}),
          ...(back ? { status: 'active', void_reason: null, voided_at: null, voided_by: null } : {}), updated_by: by,
        },
      });
      if (!same || back) {
        await this.core.log(tx, 'expense', doc.id, 'worked_out', `${tk(doc.total)} → ${tk(total)}${old.basic !== undefined ? ` · ${changes(old, meta, SALARY_LABELS)}` : ''}`, by);
      }
      await this.core.releaseExcess(tx, doc.id, by);
    }
    // Months that are no longer part of the job (joining date moved, resigned earlier).
    for (const doc of docs) {
      if (doc.status === 'void' || months.includes(doc.month)) continue;
      await tx.expense.update({ where: { id: doc.id }, data: { total: 0, subtotal: 0 } });
      await this.core.releaseExcess(tx, doc.id, by);
      await tx.expense.update({ where: { id: doc.id }, data: { status: 'void', due: 0, void_reason: 'Outside the working period', voided_by: by, voided_at: new Date() } });
      await this.core.log(tx, 'expense', doc.id, 'cancelled', 'Outside the working period of the employee', by);
    }
  }

  // ── Employees ─────────────────────────────────────────────────────────────

  private async get(tx: any, id: unknown) {
    const e = await tx.employee.findUnique({ where: { id: String(id ?? '') }, include: { revisions: { orderBy: { effective_from: 'asc' } } } });
    if (!e) throw new NotFoundException('Employee not found.');
    return e;
  }

  async list(q: any) {
    await this.ensure();
    const db = this.core.db;
    const [rows, dues, pays] = await Promise.all([
      db.employee.findMany({ orderBy: [{ status: 'asc' }, { name: 'asc' }], include: { revisions: true } }),
      db.expense.groupBy({ by: ['employee_id'], where: { employee_id: { not: null }, status: 'active', approval: 'approved' }, _sum: { due: true } }),
      db.expensePayment.findMany({ where: { employee_id: { not: null }, status: 'active' }, include: { settlements: { where: { voided_at: null } } } }),
    ]);
    const today = dhakaToday();
    const term = String(q?.search ?? '').trim().toLowerCase();
    return rows
      .filter((e: any) => (!q?.status || e.status === q.status) && (!q?.location_type || e.location_type === q.location_type)
        && (!term || [e.name, e.emp_no, e.phone, e.designation, e.department].some((x) => String(x ?? '').toLowerCase().includes(term))))
      .map((e: any) => ({
        ...e, revisions: undefined, monthly_salary: salaryOn(e.revisions, today),
        due: round2(dues.find((d: any) => d.employee_id === e.id)?._sum.due ?? 0),
        advance: sum(pays.filter((p: any) => p.employee_id === e.id), (p: any) => leftOver(p)),
      }));
  }

  async one(id: string) {
    await this.ensure();
    const db = this.core.db;
    const e = await this.get(db, id);
    const [entries, pays, overtime, history, files] = await Promise.all([
      db.expense.findMany({ where: { employee_id: id }, orderBy: [{ date: 'desc' }], include: { settlements: { where: { voided_at: null }, include: { payment: { select: { id: true, payment_no: true, purpose: true, week_no: true, method_name: true, date: true } } } } } }),
      db.expensePayment.findMany({ where: { employee_id: id }, orderBy: [{ date: 'desc' }, { created_at: 'desc' }], include: { settlements: { orderBy: { date: 'asc' }, include: { expense: { select: { id: true, expense_no: true, name: true, month: true } } } } } }),
      db.overtimeEntry.findMany({ where: { employee_id: id }, orderBy: [{ date: 'desc' }] }),
      db.expenseHistory.findMany({ where: { entity: 'employee', entity_id: id }, orderBy: { created_at: 'desc' }, select: HISTORY_FIELDS }),
      db.expenseAttachment.findMany({ where: { entity: 'employee', entity_id: id, removed_at: null }, select: FILE_FIELDS }),
    ]);
    const live = entries.filter((x: any) => x.status === 'active');
    const cash = pays.filter((p: any) => p.status === 'active' && !p.opening);
    return {
      ...e, monthly_salary: salaryOn(e.revisions, dhakaToday()),
      opening_due: round2(entries.find((x: any) => x.kind === 'opening' && x.status === 'active')?.total ?? 0),
      opening_advance: round2(pays.find((p: any) => p.opening && p.status === 'active')?.amount ?? 0),
      totals: {
        earned: sum(live.filter((x: any) => x.kind !== 'opening'), (x: any) => x.total), paid: sum(cash, (p: any) => p.amount),
        due: sum(live, (x: any) => x.due), advance: sum(pays, (p: any) => leftOver(p)),
      },
      salaries: entries.filter((x: any) => x.kind === 'salary').map((x: any) => this.sheetRow(x)),
      bonuses: entries.filter((x: any) => x.kind === 'bonus'), opening: entries.filter((x: any) => x.kind === 'opening'),
      payments: pays.map((p: any) => ({ ...p, title: this.payments.describe(p), left: leftOver(p) })),
      overtime, history, attachments: files,
    };
  }

  private async profile(tx: any, dto: any) {
    const name = s(dto?.name, 120);
    if (!name) throw new BadRequestException('Employee name is required.');
    const type = dto?.salary_type === 'monthly' ? 'monthly' : 'weekly';
    const rate = toNumber(dto?.ot_rate);
    if (rate !== null && (!Number.isFinite(rate) || rate < 0)) throw new BadRequestException('Overtime rate is not valid.');
    return {
      name, phone: s(dto?.phone, 30), address: s(dto?.address, 500), designation: s(dto?.designation, 80), department: s(dto?.department, 80),
      photo_id: s(dto?.photo_id, 60), ...(await this.core.location(tx, dto?.location_id)),
      joining_date: dayValue(dto?.joining_date, 'Joining date', { future: true }),
      salary_type: type, weekly_amount: type === 'weekly' ? money(dto?.weekly_amount, 'Weekly amount') : 0,
      ot_eligible: dto?.ot_eligible === true, ot_rate: rate ? round2(rate) : null, note: s(dto?.note, 1000),
    };
  }

  /** New departments and designations typed on the form are offered next time. */
  private async remember(tx: any, list: string, value: string | null) {
    if (!value) return;
    const has = await tx.expenseOption.findFirst({ where: { list, value: { equals: value, mode: 'insensitive' } } });
    if (!has) await tx.expenseOption.create({ data: { list, value, sort: 500 } });
  }

  async create(actor: Actor, dto: any) {
    const id = await this.core.write((tx) => this.createTx(tx, actor, dto));
    return this.one(id);
  }

  /** emp_no: the ID this person already has on paper. Only the Excel import gives one. */
  async createTx(tx: any, actor: Actor, dto: any, emp_no?: string | null): Promise<string> {
    const data = await this.profile(tx, dto);
    const salary = money(dto?.monthly_salary, 'Monthly salary', { required: true });
    const start = monthValue(dto?.payroll_start, 'Salary start month') ?? this.defaultStart(data.joining_date);
    if (start > addMonths(monthOf(dhakaToday()), 1)) throw new BadRequestException('The salary start month is too far ahead.');
    if (dto?.confirm_duplicate !== true) {
      const twin = await tx.employee.findFirst({ where: { name: { equals: data.name, mode: 'insensitive' }, ...(data.phone ? { OR: [{ phone: data.phone }, { phone: null }] } : {}) } });
      if (twin) throw duplicate(`${twin.name} (${twin.emp_no}) is already on the list.`, [{ id: twin.id, no: twin.emp_no, type: 'employee', name: twin.name }]);
    }
    const e = await tx.employee.create({
      data: {
        ...data, emp_no: emp_no || await this.core.nextNo(tx, 'EMP'), payroll_start: start, created_by: actor.name, costing_id: s(dto?.costing_id, 60),
        revisions: { create: { monthly_salary: salary, effective_from: data.joining_date ?? monthStart(start), note: 'Starting salary', created_by: actor.name } },
      },
    });
    await this.remember(tx, 'department', data.department);
    await this.remember(tx, 'designation', data.designation);
    if (data.photo_id) await this.core.linkFiles(tx, [data.photo_id], 'employee', e.id);
    await this.core.linkFiles(tx, dto?.attachment_ids, 'employee', e.id);
    await this.core.log(tx, 'employee', e.id, 'created', `${e.name}, ${tk(salary)} a month, salary counted from ${monthLabel(start, true)}`, actor.name);
    await this.opening(tx, actor, e, dto);
    await this.sync(tx, e.id, actor.name);
    return e.id as string;
  }

  private defaultStart(joining: string | null) {
    const current = monthOf(dhakaToday());
    return joining && monthOf(joining) > current ? monthOf(joining) : current;
  }

  /** Salary due and advance from before this system. Dated the day before the first salary month. */
  private async opening(tx: any, actor: Actor, e: any, dto: any) {
    const day = addDays(monthStart(e.payroll_start), -1);
    if (dto?.opening_due !== undefined) {
      const amount = money(dto.opening_due, 'Opening salary due');
      const key = `OPN:EMP:${e.id}`;
      const doc = await tx.expense.findUnique({ where: { auto_key: key } });
      if (doc) {
        if (Math.abs(doc.total - amount) > CENT) {
          if (amount < doc.settled - CENT) throw new BadRequestException(`${tk(doc.settled)} of the opening due is already paid.`);
          await tx.expense.update({ where: { id: doc.id }, data: { total: amount, subtotal: amount, updated_by: actor.name } });
          await this.core.recalc(tx, doc.id);
          await this.core.log(tx, 'expense', doc.id, 'edited', `Opening due: ${tk(doc.total)} → ${tk(amount)}`, actor.name);
        }
      } else if (amount > 0) {
        const made = await tx.expense.create({
          data: {
            expense_no: await this.core.nextNo(tx, 'OPN'), kind: 'opening', head: 'opening', auto_key: key, name: `Opening salary due — ${e.name}`, date: day,
            category_name: HEAD_LABEL.opening, employee_id: e.id, party_name: e.name, location_id: e.location_id, location_name: e.location_name, location_type: e.location_type,
            subtotal: amount, total: amount, due: amount, created_by: actor.name, approved_by: actor.name, approved_at: new Date(),
          },
        });
        await this.core.log(tx, 'expense', made.id, 'created', `Opening salary due ${tk(amount)}`, actor.name);
      }
    }
    if (dto?.opening_advance !== undefined) {
      const amount = money(dto.opening_advance, 'Opening advance');
      const p = await tx.expensePayment.findFirst({ where: { employee_id: e.id, opening: true, status: 'active' }, include: { settlements: { where: { voided_at: null } } } });
      if (p) {
        const used = round2(p.settlements.reduce((t: number, x: any) => t + x.amount, 0));
        if (Math.abs(p.amount - amount) > CENT) {
          if (amount < used - CENT) throw new BadRequestException(`${tk(used)} of the opening advance is already adjusted.`);
          await tx.expensePayment.update({ where: { id: p.id }, data: { amount, updated_by: actor.name } });
          await this.core.log(tx, 'payment', p.id, 'edited', `Opening advance: ${tk(p.amount)} → ${tk(amount)}`, actor.name);
        }
      } else if (amount > 0) {
        await this.payments.post(tx, actor, {
          rows: [{ method_code: 'opening', method_name: 'Opening balance', account_id: null, account_name: null, amount, charge: 0, charge_name: null, charge_note: null, reference: null, note: null, attachment_ids: [] }],
          date: day, purpose: 'advance', allowAdvance: true, employee: { id: e.id, name: e.name }, opening: true, reason: 'Advance from before this system',
        });
      }
    }
  }

  async update(actor: Actor, id: string, dto: any) {
    await this.core.write(async (tx) => {
      const e = await this.get(tx, id);
      const data: any = await this.profile(tx, { ...e, ...dto });
      if (dto?.payroll_start !== undefined && dto.payroll_start !== e.payroll_start) data.payroll_start = monthValue(dto.payroll_start, 'Salary start month', true);
      const text = changes(e, data, {
        name: 'Name', phone: 'Phone', address: 'Address', designation: 'Designation', department: 'Department', location_name: 'Location', joining_date: 'Joining date',
        payroll_start: 'Salary counted from', salary_type: 'Payment type', weekly_amount: 'Weekly amount', ot_eligible: 'Overtime', ot_rate: 'Overtime rate', note: 'Note',
      });
      await tx.employee.update({ where: { id }, data: { ...data, updated_by: actor.name } });
      if (data.photo_id && data.photo_id !== e.photo_id) await this.core.linkFiles(tx, [data.photo_id], 'employee', id);
      await this.core.linkFiles(tx, dto?.attachment_ids, 'employee', id);
      await this.remember(tx, 'department', data.department);
      await this.remember(tx, 'designation', data.designation);
      if (text) await this.core.log(tx, 'employee', id, 'edited', text, actor.name, { ...e, revisions: undefined });
      await this.opening(tx, actor, { ...e, ...data }, dto);
      await this.sync(tx, id, actor.name);
    });
    return this.one(id);
  }

  /** A raise (or cut) from a date. Earlier months keep the old salary. */
  async revise(actor: Actor, id: string, dto: any) {
    await this.core.write(async (tx) => {
      const e = await this.get(tx, id);
      const salary = money(dto?.monthly_salary, 'Monthly salary', { required: true });
      const from = dayValue(dto?.effective_from, 'Effective date', { required: true, future: true })!;
      const before = salaryOn(e.revisions, from);
      await tx.salaryRevision.upsert({
        where: { employee_id_effective_from: { employee_id: id, effective_from: from } },
        create: { employee_id: id, monthly_salary: salary, effective_from: from, note: s(dto?.note, 300), created_by: actor.name },
        update: { monthly_salary: salary, note: s(dto?.note, 300), created_by: actor.name },
      });
      if (dto?.weekly_amount !== undefined) await tx.employee.update({ where: { id }, data: { weekly_amount: money(dto.weekly_amount, 'Weekly amount') } });
      await this.core.log(tx, 'employee', id, 'salary_changed', `Salary ${tk(before)} → ${tk(salary)} from ${dayLabel(from)}${s(dto?.note) ? ` — ${s(dto.note)}` : ''}`, actor.name);
      await this.sync(tx, id, actor.name);
    });
    return this.one(id);
  }

  async setStatus(actor: Actor, id: string, dto: any) {
    await this.core.write(async (tx) => {
      const e = await this.get(tx, id);
      const off = dto?.status === 'inactive';
      const last = off ? dayValue(dto?.resigned_on, 'Last working day', { required: true, future: true }) : null;
      if (last && e.joining_date && last < e.joining_date) throw new BadRequestException('The last working day is before the joining date.');
      await tx.employee.update({ where: { id }, data: { status: off ? 'inactive' : 'active', resigned_on: last, updated_by: actor.name } });
      await this.core.log(tx, 'employee', id, off ? 'left' : 'active_again', off ? `Left — last working day ${dayLabel(last!)}${s(dto?.reason) ? `: ${s(dto.reason)}` : ''}` : 'Working again', actor.name);
      await this.sync(tx, id, actor.name);
    });
    return this.one(id);
  }

  /** People already typed in Factory Cost Settings, brought over once. */
  async importCosting(actor: Actor) {
    const row = await this.core.db.setting.findUnique({ where: { key: FACTORY_SETTINGS_KEY } });
    const people: any[] = Array.isArray(row?.value?.employees) ? row.value.employees.filter((p: any) => p?.name && p.active !== false) : [];
    const factory = await this.core.db.expenseLocation.findFirst({ where: { type: 'factory', active: true }, orderBy: { sort: 'asc' } });
    const known = await this.core.db.employee.findMany({ select: { costing_id: true, name: true } });
    const fresh = people.filter((p) => !known.some((k: any) => k.costing_id === p.id || k.name.trim().toLowerCase() === String(p.name).trim().toLowerCase()));
    for (const p of fresh) {
      await this.create(actor, {
        name: p.name, designation: p.role ?? null, department: 'Production', monthly_salary: Number(p.monthly_salary) || 0,
        location_id: factory?.id, salary_type: 'weekly', weekly_amount: 0, ot_eligible: true, costing_id: p.id, confirm_duplicate: true,
      });
    }
    return { found: people.length, added: fresh.length };
  }

  // ── Monthly salary sheet ──────────────────────────────────────────────────

  /** One salary entry as a row: how it was worked out, what was paid week by week, what is left. */
  sheetRow(x: any) {
    const m = x.meta ?? {};
    const live = (x.settlements ?? []).filter((st: any) => !st.voided_at);
    const weeks = live.filter((st: any) => st.kind === 'payment').map((st: any) => ({
      settlement_id: st.id, payment_id: st.payment_id, payment_no: st.payment?.payment_no, week_no: st.payment?.week_no ?? null,
      date: st.payment?.date ?? st.date, amount: st.amount, method: st.payment?.method_name,
    })).sort((a: any, b: any) => (a.date < b.date ? -1 : 1));
    return {
      id: x.id, expense_no: x.expense_no, month: x.month, status: x.status, location_name: x.location_name, location_type: x.location_type,
      monthly_salary: m.parts?.length ? m.parts[m.parts.length - 1].monthly_salary : 0, days: m.days ?? 0, month_days: m.month_days ?? 0, parts: m.parts ?? [],
      basic: m.basic ?? 0, overtime: m.overtime ?? 0, ot_hours: m.ot_hours ?? 0, allowance: m.allowance ?? 0, bonus: m.bonus ?? 0, deduction: m.deduction ?? 0,
      adjust_note: m.adjust_note ?? null, total: x.total, weeks, paid_cash: sum(weeks, (w: any) => w.amount),
      advance_adjusted: sum(live.filter((st: any) => st.kind === 'advance'), (st: any) => st.amount),
      settled: x.settled, due: x.due, pay_status: x.pay_status, note: x.note,
    };
  }

  async sheet(q: any) {
    await this.ensure();
    const month = monthValue(q?.month, 'Month') ?? monthOf(dhakaToday());
    const db = this.core.db;
    const docs = await db.expense.findMany({
      where: { kind: 'salary', month, status: 'active', ...(q?.location_type ? { location_type: String(q.location_type) } : {}) },
      include: { employee: true, settlements: { where: { voided_at: null }, include: { payment: true } } }, orderBy: { party_name: 'asc' },
    });
    const pays = await db.expensePayment.findMany({ where: { employee_id: { in: docs.map((d: any) => d.employee_id) }, status: 'active' }, include: { settlements: { where: { voided_at: null } } } });
    const rows = docs.map((d: any) => {
      const open = pays.filter((p: any) => p.employee_id === d.employee_id).map((p: any) => ({ left: leftOver(p), monthly: p.monthly_adjust })).filter((p: any) => p.left > CENT);
      const advance = sum(open, (p: any) => p.left);
      const plan = sum(open, (p: any) => Math.min(p.left, p.monthly ?? 0));
      const row = this.sheetRow(d);
      return {
        ...row, employee: { id: d.employee.id, emp_no: d.employee.emp_no, name: d.employee.name, designation: d.employee.designation, department: d.employee.department, photo_id: d.employee.photo_id, weekly_amount: d.employee.weekly_amount, salary_type: d.employee.salary_type, status: d.employee.status },
        advance_balance: advance, suggested_adjust: row.advance_adjusted > 0 ? 0 : round2(Math.min(plan, d.due)),
      };
    });
    const keys = ['basic', 'overtime', 'allowance', 'bonus', 'deduction', 'total', 'paid_cash', 'advance_adjusted', 'due', 'advance_balance'] as const;
    return { month, label: monthLabel(month, true), rows, totals: Object.fromEntries(keys.map((k) => [k, sum(rows, (r: any) => r[k])])) };
  }

  /** Allowance, bonus and deduction of one salary month. */
  async adjustSalary(actor: Actor, expenseId: string, dto: any) {
    await this.core.write(async (tx) => {
      const e = await this.core.entry(tx, expenseId);
      if (e.kind !== 'salary' || e.status === 'void') throw new BadRequestException('That salary month was not found.');
      const old = e.meta ?? {};
      const meta = {
        ...old, allowance: money(dto?.allowance ?? old.allowance, 'Allowance'), bonus: money(dto?.bonus ?? old.bonus, 'Bonus'),
        deduction: money(dto?.deduction ?? old.deduction, 'Deduction'), adjust_note: dto?.adjust_note !== undefined ? s(dto.adjust_note, 300) : old.adjust_note ?? null,
      };
      const total = salaryTotal(meta);
      if (total < e.settled - CENT) throw new BadRequestException(`${tk(e.settled)} is already paid for this month — the payable amount cannot go below that.`);
      await tx.expense.update({ where: { id: e.id }, data: { meta, total, subtotal: total, updated_by: actor.name } });
      await this.core.recalc(tx, e.id);
      await this.core.log(tx, 'expense', e.id, 'edited', changes(old, meta, { ...SALARY_LABELS, adjust_note: 'Note' }) || 'Saved without changes', actor.name);
    });
    return { ok: true };
  }

  /**
   * Weekly or month-end salary for one or many employees. Each person is a
   * separate payment, so each bank transfer has its own charge.
   */
  async paySalary(actor: Actor, dto: any) {
    mustHave(actor, 'pay');
    const month = monthValue(dto?.month, 'Salary month', true)!;
    if (month > monthOf(dhakaToday())) throw new BadRequestException('That month has not started. Record the money as an advance instead.');
    const week = weekNo(dto?.week_no);
    const list: any[] = Array.isArray(dto?.rows) ? dto.rows.filter((r: any) => (toNumber(r?.amount) ?? 0) > 0) : [];
    if (!list.length) throw new BadRequestException('Enter the amount for at least one employee.');
    if (new Set(list.map((r) => r.employee_id)).size !== list.length) throw new BadRequestException('An employee is on the list twice.');
    await this.ensure();
    const key = s(dto?.client_key, 80);
    await this.core.write(async (tx) => {
      if (await this.payments.repeated(tx, key)) return;
      const date = dayValue(dto?.date ?? dhakaToday(), 'Payment date', { required: true })!;
      const ids = list.map((r) => String(r.employee_id));
      if (week && dto?.confirm_duplicate !== true) {
        const twins = await tx.expensePayment.findMany({ where: { status: 'active', purpose: 'salary', salary_month: month, week_no: week, employee_id: { in: ids } } });
        if (twins.length) {
          throw duplicate(`Week ${week} of ${monthLabel(month, true)} is already paid: ${twins.map((p: any) => `${p.party_name} ${tk(p.amount)} (${p.payment_no})`).join(', ')}.`,
            twins.map((p: any) => ({ id: p.id, no: p.payment_no, type: 'payment', date: p.date, name: p.party_name, amount: p.amount })));
        }
      }
      const batch = list.length > 1 ? `SAL-${Date.now().toString(36)}` : null;
      for (const [i, r] of list.entries()) {
        await this.payOneTx(tx, actor, { ...r, attachment_ids: r.attachment_ids ?? (i === 0 ? dto?.attachment_ids : []) }, {
          month, date, week, batch, extra: dto?.extra_as_advance === true, note: s(dto?.note, 300), key: key ? `${key}:${i}` : null,
        });
      }
    });
    return this.sheet({ month });
  }

  /** One person's payment for one salary month. */
  async payOneTx(tx: any, actor: Actor, r: any, o: { month: string; date: string; week?: number | null; batch?: string | null; extra?: boolean; note?: string | null; key?: string | null }) {
    const emp = await this.get(tx, r.employee_id);
    let doc = await tx.expense.findUnique({ where: { auto_key: `SAL:${emp.id}:${o.month}` } });
    if (!doc) { await this.sync(tx, emp.id, actor.name); doc = await tx.expense.findUnique({ where: { auto_key: `SAL:${emp.id}:${o.month}` } }); }
    if (!doc || doc.status === 'void') throw new BadRequestException(`${emp.name} has no salary for ${monthLabel(o.month, true)}.`);
    const rows = await this.payments.rows(tx, [r]);
    if (round2(rows[0].amount - doc.due) > CENT && !o.extra) {
      throw new BadRequestException(`${emp.name}: only ${tk(doc.due)} is left of ${monthLabel(o.month, true)}. Tick "keep the extra as advance" to pay ${tk(rows[0].amount)}.`);
    }
    await this.payments.post(tx, actor, {
      rows, date: o.date, purpose: 'salary', targets: [{ id: doc.id, amount: doc.due }], allowAdvance: true, employee: { id: emp.id, name: emp.name },
      salary_month: o.month, week_no: o.week ?? null, batch_id: o.batch ?? null, note: o.note ?? null, client_key: o.key ?? null, confirm_duplicate: true,
    });
  }

  // ── Advances ──────────────────────────────────────────────────────────────

  async giveAdvance(actor: Actor, dto: any) {
    mustHave(actor, 'pay');
    await this.core.write((tx) => this.giveAdvanceTx(tx, actor, dto));
    return this.advances({});
  }

  async giveAdvanceTx(tx: any, actor: Actor, dto: any) {
    const key = s(dto?.client_key, 80);
    if (await this.payments.repeated(tx, key)) return;
    const emp = await this.get(tx, dto?.employee_id);
    const rows = await this.payments.rows(tx, dto?.payments);
    if (!rows.length) throw new BadRequestException('Enter the advance amount.');
    const monthly = money(dto?.monthly_adjust, 'Monthly adjustment');
    const total = sum(rows, (r) => r.amount);
    if (monthly > total + CENT) throw new BadRequestException('The monthly adjustment is more than the advance.');
    const made = await this.payments.post(tx, actor, {
      rows, date: dayValue(dto?.date ?? dhakaToday(), 'Date', { required: true })!, purpose: 'advance', allowAdvance: true,
      employee: { id: emp.id, name: emp.name }, reason: s(dto?.reason, 300), monthly_adjust: monthly || null, client_key: key,
      note: s(dto?.note, 500), confirm_duplicate: dto?.confirm_duplicate === true,
    });
    await this.core.linkFiles(tx, dto?.attachment_ids, 'payment', made[0].id);
    await this.core.log(tx, 'employee', emp.id, 'advance', `Advance ${tk(total)} on ${dayLabel(made[0].date)}${s(dto?.reason) ? ` — ${s(dto.reason)}` : ''}`, actor.name);
  }

  async setMonthlyAdjust(actor: Actor, paymentId: string, value: unknown) {
    await this.core.write(async (tx) => {
      const p = await tx.expensePayment.findUnique({ where: { id: paymentId } });
      if (!p?.employee_id || p.status === 'void') throw new NotFoundException('Advance not found.');
      const monthly = money(value, 'Monthly adjustment');
      await tx.expensePayment.update({ where: { id: paymentId }, data: { monthly_adjust: monthly || null } });
      await this.core.log(tx, 'payment', paymentId, 'edited', `Monthly adjustment: ${tk(p.monthly_adjust ?? 0)} → ${tk(monthly)}`, actor.name);
    });
    return { ok: true };
  }

  /** Every advance given: how much is taken back, month by month, and what is left. */
  async advances(q: any) {
    const rows = await this.core.db.expensePayment.findMany({
      where: {
        employee_id: q?.employee_id ? String(q.employee_id) : { not: null },
        ...(q?.status === 'void' ? { status: 'void', purpose: 'advance' } : { status: 'active' }),
      },
      orderBy: [{ date: 'desc' }, { created_at: 'desc' }],
      include: { employee: { select: { id: true, emp_no: true, name: true, designation: true, location_type: true, photo_id: true } }, settlements: { where: { voided_at: null }, orderBy: { date: 'asc' }, include: { expense: { select: { id: true, expense_no: true, name: true, month: true } } } } },
    });
    const list = rows.map((p: any) => {
      const left = leftOver(p);
      const direct = p.settlements.filter((x: any) => x.kind === 'payment').reduce((t: number, x: any) => t + x.amount, 0);
      const adjusted = p.settlements.filter((x: any) => x.kind === 'advance');
      return { ...p, given: round2(p.amount - direct), adjusted: sum(adjusted, (x: any) => x.amount), adjustments: adjusted, settlements: undefined, left };
    }).filter((p: any) => p.purpose === 'advance' || p.given > CENT).filter((p: any) => q?.open !== 'true' || p.left > CENT);
    return { rows: list, totals: { given: sum(list, (p: any) => p.given), adjusted: sum(list, (p: any) => p.adjusted), left: sum(list, (p: any) => p.left) } };
  }

  /** Takes advances back from a salary month, for one or many employees. No cash moves. */
  async adjustAdvances(actor: Actor, dto: any) {
    const month = monthValue(dto?.month, 'Salary month', true)!;
    const list: any[] = Array.isArray(dto?.rows) ? dto.rows : [dto];
    await this.ensure();
    await this.core.write(async (tx) => {
      let done = 0;
      for (const r of list) {
        const amount = money(r?.amount, 'Amount');
        if (amount < CENT) continue;
        const emp = await this.get(tx, r?.employee_id);
        const doc = await tx.expense.findUnique({ where: { auto_key: `SAL:${emp.id}:${month}` } });
        if (!doc || doc.status === 'void') throw new BadRequestException(`${emp.name} has no salary for ${monthLabel(month, true)}.`);
        if (amount > doc.due + CENT) throw new BadRequestException(`${emp.name}: only ${tk(doc.due)} of the ${monthLabel(month, true)} salary is left to adjust.`);
        await this.payments.useAdvance(tx, actor, {
          party: { employee_id: emp.id }, expense: doc, amount, date: dayValue(dto?.date ?? dhakaToday(), 'Date', { required: true })!, payment_id: s(r?.payment_id, 60),
        });
        done += 1;
      }
      if (!done) throw new BadRequestException('Enter the amount to adjust.');
    });
    return this.sheet({ month });
  }

  // ── Overtime ──────────────────────────────────────────────────────────────

  async overtime(q: any) {
    await this.ensure();
    const month = q?.month ? monthValue(q.month, 'Month') : null;
    const rows = await this.core.db.overtimeEntry.findMany({
      where: {
        ...(month ? { month } : {}), ...(q?.employee_id ? { employee_id: String(q.employee_id) } : {}),
        ...(q?.status === 'void' ? { status: 'void' } : { status: 'active' }), ...(q?.approval ? { approval: String(q.approval) } : {}),
        ...(q?.from || q?.to ? { date: { ...(q.from ? { gte: String(q.from) } : {}), ...(q.to ? { lte: String(q.to) } : {}) } } : {}),
        ...(q?.location_type ? { employee: { location_type: String(q.location_type) } } : {}),
      },
      orderBy: [{ date: 'desc' }, { created_at: 'desc' }],
      include: { employee: { select: { id: true, emp_no: true, name: true, designation: true, location_type: true, location_name: true, photo_id: true } } },
    });
    const paid = await this.overtimePaid(rows);
    const live = rows.filter((r: any) => r.approval === 'approved');
    return {
      rows: rows.map((r: any) => ({ ...r, ...(paid.get(r.id) ?? { paid: 0, pay_status: r.approval === 'approved' ? 'due' : null }) })),
      totals: { hours: round2(live.reduce((t: number, r: any) => t + r.hours, 0)), amount: sum(live, (r: any) => r.amount), pending: rows.filter((r: any) => r.approval === 'pending').length },
    };
  }

  /** Overtime is paid inside the salary of its month: the salary fills up first, then the overtime, oldest first. */
  async overtimePaid(rows: any[]): Promise<Map<string, { paid: number; pay_status: string }>> {
    const out = new Map<string, { paid: number; pay_status: string }>();
    const keys = [...new Set(rows.filter((r) => r.approval === 'approved' && r.status === 'active').map((r) => `${r.employee_id}|${r.month}`))];
    if (!keys.length) return out;
    const emps = [...new Set(keys.map((k) => k.split('|')[0]))];
    const months = [...new Set(keys.map((k) => k.split('|')[1]))];
    const [docs, all] = await Promise.all([
      this.core.db.expense.findMany({ where: { kind: 'salary', status: 'active', employee_id: { in: emps }, month: { in: months } }, select: { employee_id: true, month: true, total: true, settled: true, meta: true } }),
      this.core.db.overtimeEntry.findMany({ where: { status: 'active', approval: 'approved', employee_id: { in: emps }, month: { in: months } }, orderBy: [{ date: 'asc' }, { created_at: 'asc' }], select: { id: true, employee_id: true, month: true, amount: true } }),
    ]);
    for (const k of keys) {
      const [employee_id, month] = k.split('|');
      const doc = docs.find((d: any) => d.employee_id === employee_id && d.month === month);
      let left = doc ? Math.max(0, round2(doc.settled - (doc.total - (doc.meta?.overtime ?? 0)))) : 0;
      for (const o of all.filter((x: any) => x.employee_id === employee_id && x.month === month)) {
        const paid = round2(Math.min(left, o.amount));
        left = round2(left - paid);
        out.set(o.id, { paid, pay_status: paid >= o.amount - CENT ? 'paid' : paid > 0 ? 'partial' : 'due' });
      }
    }
    return out;
  }

  async addOvertime(actor: Actor, dto: any) {
    const rules = await this.core.settings();
    const list: any[] = Array.isArray(dto?.rows) ? dto.rows.filter((r: any) => (toNumber(r?.hours) ?? 0) > 0) : [dto];
    if (!list.length) throw new BadRequestException('Enter the overtime hours.');
    const key = s(dto?.client_key, 80);
    await this.core.write(async (tx) => {
      if (key && (await tx.overtimeEntry.findFirst({ where: { client_key: { startsWith: `${key}:` } } }))) return;
      for (const [i, r] of list.entries()) {
        const emp = await this.get(tx, r?.employee_id);
        if (!emp.ot_eligible) throw new BadRequestException(`${emp.name} is not set as eligible for overtime.`);
        const date = dayValue(r?.date ?? dto?.date, 'Date', { required: true })!;
        const month = monthOf(date);
        if (!this.span(emp).includes(month) || (emp.joining_date && date < emp.joining_date) || (emp.resigned_on && date > emp.resigned_on)) {
          throw new BadRequestException(`${emp.name} has no salary running on ${dayLabel(date)}.`);
        }
        const hours = toNumber(r?.hours);
        if (hours === null || !Number.isFinite(hours) || hours <= 0 || hours > 400) throw new BadRequestException(`${emp.name}: hours are not valid.`);
        const salary = salaryOn(emp.revisions, date);
        const typed = toNumber(r?.hourly_rate);
        const rate = typed && typed > 0 ? typed : emp.ot_rate ?? hourlyRate(salary, rules);
        const multiplier = toNumber(r?.multiplier ?? dto?.multiplier) ?? rules.ot_multiplier;
        if (!Number.isFinite(multiplier) || multiplier <= 0 || multiplier > 10) throw new BadRequestException('Multiplier is not valid.');
        const amount = overtimeAmount(rate, hours, multiplier);
        if (amount <= 0) throw new BadRequestException(`${emp.name}: set the monthly salary or an overtime rate first.`);
        if (dto?.confirm_duplicate !== true) {
          const twin = await tx.overtimeEntry.findFirst({ where: { employee_id: emp.id, date, status: 'active', approval: { not: 'rejected' } } });
          if (twin) throw duplicate(`${emp.name} already has ${twin.hours} hour(s) of overtime on ${dayLabel(date)}.`, [{ id: twin.id, no: emp.emp_no, type: 'overtime', date, name: emp.name, amount: twin.amount }]);
        }
        const approve = dto?.approve === true && (actor.owner || actor.perms.includes('approve'));
        const o = await tx.overtimeEntry.create({
          data: {
            client_key: key ? `${key}:${i}` : null, employee_id: emp.id, date, month, hours, monthly_salary: salary, hourly_rate: rate, multiplier, amount,
            note: s(r?.note ?? dto?.note, 300), created_by: actor.name, ...(approve ? { approval: 'approved', approved_by: actor.name, approved_at: new Date() } : {}),
          },
        });
        await this.core.log(tx, 'overtime', o.id, 'created', `${emp.name}: ${hours} h × ${round2(rate)} × ${multiplier} = ${tk(amount)}${approve ? ' (approved)' : ''}`, actor.name);
        if (approve) await this.sync(tx, emp.id, actor.name);
      }
    });
    return { ok: true };
  }

  async decideOvertime(actor: Actor, ids: unknown, approval: 'approved' | 'rejected') {
    mustHave(actor, 'approve');
    await this.core.write(async (tx) => {
      const rows = await tx.overtimeEntry.findMany({ where: { id: { in: strings(ids) }, status: 'active' }, include: { employee: true } });
      if (!rows.length) throw new NotFoundException('Overtime entry not found.');
      for (const o of rows) {
        if (o.approval === approval) continue;
        await tx.overtimeEntry.update({ where: { id: o.id }, data: { approval, approved_by: actor.name, approved_at: new Date() } });
        await this.core.log(tx, 'overtime', o.id, approval, `${o.employee.name}: ${o.hours} h, ${tk(o.amount)} ${approval}`, actor.name);
      }
      for (const id of new Set(rows.map((o: any) => o.employee_id as string))) await this.sync(tx, id as string, actor.name);
    });
    return { ok: true };
  }

  async cancelOvertime(actor: Actor, id: string, reason: unknown) {
    const why = s(reason, 300);
    if (!why) throw new BadRequestException('Write the reason.');
    await this.core.write(async (tx) => {
      const o = await tx.overtimeEntry.findUnique({ where: { id }, include: { employee: true } });
      if (!o || o.status === 'void') throw new NotFoundException('Overtime entry not found.');
      if (o.approval === 'approved') mustHave(actor, 'approve');
      await tx.overtimeEntry.update({ where: { id }, data: { status: 'void', void_reason: why, voided_by: actor.name, voided_at: new Date() } });
      await this.core.log(tx, 'overtime', id, 'cancelled', `${o.employee.name}: ${o.hours} h, ${tk(o.amount)} cancelled — ${why}`, actor.name);
      await this.sync(tx, o.employee_id, actor.name);
    });
    return { ok: true };
  }

  // ── Eid bonus ─────────────────────────────────────────────────────────────

  private bonusType(v: unknown): string {
    const t = String(v ?? '');
    if (!BONUS_TYPES[t]) throw new BadRequestException('Choose the bonus type.');
    return t;
  }
  private bonusKey = (employeeId: string, type: string, year: number, label: string | null) =>
    `BON:${employeeId}:${type}:${year}${type === 'other' ? `:${(label ?? '').toLowerCase()}` : ''}`;

  private bonusYear(v: unknown): number {
    const y = toNumber(v);
    if (y === null || !Number.isInteger(y) || y < 2020 || y > 2100) throw new BadRequestException('Year is not valid.');
    return y;
  }

  /** The list before it is generated: salary, suggested bonus, and who already has one. */
  async bonusPreview(q: any) {
    await this.ensure();
    const type = this.bonusType(q?.type);
    const year = this.bonusYear(q?.year);
    const label = s(q?.label, 60);
    const date = dayValue(q?.date, 'Date') ?? dhakaToday();
    const { bonus_percent } = await this.core.settings();
    const percent = toNumber(q?.percent) ?? bonus_percent;
    const staff = await this.core.db.employee.findMany({ where: { status: 'active', ...(q?.location_type ? { location_type: String(q.location_type) } : {}) }, include: { revisions: true }, orderBy: { name: 'asc' } });
    const keys = staff.map((e: any) => this.bonusKey(e.id, type, year, label));
    const have = await this.core.db.expense.findMany({ where: { auto_key: { in: keys } } });
    return {
      percent,
      rows: staff.map((e: any) => {
        const salary = salaryOn(e.revisions, date);
        const done = have.find((d: any) => d.auto_key === this.bonusKey(e.id, type, year, label));
        return { employee: { id: e.id, emp_no: e.emp_no, name: e.name, designation: e.designation, location_name: e.location_name, joining_date: e.joining_date }, monthly_salary: salary, amount: bonusAmount(salary, percent, null), existing: done ? { id: done.id, expense_no: done.expense_no, total: done.total, pay_status: done.pay_status } : null };
      }),
    };
  }

  async generateBonus(actor: Actor, dto: any) {
    const type = this.bonusType(dto?.type);
    const year = this.bonusYear(dto?.year);
    const label = s(dto?.label, 60);
    if (type === 'other' && !label) throw new BadRequestException('Name this bonus.');
    const date = dayValue(dto?.date ?? dhakaToday(), 'Date', { required: true })!;
    const list: any[] = Array.isArray(dto?.rows) ? dto.rows : [];
    if (!list.length) throw new BadRequestException('Choose at least one employee.');
    const made = await this.core.write(async (tx) => {
      let n = 0;
      for (const r of list) {
        const emp = await this.get(tx, r?.employee_id);
        const key = this.bonusKey(emp.id, type, year, label);
        if (await tx.expense.findUnique({ where: { auto_key: key } })) continue;
        const salary = salaryOn(emp.revisions, date);
        const fixed = toNumber(r?.fixed) !== null ? money(r.fixed, `${emp.name}: amount`) : null;
        const percent = fixed === null ? toNumber(r?.percent) ?? (await this.core.settings(tx)).bonus_percent : null;
        if (percent !== null && (!Number.isFinite(percent) || percent < 0 || percent > 500)) throw new BadRequestException(`${emp.name}: percentage is not valid.`);
        const amount = bonusAmount(salary, percent, fixed);
        if (amount < CENT) continue;
        const title = type === 'other' ? label! : BONUS_TYPES[type];
        const e = await tx.expense.create({
          data: {
            expense_no: await this.core.nextNo(tx, 'BON'), kind: 'bonus', head: 'bonus', auto_key: key, name: `${title}${type === 'other' ? '' : ' Bonus'} ${year}`, date,
            category_name: HEAD_LABEL.bonus, subcategory_name: BONUS_TYPES[type], employee_id: emp.id, party_name: emp.name,
            location_id: emp.location_id, location_name: emp.location_name, location_type: emp.location_type,
            subtotal: amount, total: amount, due: amount, note: s(r?.note ?? dto?.note, 300),
            meta: { type, year, label, monthly_salary: salary, percent, fixed }, created_by: actor.name, approved_by: actor.name, approved_at: new Date(),
          },
        });
        await this.core.log(tx, 'expense', e.id, 'created', `${title} ${year} — ${emp.name}: ${percent !== null ? `${percent}% of ${tk(salary)} = ` : ''}${tk(amount)}`, actor.name);
        n += 1;
      }
      return n;
    });
    return { created: made, skipped: list.length - made };
  }

  async bonuses(q: any) {
    const rows = await this.core.db.expense.findMany({
      where: { kind: 'bonus', status: q?.status === 'void' ? 'void' : 'active', ...(q?.location_type ? { location_type: String(q.location_type) } : {}), ...(q?.employee_id ? { employee_id: String(q.employee_id) } : {}) },
      orderBy: [{ date: 'desc' }, { party_name: 'asc' }],
      include: { employee: { select: { id: true, emp_no: true, name: true, designation: true, photo_id: true } }, settlements: { where: { voided_at: null }, include: { payment: { select: { id: true, payment_no: true, date: true, method_name: true, charge: true } } } } },
    });
    const list = rows.filter((r: any) => (!q?.year || String(r.meta?.year) === String(q.year)) && (!q?.type || r.meta?.type === q.type));
    return { rows: list, totals: { total: sum(list, (r: any) => r.total), settled: sum(list, (r: any) => r.settled), due: sum(list, (r: any) => r.due) } };
  }

  async updateBonus(actor: Actor, id: string, dto: any) {
    await this.core.write(async (tx) => {
      const e = await this.core.entry(tx, id);
      if (e.kind !== 'bonus' || e.status === 'void') throw new NotFoundException('Bonus not found.');
      const fixed = toNumber(dto?.fixed) !== null ? money(dto.fixed, 'Amount') : null;
      const percent = fixed === null ? toNumber(dto?.percent) ?? e.meta?.percent ?? null : null;
      const total = bonusAmount(e.meta?.monthly_salary ?? 0, percent, fixed);
      if (total < e.settled - CENT) throw new BadRequestException(`${tk(e.settled)} of this bonus is already paid.`);
      await tx.expense.update({ where: { id }, data: { total, subtotal: total, note: dto?.note !== undefined ? s(dto.note, 300) : e.note, meta: { ...e.meta, percent, fixed }, updated_by: actor.name } });
      await this.core.recalc(tx, id);
      await this.core.log(tx, 'expense', id, 'edited', `Bonus ${tk(e.total)} → ${tk(total)}`, actor.name);
    });
    return { ok: true };
  }

  async payBonus(actor: Actor, dto: any) {
    mustHave(actor, 'pay');
    const list: any[] = Array.isArray(dto?.rows) ? dto.rows.filter((r: any) => (toNumber(r?.amount) ?? 0) > 0) : [];
    if (!list.length) throw new BadRequestException('Enter the amount for at least one employee.');
    const key = s(dto?.client_key, 80);
    await this.core.write(async (tx) => {
      if (await this.payments.repeated(tx, key)) return;
      const date = dayValue(dto?.date ?? dhakaToday(), 'Payment date', { required: true })!;
      const batch = list.length > 1 ? `BON-${Date.now().toString(36)}` : null;
      for (const [i, r] of list.entries()) {
        const e = await this.core.entry(tx, String(r?.expense_id));
        if (e.kind !== 'bonus' || e.status === 'void') throw new BadRequestException('One of the bonuses was not found.');
        const rows = await this.payments.rows(tx, [{ ...r, attachment_ids: r.attachment_ids ?? (i === 0 ? dto?.attachment_ids : []) }]);
        if (rows[0].amount > e.due + CENT) throw new BadRequestException(`${e.party_name}: only ${tk(e.due)} of the bonus is due.`);
        await this.payments.post(tx, actor, {
          rows, date, purpose: 'bonus', targets: [{ id: e.id, amount: e.due }], employee: { id: e.employee_id, name: e.party_name },
          batch_id: batch, note: s(dto?.note, 300), client_key: key ? `${key}:${i}` : null, confirm_duplicate: true,
        });
      }
    });
    return { ok: true };
  }
}

/** Same working as before? Compared field by field, so a re-read changes nothing. */
function same3(a: any, b: any): boolean {
  const pick = (m: any) => JSON.stringify([m.basic, m.days, m.month_days, m.overtime, m.ot_hours, m.allowance, m.bonus, m.deduction, (m.parts ?? []).map((p: any) => [p.from, p.to, p.monthly_salary, p.amount])]);
  return pick(a) === pick(b);
}
