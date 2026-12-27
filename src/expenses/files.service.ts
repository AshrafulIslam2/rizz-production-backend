import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { type Actor, aboutPeople, can, mustHave } from './expense-access';
import { ExpenseCore, s } from './expense-core.service';
import { FILE_FIELDS } from './payments.service';

export const MAX_FILE = 10 * 1024 * 1024;

/** The kind of file comes from its first bytes, not from its name. */
export function sniff(b: Buffer): { mime: string; ext: string } | null {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png' };
  if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  if (b.length > 5 && b.subarray(0, 1024).toString('latin1').includes('%PDF-')) return { mime: 'application/pdf', ext: 'pdf' };
  return null;
}

const ENTITIES = ['expense', 'payment', 'employee', 'machine'];

/** Slips and receipts: JPG, PNG, WEBP or PDF, several per entry, opened only by a signed-in admin. */
@Injectable()
export class FilesService {
  constructor(private readonly core: ExpenseCore) {}

  /** Uploads wait as "draft" until the entry they belong to is saved, or go straight onto a saved one. */
  async upload(actor: Actor, files: { buffer: Buffer; originalname: string; size: number }[], dto: any) {
    if (!files?.length) throw new BadRequestException('Choose a file.');
    const entity = s(dto?.entity, 20) ?? 'draft';
    const entityId = s(dto?.entity_id, 60);
    if (entity !== 'draft') {
      if (!ENTITIES.includes(entity) || !entityId) throw new BadRequestException('Unknown entry for this file.');
      await this.owner(actor, entity, entityId);
    }
    const out: any[] = [];
    for (const f of files) {
      const type = sniff(f.buffer);
      if (!type) throw new BadRequestException(`${f.originalname}: only JPG, PNG, WEBP or PDF files.`);
      const base = Buffer.from(f.originalname, 'latin1').toString('utf8').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').replace(/\.[A-Za-z0-9]{1,5}$/, '').trim().slice(0, 100);
      out.push(await this.core.db.expenseAttachment.create({
        data: {
          entity, entity_id: entity === 'draft' ? null : entityId, kind: dto?.kind === 'photo' ? 'photo' : 'receipt',
          filename: `${base || 'slip'}.${type.ext}`, mime: type.mime, size: f.buffer.length, data: f.buffer, uploaded_by: actor.name,
        },
        select: FILE_FIELDS,
      }));
    }
    if (entity !== 'draft') {
      if (dto?.replace_id) await this.takeOff(actor, String(dto.replace_id), `Replaced by ${out[0].filename}`);
      else await this.core.log(this.core.db, entity, entityId!, 'file_added', `Slip added: ${out.map((f) => f.filename).join(', ')}`, actor.name);
    }
    return out;
  }

  /** Salary slips and employee papers are only for people who may see salaries. */
  private async owner(actor: Actor, entity: string, id: string) {
    const db = this.core.db;
    const row = entity === 'expense' ? await db.expense.findUnique({ where: { id }, select: { id: true, employee_id: true, head: true } })
      : entity === 'payment' ? await db.expensePayment.findUnique({ where: { id }, select: { id: true, employee_id: true, purpose: true } })
        : entity === 'machine' ? await db.machine.findUnique({ where: { id }, select: { id: true } })
          : await db.employee.findUnique({ where: { id }, select: { id: true } });
    if (!row) throw new NotFoundException('That entry was not found.');
    if (entity === 'employee' || aboutPeople(row)) mustHave(actor, 'payroll');
  }

  async open(actor: Actor, id: string) {
    const f = await this.core.db.expenseAttachment.findUnique({ where: { id } });
    if (!f) throw new NotFoundException('File not found.');
    if (f.entity !== 'draft' && f.entity_id) await this.owner(actor, f.entity, f.entity_id);
    return { mime: f.mime as string, filename: f.filename as string, data: Buffer.from(f.data) };
  }

  /** Taken off the entry; the file itself stays in the records. */
  async takeOff(actor: Actor, id: string, why?: string) {
    const db = this.core.db;
    const f = await db.expenseAttachment.findUnique({ where: { id }, select: FILE_FIELDS });
    if (!f) throw new NotFoundException('File not found.');
    if (f.entity === 'draft') { await db.expenseAttachment.update({ where: { id }, data: { removed_at: new Date(), removed_by: actor.name } }); return { ok: true }; }
    if (!can(actor, 'edit') && !can(actor, 'approve')) mustHave(actor, 'edit');
    await this.owner(actor, f.entity, f.entity_id);
    await db.expenseAttachment.update({ where: { id }, data: { removed_at: new Date(), removed_by: actor.name } });
    await this.core.log(db, f.entity, f.entity_id, why ? 'file_replaced' : 'file_removed', why ? `${f.filename} — ${why}` : `Slip taken off: ${f.filename}`, actor.name);
    return { ok: true };
  }
}
