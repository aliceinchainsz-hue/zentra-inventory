import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { Db, audit, canonicalUuid, type Tx } from './db.js';
import type { Actor } from './auth.js';
import { requireCapability } from './permissions.js';

/** Supplier names: trimmed, 1-200 characters, no control characters (they would break CSV/XLSX cells). */
export const supplierName = z.string().trim().min(1).max(200).refine(value => !/[\u0000-\u001f\u007f]/.test(value), 'Tedarikçi adında kontrol karakteri olamaz.');
const supplierNote = z.string().trim().max(500);
export const supplierId = z.string().uuid().transform(canonicalUuid);
export const createSupplierInput = z.object({ name: supplierName, note: supplierNote.default('') }).strict();
export const updateSupplierInput = z.object({ version: z.number().int().min(1).max(2_147_483_646), name: supplierName.optional(), note: supplierNote.optional(), active: z.boolean().optional() }).strict()
  .refine(value => value.name !== undefined || value.note !== undefined || value.active !== undefined, 'En az bir alan değişmeli.');
export const listSuppliersQuery = z.object({ includeInactive: z.enum(['true', 'false']).optional() }).strict();

export type SupplierRow = { id: string; name: string; note: string; active: boolean; version: number; variants: number; updated_at: Date | string };
export type Supplier = { id: string; name: string; note: string; active: boolean; version: number; variants: number; updatedAt: string };
export const supplierDto = (row: SupplierRow): Supplier => ({ id: row.id, name: row.name, note: row.note, active: row.active, version: row.version, variants: Number(row.variants), updatedAt: new Date(row.updated_at).toISOString() });
const select = 'SELECT s.id,s.name,s.note,s.active,s.version,s.updated_at,(SELECT count(*)::int FROM inventory_variant_details d WHERE d.supplier_id=s.id) AS variants FROM inventory_suppliers s';
const nameTaken = () => new ConflictException({ code: 'SUPPLIER_NAME_TAKEN', message: 'Bu adla (büyük/küçük harf fark etmeksizin) bir tedarikçi zaten var.' });
const changed = () => new ConflictException({ code: 'SUPPLIER_CHANGED', message: 'Tedarikçi kaydı değişti. Listeyi yenileyip yeniden deneyin.' });
const uniqueViolation = (error: unknown) => (error as { code?: string; constraint?: string })?.code === '23505';

async function activeUser(c: Tx, actor: Actor) {
  const row = (await c.query('SELECT role,active FROM users WHERE id=$1', [supplierId.parse(actor.id)])).rows[0];
  if (!row?.active || !['admin', 'operator'].includes(row.role)) throw new ForbiddenException('Aktif kullanıcı hesabı gerekli.');
}
/** Re-evaluates the trigger-maintained link for unlinked details whose text matches this supplier's name. */
async function linkMatchingDetails(c: Tx, id: string) {
  await c.query('UPDATE inventory_variant_details d SET supplier=d.supplier FROM inventory_suppliers s WHERE s.id=$1 AND d.supplier_id IS NULL AND lower(btrim(d.supplier))=s.name_key', [id]);
}

@Injectable()
export class SuppliersService {
  constructor(@Inject(Db) private readonly db: Db) {}

  async list(query: unknown, actor: Actor) {
    const q = listSuppliersQuery.parse(query ?? {});
    return this.db.tx(async c => {
      await c.query('SET TRANSACTION READ ONLY'); await activeUser(c, actor);
      const rows = (await c.query(select + (q.includeInactive === 'true' ? '' : ' WHERE s.active') + ' ORDER BY s.name_key LIMIT 2001')).rows as SupplierRow[];
      return { suppliers: rows.slice(0, 2000).map(supplierDto), truncated: rows.length > 2000 };
    });
  }

  async create(raw: unknown, actor: Actor) {
    const input = createSupplierInput.parse(raw);
    try {
      return await this.db.tx(async c => {
        await requireCapability(c, actor, 'catalog.edit', { lock: true });
        const id = (await c.query('INSERT INTO inventory_suppliers(name,note,updated_by) VALUES($1,$2,$3) RETURNING id', [input.name, input.note, actor.id])).rows[0].id as string;
        await linkMatchingDetails(c, id);
        const supplier = supplierDto((await c.query(select + ' WHERE s.id=$1', [id])).rows[0]);
        await audit(c, actor.id, 'inventory.supplier.create', id, { after: { name: supplier.name, note: supplier.note }, linkedVariants: supplier.variants });
        return { supplier };
      });
    } catch (error) { if (uniqueViolation(error)) throw nameTaken(); throw error; }
  }

  /** Rename, note or active flag. A rename also rewrites the supplier text of linked variants (their details version goes up). */
  async update(rawId: unknown, raw: unknown, actor: Actor) {
    const id = supplierId.parse(rawId), input = updateSupplierInput.parse(raw);
    try {
      return await this.db.tx(async c => {
        await requireCapability(c, actor, 'catalog.edit', { lock: true });
        const before = (await c.query('SELECT id,name,note,active,version FROM inventory_suppliers WHERE id=$1 FOR UPDATE', [id])).rows[0];
        if (!before) throw new NotFoundException('Tedarikçi bulunamadı.');
        if (before.version !== input.version) throw changed();
        const after = { name: input.name ?? before.name, note: input.note ?? before.note, active: input.active ?? before.active };
        await c.query('UPDATE inventory_suppliers SET name=$2,note=$3,active=$4,version=version+1,updated_by=$5,updated_at=now() WHERE id=$1', [id, after.name, after.note, after.active, actor.id]);
        let renamed: string[] = [];
        if (after.name !== before.name) {
          renamed = (await c.query('UPDATE inventory_variant_details SET supplier=$2,version=version+1,updated_by=$3,updated_at=now() WHERE supplier_id=$1 AND supplier<>$2 RETURNING variant_id', [id, after.name, actor.id])).rows.map(row => row.variant_id as string);
          await linkMatchingDetails(c, id);
        }
        await audit(c, actor.id, 'inventory.supplier.update', id, { before: { name: before.name, note: before.note, active: before.active }, after, versionBefore: before.version, renamedVariants: renamed.slice(0, 1000), renamedVariantCount: renamed.length });
        return { supplier: supplierDto((await c.query(select + ' WHERE s.id=$1', [id])).rows[0]), renamedVariants: renamed.length };
      });
    } catch (error) { if (uniqueViolation(error)) throw nameTaken(); throw error; }
  }

  /** Deletes a supplier that no variant uses; a supplier in use can only be deactivated. */
  async remove(rawId: unknown, raw: unknown, actor: Actor) {
    const id = supplierId.parse(rawId), input = z.object({ version: z.number().int().min(1).max(2_147_483_646) }).strict().parse(raw);
    return this.db.tx(async c => {
      await requireCapability(c, actor, 'catalog.edit', { lock: true });
      const row = (await c.query('SELECT name,version FROM inventory_suppliers WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!row) throw new NotFoundException('Tedarikçi bulunamadı.');
      if (row.version !== input.version) throw changed();
      const used = (await c.query('SELECT count(*)::int AS n FROM inventory_variant_details WHERE supplier_id=$1', [id])).rows[0].n as number;
      if (used > 0) throw new ConflictException({ code: 'SUPPLIER_IN_USE', message: used + ' varyant bu tedarikçiye bağlı. Silmek yerine pasifleştirin.', variants: used });
      await c.query('DELETE FROM inventory_suppliers WHERE id=$1', [id]);
      await audit(c, actor.id, 'inventory.supplier.delete', id, { before: { name: row.name }, versionBefore: row.version });
      return { deleted: true, id };
    });
  }
}

/** Resolves an explicit supplier choice for variant details; the stored text becomes the supplier's exact name. */
export async function resolveSupplierChoice(c: Tx, id: string, text: string, currentId: string | null): Promise<string> {
  const row = (await c.query('SELECT name,active,(btrim($2)=\'\' OR name_key=lower(btrim($2))) AS matches FROM inventory_suppliers WHERE id=$1', [id, text])).rows[0];
  if (!row) throw new BadRequestException({ code: 'SUPPLIER_NOT_FOUND', message: 'Seçilen tedarikçi bulunamadı.' });
  if (!row.active && currentId !== id) throw new BadRequestException({ code: 'SUPPLIER_INACTIVE', message: 'Pasif tedarikçi yeni varyantlara atanamaz.' });
  if (!row.matches) throw new BadRequestException({ code: 'SUPPLIER_NAME_MISMATCH', message: 'Tedarikçi adı seçilen kayıtla uyuşmuyor.' });
  return row.name as string;
}
