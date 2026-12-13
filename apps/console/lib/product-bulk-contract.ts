import { toCents } from './domain.ts';

export const bulkChangeFields = ['category', 'webPriceCents', 'webListPriceCents', 'trendyolPriceCents', 'trendyolListPriceCents'] as const;
export type BulkChangeField = typeof bulkChangeFields[number];
export type BulkChanges = { category?: string; webPriceCents?: number; webListPriceCents?: number; trendyolPriceCents?: number; trendyolListPriceCents?: number };
export type BulkDraft = { enabled: Record<BulkChangeField, boolean>; category: string; webPriceCents: string; webListPriceCents: string; trendyolPriceCents: string; trendyolListPriceCents: string };
export type BulkPrices = { webPriceCents: number; webListPriceCents: number; trendyolPriceCents: number; trendyolListPriceCents: number };
export type BulkReviewVariant = { id: string; sku: string; barcode: string; version: number; before: BulkPrices; after: BulkPrices };
export type BulkReviewProduct = { id: string; name: string; modelCode: string; version: number; category: string; beforeCategory: string; variants: BulkReviewVariant[] };
export type BulkReview = { reviewToken: string; expiresAt: string; count: number; changes: BulkChanges; items: BulkReviewProduct[] };
export type BulkExpected = { actorId: string; companyId: string; key: string; reviewToken: string; productCount: number; variantCount: number };
export type BulkResult = { operationId: string; actorId: string; companyId: string; idempotencyKey: string; reviewToken: string; updatedProducts: number; updatedVariants: number; channelJobsQueued: number };
export type BulkAttempt = { state: 'unconfirmed'; actorId: string; companyId: string; idempotencyKey: string } | { state: 'committed'; actorId: string; companyId: string; idempotencyKey: string; result: BulkResult };
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
export const bulkUuid = (value: unknown): value is string => typeof value === 'string' && uuid.test(value);
const integer = (value: unknown, maximum: number, minimum = 0): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum;
const safeText = (value: unknown, maximum: number, minimum = 1): value is string => typeof value === 'string' && value.length >= minimum && value.length <= maximum && ![...value].some(character => { const n = character.codePointAt(0)!; return n <= 31 || n === 127 || n >= 0x202a && n <= 0x202e || n >= 0x2066 && n <= 0x2069; });
const failure = () => new Error('Toplu düzenleme yanıtı doğrulanamadı. Korunan işlemle kayıtlı sonucu kontrol edin.');
export function bulkProductIds(value: unknown, allowEmpty = false): string[] {
  if (!Array.isArray(value) || value.length < (allowEmpty ? 0 : 1) || value.length > 500 || !value.every(bulkUuid) || new Set(value).size !== value.length) throw new Error('Yalnız açıkça seçilmiş en fazla 500 farklı ürün düzenlenebilir.');
  return [...value].sort();
}
export function emptyBulkDraft(): BulkDraft { return { enabled: { category: false, webPriceCents: false, webListPriceCents: false, trendyolPriceCents: false, trendyolListPriceCents: false }, category: '', webPriceCents: '', webListPriceCents: '', trendyolPriceCents: '', trendyolListPriceCents: '' }; }
export function parseBulkChanges(value: unknown): BulkChanges {
  if (!record(value) || !Object.keys(value).length || Object.keys(value).some(key => !bulkChangeFields.includes(key as BulkChangeField))) throw new Error('Değiştirilecek en az bir alan seçin.');
  const changes: BulkChanges = {};
  if (Object.hasOwn(value, 'category')) { if (!safeText(value.category, 200) || value.category.trim() !== value.category) throw new Error('Geçerli bir kategori girin.'); changes.category = value.category; }
  for (const field of bulkChangeFields.filter(field => field !== 'category')) if (Object.hasOwn(value, field)) { if (!integer(value[field], 100_000_000, 1)) throw new Error('Fiyat sıfırdan büyük ve en fazla 1.000.000 TL olmalı.'); changes[field] = value[field]; }
  if (changes.webPriceCents !== undefined && changes.webListPriceCents !== undefined && changes.webListPriceCents < changes.webPriceCents || changes.trendyolPriceCents !== undefined && changes.trendyolListPriceCents !== undefined && changes.trendyolListPriceCents < changes.trendyolPriceCents) throw new Error('Liste fiyatı satış fiyatından küçük olamaz.');
  return changes;
}
export function buildBulkChanges(draft: BulkDraft, permissions: { canEditCatalog: boolean; canEditPrice: boolean }): BulkChanges {
  const result: Record<string, string | number> = {};
  for (const field of bulkChangeFields) if (draft.enabled[field]) {
    if (field === 'category') { if (!permissions.canEditCatalog) throw new Error('Kategori değiştirme yetkisi gerekli.'); result.category = draft.category.trim(); }
    else { if (!permissions.canEditPrice) throw new Error('Fiyat değiştirme yetkisi gerekli.'); result[field] = toCents(draft[field]); }
  }
  return parseBulkChanges(result);
}
export async function bulkIntentSignature(companyId: string, actorId: string, productIds: string[], changes: BulkChanges) {
  if (!bulkUuid(companyId) || !bulkUuid(actorId)) throw failure();
  const canonical = { actorId, companyId, productIds: bulkProductIds(productIds), changes: Object.fromEntries(Object.entries(parseBulkChanges(changes)).sort(([a], [b]) => a.localeCompare(b))) };
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(canonical)))), byte => byte.toString(16).padStart(2, '0')).join('');
}
function prices(value: unknown): BulkPrices {
  const names = bulkChangeFields.filter(name => name !== 'category');
  if (!record(value) || Object.keys(value).length !== 4 || !names.every(name => Object.hasOwn(value, name) && integer(value[name], 100_000_000, 1)) || Number(value.webListPriceCents) < Number(value.webPriceCents) || Number(value.trendyolListPriceCents) < Number(value.trendyolPriceCents)) throw failure();
  return Object.fromEntries(names.map(name => [name, value[name]])) as BulkPrices;
}
export function readBulkReview(value: unknown, selectedIds: string[], requested: BulkChanges): BulkReview {
  const ids = bulkProductIds(selectedIds), changes = parseBulkChanges(requested);
  if (!record(value) || !bulkUuid(value.reviewToken) || typeof value.expiresAt !== 'string' || value.expiresAt.length > 40 || !Number.isFinite(Date.parse(value.expiresAt)) || value.count !== ids.length || !Array.isArray(value.items) || value.items.length !== ids.length || JSON.stringify(parseBulkChanges(value.changes)) !== JSON.stringify(changes)) throw failure();
  const seen = new Set<string>(), variants = new Set<string>();
  const items = value.items.map(raw => {
    if (!record(raw) || !bulkUuid(raw.id) || !ids.includes(raw.id) || seen.has(raw.id) || !safeText(raw.name, 100, 2) || !safeText(raw.modelCode, 40) || !integer(raw.version, 2_147_483_647, 1) || !safeText(raw.beforeCategory, 200) || !safeText(raw.category, 200) || raw.category !== (changes.category ?? raw.beforeCategory) || !Array.isArray(raw.variants) || raw.variants.length < 1 || raw.variants.length > 200) throw failure();
    seen.add(raw.id);
    const rows = raw.variants.map(row => {
      if (!record(row) || !bulkUuid(row.id) || variants.has(row.id) || !safeText(row.sku, 100) || !safeText(row.barcode, 40) || !integer(row.version, 2_147_483_647, 1)) throw failure();
      variants.add(row.id); const before = prices(row.before), after = prices(row.after);
      for (const field of bulkChangeFields.filter(field => field !== 'category')) if (after[field] !== (changes[field] ?? before[field])) throw failure();
      return { id: row.id, sku: row.sku, barcode: row.barcode, version: row.version, before, after };
    });
    return { id: raw.id, name: raw.name, modelCode: raw.modelCode, version: raw.version, category: raw.category, beforeCategory: raw.beforeCategory, variants: rows };
  });
  return { reviewToken: value.reviewToken, expiresAt: value.expiresAt, count: value.count, changes, items };
}
export function readBulkResult(value: unknown, expected: BulkExpected): BulkResult {
  if (!record(value) || !bulkUuid(value.operationId) || value.actorId !== expected.actorId || value.companyId !== expected.companyId || value.idempotencyKey !== expected.key || value.reviewToken !== expected.reviewToken || !integer(value.updatedProducts, expected.productCount) || !integer(value.updatedVariants, expected.variantCount) || !integer(value.channelJobsQueued, expected.variantCount + expected.productCount)) throw failure();
  return { operationId: value.operationId, actorId: expected.actorId, companyId: expected.companyId, idempotencyKey: expected.key, reviewToken: expected.reviewToken, updatedProducts: value.updatedProducts, updatedVariants: value.updatedVariants, channelJobsQueued: value.channelJobsQueued };
}
export function readBulkAttempt(value: unknown, expected: BulkExpected): BulkAttempt {
  if (!record(value) || value.actorId !== expected.actorId || value.companyId !== expected.companyId || value.idempotencyKey !== expected.key || !['committed', 'unconfirmed'].includes(String(value.state))) throw failure();
  if (value.state === 'unconfirmed') { if (Object.hasOwn(value, 'result')) throw failure(); return { state: 'unconfirmed', actorId: expected.actorId, companyId: expected.companyId, idempotencyKey: expected.key }; }
  return { state: 'committed', actorId: expected.actorId, companyId: expected.companyId, idempotencyKey: expected.key, result: readBulkResult(value.result, expected) };
}
