import { canonicalProductEditId, productEditUuid, type ProductEditExpected } from './product-edit-contract.ts';

export const PRODUCT_EDIT_JOURNAL_KEY = 'zentra.console.product-edits.v1';
export type ProductEditPending = ProductEditExpected & { hold: 'pending' | 'review' | 'conflict' };
type StorageAccess = Pick<Storage, 'getItem' | 'setItem'>;
type Journal = { version: 1; entries: ProductEditPending[] };
const digest = /^[a-f\d]{64}$/;
const blocked = () => new Error('Korunan ürün düzenleme kaydı güvenle okunamadı veya saklanamadı. İşlem gönderilmedi; oturum depolamasını kontrol edin.');
const same = (left: ProductEditPending, right: ProductEditExpected) => left.actorId === right.actorId && left.productId === right.productId && left.key === right.key && left.signature === right.signature;
function read(storage: StorageAccess): Journal {
  try {
    const raw = storage.getItem(PRODUCT_EDIT_JOURNAL_KEY); if (raw === null) return { version: 1, entries: [] };
    if (new TextEncoder().encode(raw).byteLength > 64 * 1024) throw blocked();
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'entries,version' || !('version' in value) || value.version !== 1 || !('entries' in value) || !Array.isArray(value.entries) || value.entries.length > 50) throw blocked();
    const scopes = new Set<string>();
    for (const entry of value.entries) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).sort().join(',') !== 'actorId,hold,key,productId,signature' ||
          typeof entry.actorId !== 'string' || !productEditUuid(entry.actorId) || entry.actorId !== entry.actorId.toLowerCase() || typeof entry.productId !== 'string' || !productEditUuid(entry.productId) || entry.productId !== entry.productId.toLowerCase() ||
          typeof entry.key !== 'string' || !productEditUuid(entry.key) || typeof entry.signature !== 'string' || !digest.test(entry.signature) || !['pending', 'review', 'conflict'].includes(entry.hold as string)) throw blocked();
      const scope = `${entry.actorId}:${entry.productId}`; if (scopes.has(scope)) throw blocked(); scopes.add(scope);
    }
    return value as Journal;
  } catch { throw blocked(); }
}
function save(journal: Journal, storage: StorageAccess) {
  const text = JSON.stringify(journal);
  try { if (new TextEncoder().encode(text).byteLength > 64 * 1024) throw blocked(); storage.setItem(PRODUCT_EDIT_JOURNAL_KEY, text); if (storage.getItem(PRODUCT_EDIT_JOURNAL_KEY) !== text) throw blocked(); }
  catch { throw blocked(); }
}
export function listProductEditPending(actorId: string, storage: StorageAccess = sessionStorage): ProductEditPending[] { const actor = canonicalProductEditId(actorId); return read(storage).entries.filter(entry => entry.actorId === actor); }
export function readProductEditPending(actorId: string, productId: string, storage: StorageAccess = sessionStorage): ProductEditPending | null {
  const actor = canonicalProductEditId(actorId), target = canonicalProductEditId(productId); return read(storage).entries.find(entry => entry.actorId === actor && entry.productId === target) ?? null;
}
export function claimProductEditPending(actorId: string, productId: string, signature: string, storage: StorageAccess = sessionStorage, createKey: () => string = () => crypto.randomUUID()): ProductEditPending {
  const actor = canonicalProductEditId(actorId), target = canonicalProductEditId(productId); if (!digest.test(signature)) throw blocked();
  const journal = read(storage), existing = journal.entries.find(entry => entry.actorId === actor && entry.productId === target);
  if (existing && (existing.signature !== signature || existing.hold === 'conflict')) throw new Error('Bu ürünün korunan düzenleme işlemi farklı niyete bağlı veya inceleme gerektiriyor. Anahtar korunuyor; yeni işlem açılamaz.');
  if (!existing && journal.entries.length >= 50) throw blocked();
  const pending: ProductEditPending = existing ?? { actorId: actor, productId: target, key: createKey(), signature, hold: 'pending' };
  if (!productEditUuid(pending.key)) throw blocked(); if (!existing) journal.entries.push(pending);
  save(journal, storage);
  const saved = readProductEditPending(actor, target, storage); if (!saved || !same(saved, pending) || saved.hold !== pending.hold) throw blocked(); return saved;
}
export function holdProductEditPending(expected: ProductEditExpected, hold: ProductEditPending['hold'], storage: StorageAccess = sessionStorage): ProductEditPending {
  if (!['pending', 'review', 'conflict'].includes(hold)) throw blocked();
  const journal = read(storage), entry = journal.entries.find(item => item.actorId === expected.actorId && item.productId === expected.productId);
  if (!entry || !same(entry, expected)) throw blocked(); entry.hold = entry.hold === 'conflict' ? 'conflict' : hold; save(journal, storage);
  const saved = readProductEditPending(expected.actorId, expected.productId, storage); if (!saved || !same(saved, expected) || saved.hold !== entry.hold) throw blocked(); return saved;
}
export function completeProductEditPending(expected: ProductEditExpected, storage: StorageAccess = sessionStorage) {
  const journal = read(storage), entry = journal.entries.find(item => item.actorId === expected.actorId && item.productId === expected.productId);
  if (!entry) return; if (!same(entry, expected)) throw blocked();
  journal.entries = journal.entries.filter(item => item !== entry); save(journal, storage);
  if (readProductEditPending(expected.actorId, expected.productId, storage)) throw blocked();
}
