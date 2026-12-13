import { canonicalVariantCorrectionId, variantCorrectionUuid, readVariantCorrectionRejection, type VariantCorrectionExpected } from './variant-correction-contract.ts';

export const VARIANT_CORRECTION_JOURNAL_KEY = 'zentra.console.variant-corrections.v1';
export type VariantCorrectionPending = VariantCorrectionExpected & { hold: 'pending' | 'review' | 'conflict' };
type StorageAccess = Pick<Storage, 'getItem' | 'setItem'>;
type Journal = { version: 1; entries: VariantCorrectionPending[] };
const digest = /^[a-f\d]{64}$/;
const blocked = () => new Error('Korunan taslak varyant kaydı güvenle okunamadı veya saklanamadı. Yeni gönderim kapalı; oturum depolamasını kontrol edin.');
const same = (left: VariantCorrectionPending, right: VariantCorrectionExpected) => left.actorId === right.actorId && left.variantId === right.variantId && left.productId === right.productId && left.key === right.key && left.signature === right.signature;
function read(storage: StorageAccess): Journal {
  try {
    const raw = storage.getItem(VARIANT_CORRECTION_JOURNAL_KEY); if (raw === null) return { version: 1, entries: [] };
    if (new TextEncoder().encode(raw).byteLength > 64 * 1024) throw blocked();
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'entries,version' || !('version' in value) || value.version !== 1 || !('entries' in value) || !Array.isArray(value.entries) || value.entries.length > 50) throw blocked();
    const scopes = new Set<string>();
    for (const entry of value.entries) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).sort().join(',') !== 'actorId,hold,key,productId,signature,variantId' ||
          !['actorId', 'variantId', 'productId'].every(name => variantCorrectionUuid(entry[name]) && entry[name] === entry[name].toLowerCase()) || !variantCorrectionUuid(entry.key) || typeof entry.signature !== 'string' || !digest.test(entry.signature) || !['pending', 'review', 'conflict'].includes(entry.hold)) throw blocked();
      const scope = `${entry.actorId}:${entry.variantId}`; if (scopes.has(scope)) throw blocked(); scopes.add(scope);
    }
    return value as Journal;
  } catch { throw blocked(); }
}
function save(journal: Journal, storage: StorageAccess) {
  const raw = JSON.stringify(journal);
  try { if (new TextEncoder().encode(raw).byteLength > 64 * 1024) throw blocked(); storage.setItem(VARIANT_CORRECTION_JOURNAL_KEY, raw); if (storage.getItem(VARIANT_CORRECTION_JOURNAL_KEY) !== raw) throw blocked(); }
  catch { throw blocked(); }
}
export function listVariantCorrectionPending(actorId: string, storage: StorageAccess = sessionStorage): VariantCorrectionPending[] {
  const actor = canonicalVariantCorrectionId(actorId); return read(storage).entries.filter(entry => entry.actorId === actor);
}
export function readVariantCorrectionPending(actorId: string, variantId: string, storage: StorageAccess = sessionStorage): VariantCorrectionPending | null {
  const actor = canonicalVariantCorrectionId(actorId), target = canonicalVariantCorrectionId(variantId); return read(storage).entries.find(entry => entry.actorId === actor && entry.variantId === target) ?? null;
}
export function claimVariantCorrectionPending(actorId: string, variantId: string, productId: string, signature: string, storage: StorageAccess = sessionStorage, createKey: () => string = () => crypto.randomUUID(), rejectedKey?: string): VariantCorrectionPending {
  const actor = canonicalVariantCorrectionId(actorId), target = canonicalVariantCorrectionId(variantId), parent = canonicalVariantCorrectionId(productId); if (!digest.test(signature)) throw blocked();
  const journal = read(storage), existing = journal.entries.find(entry => entry.actorId === actor && entry.variantId === target);
  if (existing && (existing.signature !== signature || existing.productId !== parent || existing.hold === 'conflict')) throw blocked();
  if (!existing && journal.entries.length >= 50) throw blocked();
  const pending: VariantCorrectionPending = existing ?? { actorId: actor, variantId: target, productId: parent, key: createKey(), signature, hold: 'pending' };
  if (!variantCorrectionUuid(pending.key) || !existing && rejectedKey !== undefined && (!variantCorrectionUuid(rejectedKey) || pending.key.toLowerCase() === rejectedKey.toLowerCase())) throw blocked(); if (!existing) journal.entries.push(pending);
  save(journal, storage);
  const saved = readVariantCorrectionPending(actor, target, storage); if (!saved || !same(saved, pending) || saved.hold !== pending.hold) throw blocked(); return saved;
}
export function holdVariantCorrectionPending(expected: VariantCorrectionExpected, hold: VariantCorrectionPending['hold'], storage: StorageAccess = sessionStorage): VariantCorrectionPending {
  if (!['pending', 'review', 'conflict'].includes(hold)) throw blocked();
  const journal = read(storage), entry = journal.entries.find(item => item.actorId === expected.actorId && item.variantId === expected.variantId);
  if (!entry || !same(entry, expected)) throw blocked(); entry.hold = entry.hold === 'conflict' ? 'conflict' : hold; save(journal, storage);
  const saved = readVariantCorrectionPending(expected.actorId, expected.variantId, storage); if (!saved || !same(saved, expected) || saved.hold !== entry.hold) throw blocked(); return saved;
}
export function completeVariantCorrectionPending(expected: VariantCorrectionExpected, storage: StorageAccess = sessionStorage, strictRetirement = false) {
  const journal = read(storage), entry = journal.entries.find(item => item.actorId === expected.actorId && item.variantId === expected.variantId);
  if (!entry) { if (strictRetirement) throw blocked(); return; } if (!same(entry, expected) || strictRetirement && entry.hold === 'conflict') throw blocked();
  journal.entries = journal.entries.filter(item => item !== entry); save(journal, storage);
  if (readVariantCorrectionPending(expected.actorId, expected.variantId, storage)) throw blocked();
}

/** Retire only the exact protected operation after validating durable terminal proof.
 * Missing is allowed solely for a caller's verified retirement-readback retry. */
export async function retireRejectedVariantCorrectionPending(expected: VariantCorrectionExpected, rejection: unknown, storage: StorageAccess = sessionStorage, allowAlreadyRetired = false) {
  const bound = { ...expected };
  await readVariantCorrectionRejection(rejection, bound);
  const journal = read(storage), entry = journal.entries.find(item => item.actorId === bound.actorId && item.variantId === bound.variantId);
  if (!entry) { if (!allowAlreadyRetired) throw blocked(); return; }
  if (!same(entry, bound) || entry.hold === 'conflict') throw blocked();
  completeVariantCorrectionPending(bound, storage, true);
}
