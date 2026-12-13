import { bulkChangeFields, bulkProductIds, bulkUuid, type BulkChangeField, type BulkExpected } from './product-bulk-contract.ts';

export type ProductBulkPending = BulkExpected & { format: 'zentra-product-bulk-edit-pending-v1'; signature: string; expiresAt: string; productIds: string[]; changeFields: BulkChangeField[]; hold: 'pending' | 'review' | 'conflict' | 'expired' | 'invalidated' };
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const message = () => new Error('Korunan toplu işlem kaydı güvenle okunamadı veya saklanamadı. Yeni gönderim yapılmadı.');
export function productBulkJournalKey(companyId: string, actorId: string) { if (!bulkUuid(companyId) || !bulkUuid(actorId)) throw message(); return `zentra.product-bulk-edit.pending.v1:${companyId}:${actorId}`; }
function checked(value: unknown, companyId: string, actorId: string): ProductBulkPending {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw message();
  const item = value as Record<string, unknown>, names = ['format', 'actorId', 'companyId', 'key', 'signature', 'reviewToken', 'expiresAt', 'productIds', 'productCount', 'variantCount', 'changeFields', 'hold'];
  if (Object.keys(item).length !== names.length || !names.every(name => Object.hasOwn(item, name)) || item.format !== 'zentra-product-bulk-edit-pending-v1' || item.actorId !== actorId || item.companyId !== companyId || !bulkUuid(item.key) || !bulkUuid(item.reviewToken) || typeof item.signature !== 'string' || !/^[a-f\d]{64}$/.test(item.signature) || typeof item.expiresAt !== 'string' || item.expiresAt.length > 40 || !Number.isFinite(Date.parse(item.expiresAt)) || !Array.isArray(item.changeFields) || !item.changeFields.length || new Set(item.changeFields).size !== item.changeFields.length || !item.changeFields.every(name => bulkChangeFields.includes(name)) || !['pending', 'review', 'conflict', 'expired', 'invalidated'].includes(String(item.hold))) throw message();
  const ids = bulkProductIds(item.productIds);
  if (JSON.stringify(ids) !== JSON.stringify(item.productIds) || item.productCount !== ids.length || typeof item.variantCount !== 'number' || !Number.isSafeInteger(item.variantCount) || item.variantCount < ids.length || item.variantCount > ids.length * 200) throw message();
  return { format: 'zentra-product-bulk-edit-pending-v1', companyId, actorId, key: item.key, signature: item.signature, reviewToken: item.reviewToken, expiresAt: item.expiresAt, productIds: ids, productCount: ids.length, variantCount: item.variantCount, changeFields: item.changeFields as BulkChangeField[], hold: item.hold as ProductBulkPending['hold'] };
}
export function readProductBulkPending(companyId: string, actorId: string, store: Store = sessionStorage): ProductBulkPending | null {
  try { const raw = store.getItem(productBulkJournalKey(companyId, actorId)); if (raw === null) return null; if (raw.length > 64 * 1024) throw message(); return checked(JSON.parse(raw), companyId, actorId); } catch { throw message(); }
}
const same = (a: ProductBulkPending | null, b: ProductBulkPending) => !!a && a.key === b.key && a.reviewToken === b.reviewToken && a.signature === b.signature && JSON.stringify(a.productIds) === JSON.stringify(b.productIds) && a.actorId === b.actorId && a.companyId === b.companyId && a.expiresAt === b.expiresAt && a.productCount === b.productCount && a.variantCount === b.variantCount && JSON.stringify(a.changeFields) === JSON.stringify(b.changeFields);
export function claimProductBulkPending(input: Omit<ProductBulkPending, 'format' | 'key' | 'hold'>, store: Store = sessionStorage): ProductBulkPending {
  const existing = readProductBulkPending(input.companyId, input.actorId, store);
  if (existing) throw new Error('Önce korunan toplu işlemin kayıtlı sonucunu kontrol edin. Yeni işlem anahtarı oluşturulmadı.');
  const next = checked({ ...input, format: 'zentra-product-bulk-edit-pending-v1', key: crypto.randomUUID(), hold: 'pending' }, input.companyId, input.actorId);
  try { store.setItem(productBulkJournalKey(input.companyId, input.actorId), JSON.stringify(next)); if (!same(readProductBulkPending(input.companyId, input.actorId, store), next)) throw message(); } catch { throw message(); }
  return next;
}
export function holdProductBulkPending(expected: ProductBulkPending, hold: ProductBulkPending['hold'], store: Store = sessionStorage): ProductBulkPending {
  const actual = readProductBulkPending(expected.companyId, expected.actorId, store); if (!same(actual, expected)) throw message();
  const next = { ...actual!, hold }; try { store.setItem(productBulkJournalKey(expected.companyId, expected.actorId), JSON.stringify(next)); if (!same(readProductBulkPending(expected.companyId, expected.actorId, store), next)) throw message(); } catch { throw message(); } return next;
}
export function completeProductBulkPending(expected: ProductBulkPending, store: Store = sessionStorage) {
  if (!same(readProductBulkPending(expected.companyId, expected.actorId, store), expected)) throw message();
  try { store.removeItem(productBulkJournalKey(expected.companyId, expected.actorId)); if (readProductBulkPending(expected.companyId, expected.actorId, store) !== null) throw message(); } catch { throw message(); }
}
