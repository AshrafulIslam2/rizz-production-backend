/**
 * Turns an Excel list of employees into employees for the website: one row each,
 * with the advance they already hold and what they were paid of the first salary
 * month. A second list can hold later salary payments and advances, one row each.
 * Pure, like import-plan.ts; import.service.ts does the adding.
 */
import { CENT, dayLabel, monthLabel, monthOf, round2, sum, tk, toNumber } from './expense-rules';
import { type Column, OK_WORDS, SKIP_WORDS, WAIT_WORDS, dayOf, findTable, methodOf, monthOfCell, norm, phoneOf, tidy } from './import-plan';
import type { Cell, Workbook } from './xlsx-read';

const PEOPLE: Column[] = [
  { key: 'emp_no', label: 'Employee ID', also: ['emp id'], width: 13, help: 'The ID you already use, like EMP-142. Empty = the website gives one.' },
  { key: 'name', label: 'Employee', also: ['employee name'], must: true, width: 30, help: 'Full name. A name that is on the website already is not added again.' },
  { key: 'salary', label: 'Monthly salary', must: true, width: 15, help: 'Taka a month.' },
  { key: 'designation', label: 'Designation', also: ['position'], width: 24, help: 'Like Upper Man.' },
  { key: 'department', label: 'Department', width: 16, help: 'Like Production.' },
  { key: 'place', label: 'Location', width: 12, help: 'Factory or Showroom. Empty = Factory.' },
  { key: 'joined', label: 'Joining date', also: ['joined on'], width: 13, help: 'Someone who joins mid-month is paid by day.' },
  { key: 'phone', label: 'Phone', also: ['mobile'], width: 15, help: 'Phone number.' },
  { key: 'weekly', label: 'Weekly pay', width: 12, help: 'Part of the salary that is paid every week. Empty = paid once a month.' },
  { key: 'overtime', label: 'Overtime', width: 10, help: 'Yes or No. Empty = Yes.' },
  { key: 'start', label: 'Salary from', width: 12, help: 'The first month the website works out, like 2026-12. Empty = this month.' },
  { key: 'due', label: 'Salary due', width: 12, help: 'Unpaid salary of the months before that.' },
  { key: 'advance', label: 'Advance', width: 12, help: 'Advance or loan they still hold from before.' },
  { key: 'paid', label: 'Paid', width: 12, help: 'What they already got of the first month.' },
  { key: 'paid_on', label: 'Paid on', width: 13, help: 'The day of that payment.' },
  { key: 'method', label: 'Paid by', width: 14, help: 'Cash, bKash, Bank Transfer … Empty = Other.' },
  { key: 'status', label: 'Status', width: 10, help: 'OK or empty = add. Check = wait. Skip = leave out.' },
  { key: 'note', label: 'Note', width: 34, help: 'Anything worth keeping.' },
];

const PAYS: Column[] = [
  { key: 'id', label: 'Payment ID', must: true, width: 13, help: 'Any text, different on every row. The same ID is never entered twice.' },
  { key: 'who', label: 'Employee', must: true, width: 30, help: 'The name or the ID of the employee.' },
  { key: 'day', label: 'Paid on', must: true, width: 13, help: 'The day of the payment.' },
  { key: 'amount', label: 'Taka', must: true, width: 12, help: 'How much.' },
  { key: 'what', label: 'For', width: 10, help: 'Salary or Advance. Empty = Salary.' },
  { key: 'month', label: 'Salary month', width: 13, help: 'Like 2026-12. Empty = the month of the payment.' },
  { key: 'method', label: 'Paid by', width: 14, help: 'Cash, bKash, Bank Transfer … Empty = Other.' },
  { key: 'status', label: 'Status', width: 10, help: 'OK or empty = enter. Check = wait. Skip = leave out.' },
  { key: 'note', label: 'Note', width: 34, help: 'Anything worth keeping.' },
];

export type PeopleRefs = {
  today: string;
  locations: { id: string; name: string; type: string; active: boolean }[];
  methods: { code: string; name: string }[];
  employees: { emp_no: string; name: string }[];
  /** Payment IDs that came in before. */
  paid: Set<string>;
};
export type Person = {
  at: number; state: 'new' | 'there' | 'waiting' | 'skipped' | 'problem'; why: string | null;
  emp_no: string | null; name: string; salary: number; designation: string | null; department: string | null; place: { id: string; name: string } | null;
  joined: string | null; phone: string | null; weekly: number; overtime: boolean; start: string; due: number; advance: number;
  paid: number; paid_on: string | null; method: string; method_name: string; note: string | null;
};

export type SalaryPay = {
  at: number; id: string; state: Person['state']; why: string | null;
  emp_no: string | null; name: string; date: string | null; amount: number; advance: boolean; month: string; method: string; method_name: string; note: string | null;
};
export type StaffPlan = { sheet: string; people: Person[]; pays: SalaryPay[]; totals: { people: number; salary: number; advance: number; paid: number; pays: number } };

/** Does the file have a list of employees, or of payments to them? */
export const hasStaff = (book: Workbook) => !!findTable(book, PEOPLE).sheet || !!findTable(book, PAYS).sheet;

export function planStaff(book: Workbook, refs: PeopleRefs): StaffPlan {
  const people = planPeople(book, refs);
  const pays = planPays(book, refs, people);
  const fresh = people.filter((p) => p.state === 'new');
  const due = pays.filter((p) => p.state === 'new');
  return {
    sheet: findTable(book, PEOPLE).sheet?.name ?? findTable(book, PAYS).sheet?.name ?? '', people, pays,
    totals: { people: fresh.length, salary: sum(fresh, (p) => p.salary), advance: sum(fresh, (p) => p.advance), paid: round2(sum(fresh, (p) => p.paid) + sum(due, (p) => p.amount)), pays: due.length },
  };
}

function planPeople(book: Workbook, refs: PeopleRefs): Person[] {
  const table = findTable(book, PEOPLE);
  if (!table.sheet) return [];
  const rows = table.rows.filter(({ cells, raw }) => ['emp_no', 'name', 'salary'].some((k) => cells[k] !== null) && !(cells.name === null && raw.some((v) => ['total', 'mot'].includes(norm(v)))));
  const people = rows.map((r) => read(r.at, r.cells, refs, book.date1904));
  for (const p of people) {
    if (p.state !== 'new') continue;
    const twin = people.find((x) => x !== p && x.state !== 'skipped' && (norm(x.name) === norm(p.name) || (!!p.emp_no && x.emp_no === p.emp_no)));
    if (twin) { p.state = 'problem'; p.why = `Row ${twin.at} has the same ${norm(twin.name) === norm(p.name) ? 'name' : 'ID'}.`; }
  }
  return people;
}

function planPays(book: Workbook, refs: PeopleRefs, people: Person[]): SalaryPay[] {
  const table = findTable(book, PAYS);
  if (!table.sheet) return [];
  const rows = table.rows.filter(({ cells }) => cells.id !== null && ['who', 'day', 'amount'].some((k) => cells[k] !== null) && !['total', 'mot'].includes(norm(cells.id)));
  const ids = rows.map(({ cells }) => tidy(cells.id, 60).toUpperCase());
  return rows.map(({ at, cells: c }, i) => {
    const bad: string[] = [];
    const id = ids[i];
    const asked = tidy(c.who, 120);
    const is = (x: { emp_no: string | null; name: string }) => norm(x.name) === norm(asked) || x.emp_no?.toUpperCase() === asked.toUpperCase();
    const listed = people.find(is);
    // Someone who is on the website under another ID is still the same person.
    const known = refs.employees.find(is) ?? (listed ? refs.employees.find((e) => norm(e.name) === norm(listed.name)) : undefined);
    const coming = known ? undefined : listed;
    const amount = toNumber(c.amount);
    if (amount === null || !Number.isFinite(amount) || typeof c.amount === 'boolean' || amount < CENT || amount > 1_000_000_000) bad.push(c.amount === null ? 'Write the Taka.' : `"${tidy(c.amount)}" is not an amount.`);
    const date = dayOf(c.day, book.date1904);
    if (!date) bad.push(date === null ? 'Write the date under Paid on.' : `"${tidy(c.day)}" is not a date.`);
    else if (date > refs.today) bad.push(`${dayLabel(date)} is in the future.`);
    const month = monthOfCell(c.month, book.date1904);
    if (month === undefined) bad.push(`"${tidy(c.month)}" is not a month. Write it like 2026-12.`);
    const what = norm(c.what);
    const advance = ['advance', 'loan'].includes(what);
    if (!advance && what && !['salary', 'beton', 'weekly', 'weekly salary'].includes(what)) bad.push(`"${tidy(c.what)}" is not Salary or Advance.`);
    const method = methodOf(refs.methods, c.method);
    if (!method) bad.push(`Paid by "${tidy(c.method)}" is not on the list.`);
    const p: SalaryPay = {
      at, id, state: 'new', why: null, emp_no: known?.emp_no ?? coming?.emp_no ?? null, name: known?.name ?? coming?.name ?? asked, date: date || null, amount: amount !== null && Number.isFinite(amount) ? round2(amount) : 0,
      advance, month: month || (date ? monthOf(date) : monthOf(refs.today)), method: method?.code ?? 'other', method_name: norm(c.method) ? method?.name ?? '' : 'Not written', note: tidy(c.note, 500) || null,
    };
    const as = (state: Person['state'], why: string | null) => ({ ...p, state, why });
    if (refs.paid.has(id)) return as('there', 'Entered before.');
    const status = norm(c.status);
    if (SKIP_WORDS.includes(status)) return as('skipped', p.note);
    if (WAIT_WORDS.includes(status)) return as('waiting', p.note ?? 'Marked "Check" in the file.');
    if (!OK_WORDS.includes(status)) bad.push(`Status "${tidy(c.status)}" is not known. Write OK, Check or Skip.`);
    if (ids.indexOf(id) !== i) bad.push(`The ID ${id} is also on row ${rows[ids.indexOf(id)].at}.`);
    if (!asked) bad.push('Write the employee.');
    else if (!known && !coming) bad.push(`${asked} is not on the list of employees.`);
    if (bad.length) return as('problem', bad.join(' '));
    return coming && coming.state !== 'new' ? as('waiting', `${coming.name} is not on the website yet.`) : p;
  });
}

function read(at: number, c: Record<string, Cell>, refs: PeopleRefs, date1904: boolean): Person {
  const cell = (k: string, max: number) => tidy(c[k], max) || null;
  const bad: string[] = [];
  const taka = (k: string, label: string) => {
    const n = toNumber(c[k]);
    if (n === null) return 0;
    if (!Number.isFinite(n) || typeof c[k] === 'boolean' || n < 0 || n > 1_000_000_000) { bad.push(`"${tidy(c[k])}" under ${label} is not an amount.`); return 0; }
    return round2(n);
  };
  const day = (k: string, label: string) => {
    const d = dayOf(c[k], date1904);
    if (d === undefined) bad.push(`"${tidy(c[k])}" under ${label} is not a date.`);
    return d ?? null;
  };
  const month = monthOfCell(c.start, date1904);
  if (month === undefined) bad.push(`"${tidy(c.start)}" is not a month. Write it like 2026-12.`);
  const where = norm(c.place);
  const place = where ? refs.locations.find((l) => norm(l.name) === where) ?? refs.locations.find((l) => l.type === where) : refs.locations.find((l) => l.type === 'factory' && l.active) ?? refs.locations.find((l) => l.type === 'factory');
  if (!place) bad.push(where ? `Location "${tidy(c.place)}" is not on the list.` : 'There is no Factory location in Settings.');
  const method = methodOf(refs.methods, c.method);
  if (!method) bad.push(`Paid by "${tidy(c.method)}" is not on the list.`);
  const p: Person = {
    at, state: 'new', why: null, emp_no: cell('emp_no', 30)?.toUpperCase() ?? null, name: cell('name', 120) ?? '', salary: taka('salary', 'Monthly salary'), designation: cell('designation', 80), department: cell('department', 80),
    place: place ? { id: place.id, name: place.name } : null, joined: day('joined', 'Joining date'), phone: phoneOf(c.phone), weekly: taka('weekly', 'Weekly pay'), overtime: !['no', 'na', 'n', 'false'].includes(norm(c.overtime)),
    start: month || monthOf(refs.today), due: taka('due', 'Salary due'), advance: taka('advance', 'Advance'),
    paid: taka('paid', 'Paid'), paid_on: day('paid_on', 'Paid on'), method: method?.code ?? 'other', method_name: norm(c.method) ? method?.name ?? '' : 'Not written', note: cell('note', 1000),
  };
  if (!p.name) bad.unshift('Write the name.');
  else if (p.salary < CENT) bad.push('Write the monthly salary.');
  if (p.start > monthOf(refs.today)) bad.push(`${monthLabel(p.start, true)} has not started.`);
  if (p.joined && monthOf(p.joined) > p.start) bad.push(`Joined on ${dayLabel(p.joined)}, after the salary starts (${monthLabel(p.start, true)}).`);
  if (p.paid > p.salary + CENT) bad.push(`Paid (${tk(p.paid)}) is more than the salary (${tk(p.salary)}).`);
  if (p.paid && !p.paid_on) bad.push('Write the date under Paid on.');
  if (p.paid && p.paid_on && (p.paid_on > refs.today || p.paid_on < `${p.start}-01`)) bad.push(`Paid on ${dayLabel(p.paid_on)} is not between ${monthLabel(p.start, true)} and today.`);

  const status = norm(c.status);
  const known = refs.employees.find((e) => norm(e.name) === norm(p.name));
  const used = p.emp_no ? refs.employees.find((e) => e.emp_no.toUpperCase() === p.emp_no) : undefined;
  const as = (state: Person['state'], why: string | null) => ({ ...p, state, why });
  if (p.name && known) return as('there', `On the list as ${known.emp_no}.`);
  if (SKIP_WORDS.includes(status)) return as('skipped', p.note);
  if (WAIT_WORDS.includes(status)) return as('waiting', p.note ?? 'Marked "Check" in the file.');
  if (!OK_WORDS.includes(status)) bad.push(`Status "${tidy(c.status)}" is not known. Write OK, Check or Skip.`);
  if (used) bad.push(`${used.emp_no} is already the ID of ${used.name}.`);
  return bad.length ? as('problem', bad.join(' ')) : p;
}
