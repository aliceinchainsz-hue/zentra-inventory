import { canonicalPriceId, priceUuid, type PriceExpected } from './price-contract.ts';

export const PRICE_JOURNAL_KEY = 'zentra.console.prices.v1';
export type PricePending = PriceExpected & { hold: 'pending' | 'review' | 'conflict' };
type StorageAccess = Pick<Storage, 'getItem' | 'setItem'>;
type Journal = { version: 1; entries: PricePending[] };
const digest = /^[a-f\d]{64}$/;
const blocked = () => new Error('Korunan fiyat kaydı güvenle okunamadı veya saklanamadı. Fiyat gönderilmedi; oturum depolamasını kontrol edin.');
const same = (left: PricePending, right: PriceExpected) => left.actorId === right.actorId && left.variantId === right.variantId && left.productId === right.productId && left.key === right.key && left.signature === right.signature;

function read(storage: StorageAccess): Journal {
  try {
    const raw = storage.getItem(PRICE_JOURNAL_KEY);
    if (raw === null) return { version: 1, entries: [] };
    if (raw.length > 64 * 1024) throw blocked();
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'entries,version' || !('version' in value) || value.version !== 1 || !('entries' in value) || !Array.isArray(value.entries) || value.entries.length > 50) throw blocked();
    const scopes = new Set<string>();
    for (const entry of value.entries) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).sort().join(',') !== 'actorId,hold,key,productId,signature,variantId' ||
          typeof entry.actorId !== 'string' || !priceUuid(entry.actorId) || entry.actorId !== entry.actorId.toLowerCase() ||
          typeof entry.variantId !== 'string' || !priceUuid(entry.variantId) || entry.variantId !== entry.variantId.toLowerCase() ||
          typeof entry.productId !== 'string' || !priceUuid(entry.productId) || entry.productId !== entry.productId.toLowerCase() ||
          typeof entry.key !== 'string' || !priceUuid(entry.key) || typeof entry.signature !== 'string' || !digest.test(entry.signature) ||
          !['pending', 'review', 'conflict'].includes(entry.hold as string)) throw blocked();
      const scope = `${entry.actorId}:${entry.variantId}`;
      if (scopes.has(scope)) throw blocked(); scopes.add(scope);
    }
    return value as Journal;
  } catch { throw blocked(); }
}
function save(journal: Journal, storage: StorageAccess) {
  try { storage.setItem(PRICE_JOURNAL_KEY, JSON.stringify(journal)); }
  catch { throw blocked(); }
}
export function readPricePending(actorId: string, variantId: string, storage: StorageAccess = sessionStorage): PricePending | null {
  const actor = canonicalPriceId(actorId), target = canonicalPriceId(variantId);
  return read(storage).entries.find(entry => entry.actorId === actor && entry.variantId === target) ?? null;
}
export function claimPricePending(actorId: string, variantId: string, productId: string, signature: string, storage: StorageAccess = sessionStorage, createKey: () => string = () => crypto.randomUUID()): PricePending {
  const actor = canonicalPriceId(actorId), target = canonicalPriceId(variantId), parent = canonicalPriceId(productId);
  if (!digest.test(signature)) throw blocked();
  const journal = read(storage), existing = journal.entries.find(entry => entry.actorId === actor && entry.variantId === target);
  if (existing) {
    if (existing.signature !== signature || existing.productId !== parent || existing.hold === 'conflict') throw new Error('Bu varyantın korunan fiyat işlemi farklı bilgiye bağlı veya inceleme gerektiriyor. Anahtar korunuyor; yeni işlem açılamaz.');
    return existing;
  }
  if (journal.entries.length >= 50) throw blocked();
  const pending: PricePending = { actorId: actor, variantId: target, productId: parent, signature, key: createKey(), hold: 'pending' };
  if (!priceUuid(pending.key)) throw blocked();
  journal.entries.push(pending); save(journal, storage);
  const saved = readPricePending(actor, target, storage);
  if (!saved || !same(saved, pending)) throw blocked();
  return saved;
}
export function holdPricePending(expected: PriceExpected, hold: PricePending['hold'], storage: StorageAccess = sessionStorage): PricePending {
  const journal = read(storage), entry = journal.entries.find(item => item.actorId === expected.actorId && item.variantId === expected.variantId);
  if (!entry || !same(entry, expected)) throw blocked();
  entry.hold = entry.hold === 'conflict' ? 'conflict' : hold;
  save(journal, storage);
  const saved = readPricePending(expected.actorId, expected.variantId, storage);
  if (!saved || !same(saved, expected) || saved.hold !== entry.hold) throw blocked();
  return saved;
}
export function completePricePending(expected: PriceExpected, storage: StorageAccess = sessionStorage) {
  const journal = read(storage), entry = journal.entries.find(item => item.actorId === expected.actorId && item.variantId === expected.variantId);
  if (!entry) return;
  if (!same(entry, expected)) throw blocked();
  journal.entries = journal.entries.filter(item => item !== entry); save(journal, storage);
  if (readPricePending(expected.actorId, expected.variantId, storage)) throw blocked();
}
