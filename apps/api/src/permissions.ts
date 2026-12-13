import { ForbiddenException } from '@nestjs/common';
import { z } from 'zod';
import type { Actor } from './auth.js';

export const CAPABILITIES = ['catalog.edit', 'price.edit', 'stock.adjust', 'channel.publish'] as const;
export type Capability = typeof CAPABILITIES[number];
export type CapabilityOverrides = Partial<Record<Capability, boolean>> | null;
export const capabilityOverridesSchema = z.object({
  'catalog.edit': z.boolean().optional(),
  'price.edit': z.boolean().optional(),
  'stock.adjust': z.boolean().optional(),
  'channel.publish': z.boolean().optional(),
}).strict().nullable();

/** Null/missing keys retain the existing role's exact authority, never add it. */
export function normalizeCapabilityOverrides(value: unknown): CapabilityOverrides {
  const parsed = capabilityOverridesSchema.parse(value);
  if (!parsed) return null;
  const entries = CAPABILITIES.flatMap(capability => parsed[capability] === undefined ? [] : [[capability, parsed[capability]]]);
  return entries.length ? Object.fromEntries(entries) as NonNullable<CapabilityOverrides> : null;
}

export function effectiveCapabilities(role: unknown, rawOverrides: unknown): Capability[] {
  if (role !== 'admin' && role !== 'operator') throw new ForbiddenException('Geçerli işlem yetkisi gerekli.');
  const parsed = capabilityOverridesSchema.safeParse(rawOverrides);
  if (!parsed.success) throw new ForbiddenException('İşlem izinleri doğrulanamadı.');
  return CAPABILITIES.filter(capability => parsed.data?.[capability] ?? (role === 'admin' || capability !== 'stock.adjust'));
}

export type CapabilityDatabase = { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };

/**
 * Never authorize with a cached Actor/DTO. A transaction must request lock:true
 * and keep this FOR SHARE lock until its business write commits. Access edits
 * take FOR UPDATE on the same row, so a revocation either precedes the action
 * (which then rejects) or waits for that already-authorized action to commit.
 * Db.query/Db.tx already enforce the immutable company binding; a foreign
 * actor UUID absent from that bound database never gains authority.
 */
export async function requireCapability<T extends Pick<Actor,'id'>>(db: CapabilityDatabase, actor: T, capability: Capability, options: { lock?: boolean } = {}): Promise<T & {role:Actor['role'];capabilities:Capability[]}> {
  if (!CAPABILITIES.includes(capability) || !z.string().uuid().safeParse(actor.id).success) throw new ForbiddenException('İşlem yetkisi gerekli.');
  const current = (await db.query(`SELECT id,role,active,capability_overrides FROM users WHERE id=$1${options.lock ? ' FOR SHARE' : ''}`, [actor.id.toLowerCase()])).rows[0];
  if (current?.active !== true) throw new ForbiddenException('Bu işlem için aktif kullanıcı gerekli.');
  const capabilities = effectiveCapabilities(current.role, current.capability_overrides);
  if (!capabilities.includes(capability)) throw new ForbiddenException('Bu işlem için ayrı izin gerekli.');
  return { ...actor, role: current.role as Actor['role'], capabilities };
}
