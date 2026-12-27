import {
  CanActivate, ExecutionContext, ForbiddenException, Injectable, SetMetadata, createParamDecorator,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PrismaService } from '../prisma/prisma.service';
import { PERMISSIONS, type Permission } from './expense-rules';

/**
 * Who is making the change. The admin panel's server sends it together with the
 * secret admin key ("owner:<email>" or "staff:<id>"), so a browser cannot choose it.
 */
export const ADMIN_USER_HEADER = 'x-admin-user';

export type Actor = { id: string; name: string; owner: boolean; perms: Permission[] };

const NEED_KEY = 'expense-permission';
/** Any one of these permissions is enough. The owner login has all of them. */
export const Need = (...perms: Permission[]) => SetMetadata(NEED_KEY, perms);
export const CurrentActor = createParamDecorator((_: unknown, ctx: ExecutionContext): Actor => ctx.switchToHttp().getRequest().actor);

export const can = (a: Actor, p: Permission) => a.owner || a.perms.includes(p);

const LABEL: Record<Permission, string> = {
  view: 'see expenses',
  add: 'add expenses',
  edit: 'edit expenses',
  approve: 'approve or cancel expenses',
  pay: 'record payments',
  payroll: 'see or change employees and salaries',
  settings: 'change the expense settings',
};
export function mustHave(a: Actor, p: Permission) {
  if (!can(a, p)) throw new ForbiddenException(`Your login is not allowed to ${LABEL[p]}.`);
}

/**
 * Salaries, bonuses and employee advances are only for logins with the payroll
 * right. NOT_PEOPLE leaves them out of a list, aboutPeople checks one row.
 */
export const NOT_PEOPLE = {
  entries: { employee_id: null, head: { notIn: ['salary', 'bonus'] } },
  payments: { employee_id: null, purpose: { notIn: ['salary', 'bonus', 'advance'] } },
};
export const aboutPeople = (r: { employee_id?: string | null; head?: string | null; purpose?: string | null }) =>
  !!r.employee_id || ['salary', 'bonus'].includes(r.head ?? '') || ['salary', 'bonus', 'advance'].includes(r.purpose ?? '');

@Injectable()
export class ExpenseAccessGuard implements CanActivate {
  /** Staff rights are read from the database and kept for this many ms. */
  private readonly keep = 20_000;
  private static readonly staff = new Map<string, { at: number; actor: Actor | null }>();
  private static owner = { at: 0, name: 'Owner' };

  constructor(private readonly reflector: Reflector, private readonly prisma: PrismaService) {}

  /** Rights or the owner's name just changed: read them again on the next request. */
  static refresh() {
    ExpenseAccessGuard.staff.clear();
    ExpenseAccessGuard.owner.at = 0;
  }

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest();
    const actor = await this.resolve(req.headers?.[ADMIN_USER_HEADER]);
    req.actor = actor;
    const need = this.reflector.getAllAndOverride<Permission[]>(NEED_KEY, [ctx.getHandler(), ctx.getClass()]) ?? ['view'];
    if (actor.owner || need.some((p) => actor.perms.includes(p))) return true;
    throw new ForbiddenException(`Your login is not allowed to ${LABEL[need[0]]}.`);
  }

  private async resolve(header: unknown): Promise<Actor> {
    let raw = String(Array.isArray(header) ? header[0] : header ?? '');
    try { raw = decodeURIComponent(raw); } catch { /* not encoded */ }
    if (!raw.startsWith('staff:')) {
      const email = raw.startsWith('owner:') ? raw.slice(6) : '';
      return { id: email || 'owner', name: await this.ownerName(), owner: true, perms: [...PERMISSIONS] };
    }
    const id = raw.slice(6);
    const hit = ExpenseAccessGuard.staff.get(id);
    let actor = hit && Date.now() - hit.at < this.keep ? hit.actor : undefined;
    if (actor === undefined) {
      const s = await (this.prisma as any).expenseStaff.findUnique({ where: { id } });
      actor = s?.active
        ? { id: `staff:${s.id}`, name: s.name, owner: false, perms: s.permissions.filter((p: any) => PERMISSIONS.includes(p)) }
        : null;
      ExpenseAccessGuard.staff.set(id, { at: Date.now(), actor: actor ?? null });
    }
    if (!actor) throw new ForbiddenException('This login has been switched off.');
    return actor;
  }

  private async ownerName(): Promise<string> {
    if (Date.now() - ExpenseAccessGuard.owner.at > this.keep) {
      const s = await (this.prisma as any).setting.findUnique({ where: { key: 'expense_settings' } }).catch(() => null);
      const name = typeof s?.value?.owner_name === 'string' ? s.value.owner_name.trim() : '';
      ExpenseAccessGuard.owner = { at: Date.now(), name: name || 'Owner' };
    }
    return ExpenseAccessGuard.owner.name;
  }
}
