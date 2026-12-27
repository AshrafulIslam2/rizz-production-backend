import { BadRequestException, HttpException, HttpStatus, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { randomBytes, scryptSync, timingSafeEqual } from 'crypto';
import { type Actor, ExpenseAccessGuard } from './expense-access';
import { ExpenseCore, changes, money, s, strings } from './expense-core.service';
import { DEFAULT_RULES, PERMISSIONS, dhakaToday, tk, toNumber } from './expense-rules';
import { SEED_ACCOUNTS, SEED_CATEGORIES, SEED_LOCATIONS, SEED_MATERIALS, SEED_METHODS, SEED_OPTIONS } from './expense-seeds';

/** Raise only when a later release needs to add something to the starting lists. */
const SEED_VERSION = 1;
const LOCATION_TYPES = ['factory', 'showroom', 'other'];
const GROUPS = ['factory', 'showroom', 'general', 'charges'];
export const CATEGORY_FIELDS = ['month', 'machine', 'duration', 'payee', 'name', 'description', 'items', 'slip'];
export const MATERIAL_FIELDS = ['color', 'thickness', 'size', 'brand', 'leather_type', 'type', 'striker_number', 'buckle_type', 'last_number'];

/** Lists and settings of the expense system: categories, units, methods, accounts, staff logins. */
@Injectable()
export class SetupService implements OnModuleInit {
  private readonly logger = new Logger('Expenses');

  constructor(private readonly core: ExpenseCore) {}

  /** Never stops the shop from starting: if the tables are not there yet it only says so. */
  async onModuleInit() {
    try {
      await this.seed();
      const old = new Date(Date.now() - 3 * 86_400_000);
      await this.core.db.expenseAttachment.deleteMany({ where: { entity: 'draft', created_at: { lt: old } } });
    } catch (e: any) {
      this.logger.error(`Expense Management is not ready (run "npx prisma db push" in the backend folder): ${String(e?.message ?? e).split('\n').pop()?.slice(0, 200)}`);
    }
  }

  async seed() {
    const flag = await this.core.db.setting.findUnique({ where: { key: 'expense_seed' } });
    if (Number(flag?.value?.version) >= SEED_VERSION) return;
    await this.core.write(async (tx) => {
      const again = await tx.setting.findUnique({ where: { key: 'expense_seed' } });
      if (Number(again?.value?.version) >= SEED_VERSION) return;
      for (const [sort, l] of SEED_LOCATIONS.entries()) await tx.expenseLocation.upsert({ where: { name: l.name }, create: { ...l, sort }, update: {} });
      for (const [sort, m] of SEED_METHODS.entries()) await tx.expensePaymentMethod.upsert({ where: { code: m.code }, create: { ...m, sort }, update: {} });
      for (const [sort, a] of SEED_ACCOUNTS.entries()) await tx.expenseAccount.upsert({ where: { name: a.name }, create: { ...a, sort }, update: {} });
      for (const [list, values] of Object.entries(SEED_OPTIONS)) {
        for (const [sort, value] of values.entries()) await tx.expenseOption.upsert({ where: { list_value: { list, value } }, create: { list, value, sort }, update: {} });
      }
      for (const [sort, c] of SEED_CATEGORIES.entries()) await tx.expenseCategory.upsert({ where: { key: c.key }, create: { ...c, sort }, update: {} });
      let materials = 0;
      for (const [gi, g] of SEED_MATERIALS.entries()) {
        const group = await tx.materialCategory.upsert({ where: { key: g.key }, create: { key: g.key, name: g.name, sort: gi }, update: {} });
        for (const [ti, t] of g.types.entries()) {
          const type = await tx.materialCategory.upsert({
            where: { key: t.key }, update: {},
            create: { key: t.key, name: t.name, parent_id: group.id, units: t.units, count_base: t.base ?? 'piece', attributes: t.attrs ?? [], size_wise: t.sizeWise ?? false, code_prefix: t.prefix, sort: gi * 100 + ti },
          });
          if (!t.starter || (await tx.material.count({ where: { category_id: type.id } }))) continue;
          const n = await this.core.next(tx, `MAT:${t.prefix}`);
          await tx.material.create({ data: { code: `${t.prefix}-${String(n).padStart(3, '0')}`, name: t.name, category_id: type.id, unit: t.units[0], colors: t.starter.colors ?? [], thicknesses: t.starter.thicknesses ?? [], attributes: {}, created_by: 'System' } });
          materials += 1;
        }
      }
      await tx.setting.upsert({ where: { key: 'expense_seed' }, create: { key: 'expense_seed', value: { version: SEED_VERSION, at: dhakaToday() } }, update: { value: { version: SEED_VERSION, at: dhakaToday() } } });
      this.logger.log(`Expense Management is set up: ${SEED_CATEGORIES.length} expense categories, ${materials} starting materials.`);
    });
  }

  /** Everything the entry forms need, in one call. */
  async all(actor: Actor) {
    const db = this.core.db;
    const [locations, methods, accounts, options, categories, types, settings, machines, company] = await Promise.all([
      db.expenseLocation.findMany({ orderBy: [{ sort: 'asc' }, { name: 'asc' }] }),
      db.expensePaymentMethod.findMany({ orderBy: [{ sort: 'asc' }, { name: 'asc' }] }),
      db.expenseAccount.findMany({ orderBy: [{ sort: 'asc' }, { name: 'asc' }] }),
      db.expenseOption.findMany({ orderBy: [{ list: 'asc' }, { sort: 'asc' }, { value: 'asc' }] }),
      db.expenseCategory.findMany({ orderBy: [{ sort: 'asc' }, { name: 'asc' }] }),
      db.materialCategory.findMany({ orderBy: [{ sort: 'asc' }, { name: 'asc' }] }),
      this.core.settings(),
      db.machine.findMany({ where: { status: { in: ['active', 'inactive'] } }, orderBy: { name: 'asc' }, select: { id: true, code: true, name: true, ownership: true, owner_name: true, rent_amount: true, location_id: true } }),
      this.core.company(),
    ]);
    const lists: Record<string, any[]> = {};
    for (const o of options) (lists[o.list] ??= []).push(o);
    return {
      today: dhakaToday(), me: { name: actor.name, owner: actor.owner, permissions: actor.perms },
      locations, methods, accounts, lists, machines, settings, company,
      categories: categories.filter((c: any) => !c.parent_id).map((c: any) => ({ ...c, children: categories.filter((x: any) => x.parent_id === c.id) })),
      material_groups: types.filter((t: any) => !t.parent_id).map((g: any) => ({ ...g, types: types.filter((t: any) => t.parent_id === g.id) })),
      category_fields: CATEGORY_FIELDS, material_fields: MATERIAL_FIELDS,
    };
  }

  private async save(actor: Actor, name: string, fn: (tx: any) => Promise<{ row: any; text: string }>) {
    return this.core.write(async (tx) => {
      const { row, text } = await fn(tx);
      if (text) await this.core.log(tx, 'settings', row.id ?? name, name, text, actor.name);
      return row;
    });
  }

  private async unique(tx: any, table: string, where: any, id: string | undefined, message: string) {
    const clash = await tx[table].findFirst({ where });
    if (clash && clash.id !== id) throw new BadRequestException(message);
  }

  // ── Locations, methods, accounts ──────────────────────────────────────────

  saveLocation(actor: Actor, dto: any, id?: string) {
    return this.save(actor, 'location', async (tx) => {
      const old = id ? await tx.expenseLocation.findUnique({ where: { id } }) : null;
      if (id && !old) throw new NotFoundException('Location not found.');
      const name = s(dto?.name ?? old?.name, 80);
      const type = String(dto?.type ?? old?.type ?? 'other');
      if (!name) throw new BadRequestException('Location name is required.');
      if (!LOCATION_TYPES.includes(type)) throw new BadRequestException('Choose Factory, Showroom or Other.');
      await this.unique(tx, 'expenseLocation', { name: { equals: name, mode: 'insensitive' } }, id, `${name} is already on the list.`);
      const used = id ? await tx.expense.count({ where: { location_id: id } }) : 0;
      if (old && old.type !== type && used) throw new BadRequestException(`${old.name} already has ${used} entries, so its type cannot change.`);
      const data = { name, type, address: dto?.address !== undefined ? s(dto.address, 300) : old?.address ?? null, active: dto?.active !== undefined ? dto.active !== false : old?.active ?? true };
      const row = id ? await tx.expenseLocation.update({ where: { id }, data }) : await tx.expenseLocation.create({ data: { ...data, sort: 100 } });
      return { row, text: old ? changes(old, data, { name: 'Name', type: 'Type', address: 'Address', active: 'Active' }) : `Location ${name} added` };
    });
  }

  saveMethod(actor: Actor, dto: any, id?: string) {
    return this.save(actor, 'method', async (tx) => {
      const old = id ? await tx.expensePaymentMethod.findUnique({ where: { id } }) : null;
      if (id && !old) throw new NotFoundException('Payment method not found.');
      const name = s(dto?.name ?? old?.name, 60);
      if (!name) throw new BadRequestException('Payment method name is required.');
      await this.unique(tx, 'expensePaymentMethod', { name: { equals: name, mode: 'insensitive' } }, id, `${name} is already on the list.`);
      const data: any = { name, default_charge: money(dto?.default_charge ?? old?.default_charge ?? 0, 'Default charge'), active: dto?.active !== undefined ? dto.active !== false : old?.active ?? true };
      if (!old) {
        const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'method';
        let code = base;
        for (let n = 2; await tx.expensePaymentMethod.findUnique({ where: { code } }); n++) code = `${base}_${n}`;
        data.code = code;
        data.sort = 100;
      }
      const row = id ? await tx.expensePaymentMethod.update({ where: { id }, data }) : await tx.expensePaymentMethod.create({ data });
      return { row, text: old ? changes(old, data, { name: 'Name', default_charge: `Default charge of ${old.name}`, active: `${old.name} active` }) : `Payment method ${name} added, charge ${tk(data.default_charge)}` };
    });
  }

  saveAccount(actor: Actor, dto: any, id?: string) {
    return this.save(actor, 'account', async (tx) => {
      const old = id ? await tx.expenseAccount.findUnique({ where: { id } }) : null;
      if (id && !old) throw new NotFoundException('Account not found.');
      const name = s(dto?.name ?? old?.name, 80);
      if (!name) throw new BadRequestException('Account name is required.');
      await this.unique(tx, 'expenseAccount', { name: { equals: name, mode: 'insensitive' } }, id, `${name} is already on the list.`);
      const pick = (k: string, max: number) => (dto?.[k] !== undefined ? s(dto[k], max) : old?.[k] ?? null);
      const data = { name, method_code: pick('method_code', 60), number: pick('number', 60), note: pick('note', 300), active: dto?.active !== undefined ? dto.active !== false : old?.active ?? true };
      const row = id ? await tx.expenseAccount.update({ where: { id }, data }) : await tx.expenseAccount.create({ data: { ...data, sort: 100 } });
      return { row, text: old ? changes(old, data, { name: 'Name', method_code: 'Method', number: 'Number', note: 'Note', active: `${old.name} active` }) : `Account ${name} added` };
    });
  }

  // ── Colours, thicknesses, sizes, units … ──────────────────────────────────

  saveOption(actor: Actor, dto: any, id?: string) {
    return this.save(actor, 'option', async (tx) => {
      const old = id ? await tx.expenseOption.findUnique({ where: { id } }) : null;
      if (id && !old) throw new NotFoundException('Not found.');
      const list = old?.list ?? s(dto?.list, 40);
      let value = s(dto?.value ?? old?.value, 60);
      if (!list || !value || !Object.keys(SEED_OPTIONS).includes(list)) throw new BadRequestException('Write the value to add.');
      if (list === 'thickness' && /^\d+(\.\d+)?$/.test(value)) value = `${value} mm`;
      const twin = await tx.expenseOption.findFirst({ where: { list, value: { equals: value, mode: 'insensitive' } } });
      // Adding one that is already there just switches it on again.
      if (twin && !id) return { row: twin.active ? twin : await tx.expenseOption.update({ where: { id: twin.id }, data: { active: true } }), text: '' };
      if (twin && twin.id !== id) throw new BadRequestException(`${value} is already on the list.`);
      const data = { value, active: dto?.active !== undefined ? dto.active !== false : old?.active ?? true };
      const row = id ? await tx.expenseOption.update({ where: { id }, data }) : await tx.expenseOption.create({ data: { ...data, list, sort: 100 } });
      return { row, text: old ? changes(old, data, { value: list, active: `${old.value} active` }) : `New ${list}: ${value}` };
    });
  }

  // ── Categories ────────────────────────────────────────────────────────────

  saveCategory(actor: Actor, dto: any, id?: string) {
    return this.core.write((tx) => this.saveCategoryTx(tx, actor, dto, id));
  }

  async saveCategoryTx(tx: any, actor: Actor, dto: any, id?: string): Promise<any> {
    const old = id ? await tx.expenseCategory.findUnique({ where: { id } }) : null;
    if (id && !old) throw new NotFoundException('Category not found.');
    const parentId = old ? old.parent_id : dto?.parent_id ? String(dto.parent_id) : null;
    const parent = parentId ? await tx.expenseCategory.findUnique({ where: { id: parentId } }) : null;
    if (parentId && (!parent || parent.parent_id)) throw new BadRequestException('Choose the main category this belongs under.');
    const name = s(dto?.name ?? old?.name, 100);
    if (!name) throw new BadRequestException('Category name is required.');
    const group = parent?.group ?? String(dto?.group ?? old?.group ?? '');
    if (!GROUPS.includes(group)) throw new BadRequestException('Choose where the category belongs.');
    if (old && old.group !== group && (await tx.expense.count({ where: { category_id: id } }))) throw new BadRequestException('This category already has entries, so it cannot move to another group.');
    await this.unique(tx, 'expenseCategory', { name: { equals: name, mode: 'insensitive' }, group, parent_id: parentId }, id, `${name} is already there.`);
    const data: any = {
      name, group, parent_id: parentId, active: dto?.active !== undefined ? dto.active !== false : old?.active ?? true,
      fields: dto?.fields !== undefined ? strings(dto.fields).filter((f) => CATEGORY_FIELDS.includes(f)) : old?.fields ?? (parent ? [] : ['name', 'description', 'payee', 'items']),
    };
    const row = id ? await tx.expenseCategory.update({ where: { id }, data }) : await tx.expenseCategory.create({ data: { ...data, sort: 100 } });
    if (old && old.group !== group) await tx.expenseCategory.updateMany({ where: { parent_id: id }, data: { group } });
    const text = old ? changes(old, data, { name: 'Name', group: 'Group', fields: 'Form fields', active: `${old.name} active` }) : `Category ${parent ? `${parent.name} › ` : ''}${name} added`;
    if (text) await this.core.log(tx, 'settings', row.id, 'category', text, actor.name);
    return row;
  }

  saveMaterialCategory(actor: Actor, dto: any, id?: string) {
    return this.save(actor, 'material_category', async (tx) => {
      const old = id ? await tx.materialCategory.findUnique({ where: { id } }) : null;
      if (id && !old) throw new NotFoundException('Material type not found.');
      const parentId = old ? old.parent_id : dto?.parent_id ? String(dto.parent_id) : null;
      const parent = parentId ? await tx.materialCategory.findUnique({ where: { id: parentId } }) : null;
      if (parentId && (!parent || parent.parent_id)) throw new BadRequestException('Choose the material category this type belongs under.');
      const name = s(dto?.name ?? old?.name, 100);
      if (!name) throw new BadRequestException('Name is required.');
      await this.unique(tx, 'materialCategory', { name: { equals: name, mode: 'insensitive' }, parent_id: parentId }, id, `${name} is already there.`);
      const units = dto?.units !== undefined ? strings(dto.units, 40) : old?.units ?? [];
      if (parentId && !units.length) throw new BadRequestException('Choose at least one unit.');
      const data: any = {
        name, parent_id: parentId, units, active: dto?.active !== undefined ? dto.active !== false : old?.active ?? true,
        count_base: (dto?.count_base ?? old?.count_base) === 'pair' ? 'pair' : 'piece',
        attributes: dto?.attributes !== undefined ? strings(dto.attributes).filter((f) => MATERIAL_FIELDS.includes(f)) : old?.attributes ?? [],
        size_wise: dto?.size_wise !== undefined ? dto.size_wise === true : old?.size_wise ?? false,
        code_prefix: (s(dto?.code_prefix ?? old?.code_prefix, 8) ?? name.replace(/[^A-Za-z]/g, '').slice(0, 3) ?? 'MAT').toUpperCase() || 'MAT',
      };
      if (old && old.count_base !== data.count_base && (await tx.material.count({ where: { category_id: id, lines: { some: {} } } }))) throw new BadRequestException('This type already has purchases, so a dozen keeps its meaning.');
      const row = id ? await tx.materialCategory.update({ where: { id }, data }) : await tx.materialCategory.create({ data: { ...data, sort: 1000 } });
      return { row, text: old ? changes(old, data, { name: 'Name', units: 'Units', attributes: 'Fields', count_base: 'Dozen of', size_wise: 'Size by size', code_prefix: 'Code prefix', active: `${old.name} active` }) : `Material ${parent ? 'type' : 'category'} ${name} added` };
    });
  }

  // ── Salary rules ──────────────────────────────────────────────────────────

  async saveSettings(actor: Actor, dto: any) {
    await this.core.write(async (tx) => {
      const old = await this.core.settings(tx);
      const num = (k: keyof typeof DEFAULT_RULES, label: string, min: number, max: number) => {
        if (dto?.[k] === undefined) return old[k];
        const n = toNumber(dto[k]);
        if (n === null || !Number.isFinite(n) || n < min || n > max) throw new BadRequestException(`${label} must be between ${min} and ${max}.`);
        return n;
      };
      const next = {
        ot_days: num('ot_days', 'Working days', 1, 31), ot_hours: num('ot_hours', 'Daily hours', 1, 24), ot_multiplier: num('ot_multiplier', 'Overtime multiplier', 0.1, 10),
        bonus_percent: num('bonus_percent', 'Bonus percentage', 0, 500), week_starts_on: num('week_starts_on', 'First day of the week', 0, 6),
        owner_name: dto?.owner_name !== undefined ? s(dto.owner_name, 80) ?? 'Owner' : old.owner_name,
      };
      await tx.setting.upsert({ where: { key: 'expense_settings' }, create: { key: 'expense_settings', value: next }, update: { value: next } });
      const text = changes(old, next, { ot_days: 'Working days', ot_hours: 'Daily hours', ot_multiplier: 'Overtime multiplier', bonus_percent: 'Bonus %', week_starts_on: 'First day of the week', owner_name: 'Owner name' });
      if (text) await this.core.log(tx, 'settings', 'expense_settings', 'edited', text, actor.name);
    });
    ExpenseAccessGuard.refresh();
    return this.core.settings();
  }

  settingsHistory() {
    return this.core.db.expenseHistory.findMany({ where: { entity: { in: ['settings', 'staff'] } }, orderBy: { created_at: 'desc' }, take: 100, select: { id: true, entity: true, action: true, summary: true, by: true, created_at: true } });
  }

  // ── Staff logins ──────────────────────────────────────────────────────────

  staff() {
    return this.core.db.expenseStaff.findMany({ orderBy: { name: 'asc' }, select: STAFF });
  }

  async saveStaff(actor: Actor, dto: any, id?: string) {
    if (!actor.owner) throw new BadRequestException('Only the owner login can manage staff logins.');
    const row = await this.core.write(async (tx) => {
      const old = id ? await tx.expenseStaff.findUnique({ where: { id } }) : null;
      if (id && !old) throw new NotFoundException('Login not found.');
      const name = s(dto?.name ?? old?.name, 80);
      const email = s(dto?.email ?? old?.email, 150)?.toLowerCase();
      if (!name) throw new BadRequestException('Name is required.');
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new BadRequestException('A valid email is required to sign in.');
      await this.unique(tx, 'expenseStaff', { email }, id, `${email} already has a login.`);
      const password = typeof dto?.password === 'string' ? dto.password : '';
      if ((!old || password) && password.length < 8) throw new BadRequestException('The password must be at least 8 characters.');
      const permissions = dto?.permissions !== undefined ? strings(dto.permissions).filter((p) => (PERMISSIONS as readonly string[]).includes(p)) : old?.permissions ?? ['view'];
      if (permissions.length && !permissions.includes('view')) permissions.unshift('view');
      const data: any = { name, email, permissions, active: dto?.active !== undefined ? dto.active !== false : old?.active ?? true, ...(password ? { password_hash: hashPassword(password) } : {}) };
      const saved = id ? await tx.expenseStaff.update({ where: { id }, data, select: STAFF }) : await tx.expenseStaff.create({ data, select: STAFF });
      const text = old ? [changes(old, data, { name: 'Name', email: 'Email', permissions: 'Rights', active: 'Active' }), password ? 'Password changed' : ''].filter(Boolean).join(' · ') : `Login for ${name} added (${permissions.join(', ')})`;
      if (text) await this.core.log(tx, 'staff', saved.id, old ? 'edited' : 'created', text, actor.name);
      return saved;
    });
    ExpenseAccessGuard.refresh();
    return row;
  }

  /** Wrong passwords per email in the last 15 minutes. */
  private readonly misses = new Map<string, number[]>();

  /** Called by the admin panel's own server when the owner's login does not match. */
  async login(dto: any) {
    const email = s(dto?.email, 150)?.toLowerCase() ?? '';
    const now = Date.now();
    const recent = (this.misses.get(email) ?? []).filter((t) => now - t < 15 * 60_000);
    if (recent.length >= 8) throw new HttpException('Too many wrong passwords. Try again in 15 minutes.', HttpStatus.TOO_MANY_REQUESTS);
    const staff = email ? await this.core.db.expenseStaff.findUnique({ where: { email } }) : null;
    // The hash is worked out even when there is no such login, so timing tells nothing.
    const ok = checkPassword(String(dto?.password ?? ''), staff?.password_hash ?? BLANK);
    if (!staff || !staff.active || !ok) {
      this.misses.set(email, [...recent, now]);
      if (this.misses.size > 5000) this.misses.clear();
      return { ok: false };
    }
    this.misses.delete(email);
    await this.core.db.expenseStaff.update({ where: { id: staff.id }, data: { last_login_at: new Date() } });
    return { ok: true, id: staff.id, name: staff.name, permissions: staff.permissions };
  }
}

const STAFF = { id: true, name: true, email: true, permissions: true, active: true, last_login_at: true, created_at: true };

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${scryptSync(password, salt, 64).toString('hex')}`;
}
export function checkPassword(password: string, stored: string): boolean {
  const [kind, salt, hash] = stored.split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const want = Buffer.from(hash, 'hex');
  const got = scryptSync(password, Buffer.from(salt, 'hex'), 64);
  return want.length === got.length && timingSafeEqual(want, got);
}
const BLANK = hashPassword(randomBytes(24).toString('hex'));
