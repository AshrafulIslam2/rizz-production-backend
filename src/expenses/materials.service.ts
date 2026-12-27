import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { Actor } from './expense-access';
import { ExpenseCore, changes, duplicate, s, strings } from './expense-core.service';
import { dayLabel, normalizeCode, round2, round3, unitBase } from './expense-rules';
import { HISTORY_FIELDS } from './payments.service';

const COUNTED = { status: 'active', approval: 'approved', kind: 'purchase' };

/** Material master list: saved once with its code and image, reused on every purchase. */
@Injectable()
export class MaterialsService {
  constructor(private readonly core: ExpenseCore) {}

  private present(m: any) {
    const { category, ...rest } = m;
    return {
      ...rest, type_key: category.key ?? category.id, type_name: category.name, group_id: category.parent_id, group_name: category.parent?.name ?? null,
      units: category.units.includes(m.unit) ? category.units : [m.unit, ...category.units], count_base: category.count_base,
      fields: category.attributes, size_wise: category.size_wise,
    };
  }

  async list(q: any) {
    const rows = await this.core.db.material.findMany({
      where: {
        ...(q?.active === 'true' ? { active: true } : q?.active === 'false' ? { active: false } : {}),
        ...(q?.category_id ? { OR: [{ category_id: String(q.category_id) }, { category: { parent_id: String(q.category_id) } }] } : {}),
      },
      include: { category: { include: { parent: true } }, default_supplier: { select: { id: true, name: true } }, _count: { select: { lines: true } } },
      orderBy: [{ category: { sort: 'asc' } }, { name: 'asc' }, { code: 'asc' }],
    });
    // Striker number, buckle type and last number live inside `attributes`, so the search runs here.
    const words = String(q?.search ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    const found = rows.filter((m: any) => {
      if (!words.length) return true;
      const hay = [m.code, m.name, m.brand, m.category.name, ...Object.values(m.attributes ?? {}), ...m.colors, ...m.sizes].join(' ').toLowerCase();
      return words.every((w) => hay.includes(w));
    });
    const limit = Number(q?.limit) || 0;
    if (words.length) {
      const exact = normalizeCode(q.search);
      found.sort((a: any, b: any) => Number(b.code === exact) - Number(a.code === exact) || Number(b.code.startsWith(exact)) - Number(a.code.startsWith(exact)));
    }
    return (limit > 0 ? found.slice(0, limit) : found).map((m: any) => ({ ...this.present(m), used: m._count.lines, _count: undefined }));
  }

  /** The material with every price it was ever bought at. */
  async one(id: string) {
    const db = this.core.db;
    const m = await db.material.findUnique({ where: { id }, include: { category: { include: { parent: true } }, default_supplier: { select: { id: true, name: true } } } });
    if (!m) throw new NotFoundException('Material not found.');
    const [lines, history] = await Promise.all([
      db.expenseLine.findMany({
        where: { material_id: id, expense: COUNTED }, orderBy: [{ expense: { date: 'desc' } }, { expense: { created_at: 'desc' } }, { sort: 'asc' }],
        include: { expense: { select: { id: true, expense_no: true, date: true, party_name: true, supplier_id: true } } },
      }),
      db.expenseHistory.findMany({ where: { entity: 'material', entity_id: id }, orderBy: { created_at: 'desc' }, select: HISTORY_FIELDS }),
    ]);
    const prices = lines.map((l: any) => ({
      id: l.id, expense_id: l.expense.id, expense_no: l.expense.expense_no, date: l.expense.date, supplier: l.expense.party_name, supplier_id: l.expense.supplier_id,
      color: l.color, thickness: l.thickness, size: l.size, qty: l.qty, unit: l.unit, unit_price: l.unit_price, total: l.total,
    }));
    const latest: any[] = [];
    for (const p of prices) {
      if (!latest.some((x) => x.color === p.color && x.thickness === p.thickness && x.size === p.size && x.unit === p.unit)) latest.push(p);
    }
    const bought = new Map<string, { qty: number; total: number }>();
    for (const l of lines) {
      const b = bought.get(l.base_unit) ?? { qty: 0, total: 0 };
      bought.set(l.base_unit, { qty: round3(b.qty + l.base_qty), total: round2(b.total + l.total) });
    }
    return { ...this.present(m), used: lines.length, prices, last_prices: latest, bought: [...bought].map(([unit, b]) => ({ unit, ...b })), history };
  }

  private async clean(tx: any, dto: any, current?: any) {
    const name = s(dto?.name, 150);
    if (!name) throw new BadRequestException('Material name is required.');
    const category = dto?.category_id ? await tx.materialCategory.findUnique({ where: { id: String(dto.category_id) }, include: { children: { select: { id: true } } } }) : null;
    if (!category) throw new BadRequestException('Choose the material type.');
    if (!category.parent_id && category.children.length) throw new BadRequestException(`Choose the type under ${category.name}.`);
    const unit = s(dto?.unit, 40) ?? category.units[0];
    if (!unit) throw new BadRequestException('Choose the unit.');
    const supplier = await this.core.supplier(tx, dto?.default_supplier_id);
    const attributes: Record<string, string> = {};
    for (const [k, v] of Object.entries(dto?.attributes ?? {})) { const t = s(typeof v === 'number' ? String(v) : v, 100); if (t) attributes[k.slice(0, 40)] = t; }
    const code = normalizeCode(dto?.code) || current?.code || '';
    return {
      category,
      data: {
        name, category_id: category.id, unit, image: s(dto?.image, 600), brand: s(dto?.brand, 100), note: s(dto?.note, 500),
        colors: strings(dto?.colors), thicknesses: strings(dto?.thicknesses, 40), sizes: strings(dto?.sizes, 20), attributes,
        default_supplier_id: supplier?.id ?? null, ...(dto?.active !== undefined ? { active: dto.active !== false } : {}),
      },
      code,
    };
  }

  private async freeCode(tx: any, prefix: string): Promise<string> {
    for (;;) {
      const code = `${prefix}-${String(await this.core.next(tx, `MAT:${prefix}`)).padStart(3, '0')}`;
      if (!(await tx.material.findUnique({ where: { code } }))) return code;
    }
  }

  /** New colours, thicknesses and sizes are offered everywhere from then on. */
  private async remember(tx: any, data: any) {
    for (const [list, values] of [['color', data.colors], ['thickness', data.thicknesses], ['size', data.sizes]] as const) {
      for (const value of values as string[]) {
        const has = await tx.expenseOption.findFirst({ where: { list, value: { equals: value, mode: 'insensitive' } } });
        if (!has) await tx.expenseOption.create({ data: { list, value, sort: 500 } });
      }
    }
  }

  async create(actor: Actor, dto: any) {
    const m = await this.core.write((tx) => this.createTx(tx, actor, dto));
    return this.one(m.id);
  }

  async createTx(tx: any, actor: Actor, dto: any): Promise<{ id: string; code: string; name: string; category_id: string }> {
    const { data, category, code } = await this.clean(tx, dto);
    if (code) {
      const clash = await tx.material.findUnique({ where: { code } });
      if (clash) throw new BadRequestException(`Code ${code} is already used by ${clash.name}.`);
    }
    if (dto?.confirm_duplicate !== true && !code) {
      const twin = await tx.material.findFirst({ where: { category_id: data.category_id, name: { equals: data.name, mode: 'insensitive' } } });
      if (twin) throw duplicate(`${twin.name} is already on the list as ${twin.code}.`, [{ id: twin.id, no: twin.code, type: 'material', name: twin.name }]);
    }
    const m = await tx.material.create({ data: { ...data, code: code || (await this.freeCode(tx, category.code_prefix)), created_by: actor.name } });
    await this.remember(tx, data);
    await this.core.log(tx, 'material', m.id, 'created', `${m.code} — ${m.name}`, actor.name);
    return { id: m.id, code: m.code, name: m.name, category_id: m.category_id };
  }

  async update(actor: Actor, id: string, dto: any) {
    await this.core.write(async (tx) => {
      const m = await tx.material.findUnique({ where: { id } });
      if (!m) throw new NotFoundException('Material not found.');
      const { data, code } = await this.clean(tx, { ...m, ...dto }, m);
      if (code !== m.code) {
        const clash = await tx.material.findUnique({ where: { code } });
        if (clash) throw new BadRequestException(`Code ${code} is already used by ${clash.name}.`);
      }
      await tx.material.update({ where: { id }, data: { ...data, code } });
      await this.remember(tx, data);
      const text = changes(m, { ...data, code }, { code: 'Code', name: 'Name', unit: 'Unit', brand: 'Brand', colors: 'Colors', thicknesses: 'Thickness', sizes: 'Sizes', active: 'Active', note: 'Note' });
      if (text || m.image !== data.image) await this.core.log(tx, 'material', id, 'edited', text || 'Image changed', actor.name);
    });
    return this.one(id);
  }

  async setActive(actor: Actor, id: string, active: boolean) {
    await this.core.write(async (tx) => {
      await tx.material.update({ where: { id }, data: { active } });
      await this.core.log(tx, 'material', id, active ? 'switched_on' : 'switched_off', active ? 'Active again' : 'Made inactive', actor.name);
    });
    return { ok: true };
  }

  /** Only a material that was never bought can be taken off the list. */
  async remove(actor: Actor, id: string) {
    await this.core.write(async (tx) => {
      const m = await tx.material.findUnique({ where: { id }, include: { _count: { select: { lines: true } } } });
      if (!m) throw new NotFoundException('Material not found.');
      if (m._count.lines) throw new BadRequestException(`${m.name} is on ${m._count.lines} purchase line(s), so it stays. Make it inactive instead.`);
      await tx.material.delete({ where: { id } });
      await this.core.log(tx, 'material', id, 'deleted', `${m.code} — ${m.name} (never bought)`, actor.name);
    });
    return { ok: true };
  }

  /** Price history of all materials, newest first, with the change against the previous purchase of the same variant. */
  priceTrail(lines: any[]) {
    const oldest = [...lines].sort((a, b) => (a.expense.date === b.expense.date ? 0 : a.expense.date < b.expense.date ? -1 : 1));
    const last = new Map<string, { price: number; date: string }>();
    const out: any[] = [];
    for (const l of oldest) {
      const factor = unitBase(l.unit, l.base_unit === 'Pair' ? 'pair' : 'piece').factor;
      const key = [l.material_id ?? l.name, l.color, l.thickness, l.size, l.base_unit].join('|');
      const perBase = l.unit_price / factor;
      const before = last.get(key);
      const previous = before ? round2(before.price * factor) : null;
      out.push({ ...l, previous, previous_on: before ? dayLabel(before.date) : null, change: previous === null ? null : round2(l.unit_price - previous), change_pct: previous ? round2(((l.unit_price - previous) / previous) * 100) : null });
      last.set(key, { price: perBase, date: l.expense.date });
    }
    return out.reverse();
  }
}
