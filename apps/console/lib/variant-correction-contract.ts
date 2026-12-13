export type VariantCorrectionIntent = { sku: string; barcode: string; options: Record<string, string> };
export type VariantCorrectionDraft = { sku: string; barcode: string; options: { key: string; value: string }[] };
export type VariantCorrectionSnapshot = VariantCorrectionIntent & { version: number; productVersion: number };
export type VariantCorrectionBody = VariantCorrectionIntent & { version: number; productVersion: number };
export type VariantCorrectionExpected = { actorId: string; variantId: string; productId: string; key: string; signature: string };
export type VariantCorrectionResult = { ok: true; actorId: string; variantId: string; productId: string; idempotencyKey: string; changed: boolean; intent: VariantCorrectionIntent; before: VariantCorrectionSnapshot; after: VariantCorrectionSnapshot };
export type VariantCorrectionRejection = { ok: false; actorId: string; variantId: string; productId: string; idempotencyKey: string; code: 'VARIANT_CORRECTION_IDENTITY_CONFLICT'; intent: VariantCorrectionIntent };
export type VariantCorrectionAttempt = { state: 'unconfirmed'; actorId: string; variantId: string; idempotencyKey: string } | { state: 'committed'; actorId: string; variantId: string; idempotencyKey: string; result: VariantCorrectionResult } | { state: 'rejected'; actorId: string; variantId: string; idempotencyKey: string; rejection: VariantCorrectionRejection };
export const VARIANT_CORRECTION_MAX_VERSION = 2_147_483_647;
export const VARIANT_CORRECTION_MAX_RESPONSE_BYTES = 512 * 1024;
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const digest = /^[a-f\d]{64}$/;
export const variantCorrectionUuid = (value: unknown): value is string => typeof value === 'string' && uuid.test(value);
export function canonicalVariantCorrectionId(value: string) { if (!variantCorrectionUuid(value)) throw failure(); return value.toLowerCase(); }
const canonicalId = (value: unknown): value is string => variantCorrectionUuid(value) && value === value.toLowerCase();
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const fields = (value: Record<string, unknown>, names: readonly string[]) => Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
const version = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= VARIANT_CORRECTION_MAX_VERSION;
const failure = () => new Error('Taslak varyant işlemi doğrulanamadı. Korunan işlemle kayıtlı sonucu kontrol edin.');
function budget(value: unknown) { try { const raw = JSON.stringify(value); return typeof raw === 'string' && new TextEncoder().encode(raw).byteLength <= VARIANT_CORRECTION_MAX_RESPONSE_BYTES; } catch { return false; } }

/** Exact existing variant input rules, including empty option keys and values. */
export function parseVariantCorrectionIntent(value: unknown): VariantCorrectionIntent {
  if (!record(value) || !fields(value, ['sku', 'barcode', 'options']) || typeof value.sku !== 'string' || !value.sku.trim() || value.sku.length > 100 ||
      typeof value.barcode !== 'string' || value.barcode.length > 40 || !/^[\p{L}\p{N}._-]+$/u.test(value.barcode) || !record(value.options)) throw failure();
  const entries: [string, string][] = [];
  for (const key of Object.keys(value.options).sort((a, b) => a.localeCompare(b) || (a < b ? -1 : a > b ? 1 : 0))) {
    const supplied = value.options[key]; if (key.length > 40 || typeof supplied !== 'string' || supplied.length > 100) throw failure();
    entries.push([key, supplied]);
  }
  return { barcode: value.barcode, options: Object.fromEntries(entries), sku: value.sku };
}
export function buildVariantCorrectionIntent(draft: VariantCorrectionDraft): VariantCorrectionIntent {
  if (!Array.isArray(draft.options)) throw failure();
  const entries: [string, string][] = [], seen = new Set<string>();
  for (const item of draft.options) {
    if (!record(item) || typeof item.key !== 'string' || typeof item.value !== 'string' || seen.has(item.key)) throw new Error('Her seçenek adı yalnız bir kez kullanılmalı.');
    seen.add(item.key); entries.push([item.key, item.value]);
  }
  return parseVariantCorrectionIntent({ sku: draft.sku, barcode: draft.barcode, options: Object.fromEntries(entries) });
}
export function variantCorrectionBody(intent: VariantCorrectionIntent, reviewedVersion: number, reviewedProductVersion: number): VariantCorrectionBody {
  if (!version(reviewedVersion) || !version(reviewedProductVersion)) throw failure();
  return { ...parseVariantCorrectionIntent(intent), version: reviewedVersion, productVersion: reviewedProductVersion };
}
export function variantCorrectionPath(variantId: string, attempt = false) { return `/variants/${canonicalVariantCorrectionId(variantId)}/catalog-correction${attempt ? '/attempt' : ''}`; }
export function variantCorrectionScope(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 45) return false;
  const [actor, role, extra] = value.split(':'); return extra === undefined && canonicalId(actor) && (role === 'admin' || role === 'operator');
}
export async function variantCorrectionSignature(actorId: string, variantId: string, intent: VariantCorrectionIntent) {
  const bytes = new TextEncoder().encode(JSON.stringify([canonicalVariantCorrectionId(actorId), 'PATCH', variantCorrectionPath(variantId), parseVariantCorrectionIntent(intent)]));
  const value = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(value), byte => byte.toString(16).padStart(2, '0')).join('');
}
const validExpected = (value: VariantCorrectionExpected) => canonicalId(value.actorId) && canonicalId(value.variantId) && canonicalId(value.productId) && variantCorrectionUuid(value.key) && typeof value.signature === 'string' && digest.test(value.signature);
function snapshot(value: unknown): VariantCorrectionSnapshot {
  if (!record(value) || !fields(value, ['sku', 'barcode', 'options', 'version', 'productVersion']) || !version(value.version) || !version(value.productVersion)) throw failure();
  return { ...parseVariantCorrectionIntent({ sku: value.sku, barcode: value.barcode, options: value.options }), version: value.version, productVersion: value.productVersion };
}
const sameIntent = (left: VariantCorrectionIntent, right: VariantCorrectionIntent) => JSON.stringify(parseVariantCorrectionIntent({ sku: left.sku, barcode: left.barcode, options: left.options })) === JSON.stringify(parseVariantCorrectionIntent({ sku: right.sku, barcode: right.barcode, options: right.options }));

/** Deep capture before asynchronous digest validation; original snapshots are the sole commit evidence. */
export async function readVariantCorrectionResult(value: unknown, expected: VariantCorrectionExpected): Promise<VariantCorrectionResult> {
  const bound = { ...expected };
  if (!validExpected(bound) || !budget(value) || !record(value) || !fields(value, ['ok', 'actorId', 'variantId', 'productId', 'idempotencyKey', 'changed', 'intent', 'before', 'after']) || value.ok !== true ||
      !canonicalId(value.actorId) || value.actorId !== bound.actorId || !canonicalId(value.variantId) || value.variantId !== bound.variantId || !canonicalId(value.productId) || value.productId !== bound.productId ||
      !variantCorrectionUuid(value.idempotencyKey) || value.idempotencyKey !== bound.key || typeof value.changed !== 'boolean') throw failure();
  const intent = parseVariantCorrectionIntent(value.intent), before = snapshot(value.before), after = snapshot(value.after), changed = !sameIntent(before, intent);
  if (value.changed !== changed || !sameIntent(after, intent) || after.version !== before.version + (changed ? 1 : 0) || after.productVersion !== before.productVersion + (changed ? 1 : 0)) throw failure();
  const result: VariantCorrectionResult = { ok: true, actorId: value.actorId, variantId: value.variantId, productId: value.productId, idempotencyKey: value.idempotencyKey, changed, intent, before, after };
  if (await variantCorrectionSignature(bound.actorId, bound.variantId, intent) !== bound.signature) throw failure();
  return result;
}
/** Only an exact durable identity rejection can authorize retirement; a 409 or unconfirmed GET cannot. */
export async function readVariantCorrectionRejection(value: unknown, expected: VariantCorrectionExpected): Promise<VariantCorrectionRejection> {
  const bound = { ...expected };
  if (!validExpected(bound) || !budget(value) || !record(value) || !fields(value, ['ok', 'actorId', 'variantId', 'productId', 'idempotencyKey', 'code', 'intent']) || value.ok !== false ||
      !canonicalId(value.actorId) || value.actorId !== bound.actorId || !canonicalId(value.variantId) || value.variantId !== bound.variantId || !canonicalId(value.productId) || value.productId !== bound.productId ||
      !variantCorrectionUuid(value.idempotencyKey) || value.idempotencyKey !== bound.key || value.code !== 'VARIANT_CORRECTION_IDENTITY_CONFLICT') throw failure();
  const intent = parseVariantCorrectionIntent(value.intent);
  const rejection: VariantCorrectionRejection = { ok: false, actorId: value.actorId, variantId: value.variantId, productId: value.productId, idempotencyKey: value.idempotencyKey, code: value.code, intent };
  if (await variantCorrectionSignature(bound.actorId, bound.variantId, intent) !== bound.signature) throw failure();
  return rejection;
}
export async function readVariantCorrectionAttempt(value: unknown, expected: VariantCorrectionExpected): Promise<VariantCorrectionAttempt> {
  const bound = { ...expected };
  if (!validExpected(bound) || !budget(value) || !record(value) || (value.state !== 'committed' && value.state !== 'unconfirmed' && value.state !== 'rejected') ||
      !fields(value, value.state === 'committed' ? ['state', 'actorId', 'variantId', 'idempotencyKey', 'result'] : value.state === 'rejected' ? ['state', 'actorId', 'variantId', 'idempotencyKey', 'rejection'] : ['state', 'actorId', 'variantId', 'idempotencyKey']) ||
      !canonicalId(value.actorId) || value.actorId !== bound.actorId || !canonicalId(value.variantId) || value.variantId !== bound.variantId || !variantCorrectionUuid(value.idempotencyKey) || value.idempotencyKey !== bound.key) throw failure();
  const base = { actorId: value.actorId, variantId: value.variantId, idempotencyKey: value.idempotencyKey };
  if (value.state === 'committed') return { state: 'committed', ...base, result: await readVariantCorrectionResult(value.result, bound) };
  if (value.state === 'rejected') return { state: 'rejected', ...base, rejection: await readVariantCorrectionRejection(value.rejection, bound) };
  return { state: 'unconfirmed', ...base };
}

/** Current catalog GET supplies review versions only; it cannot prove an earlier correction. */
export function readVariantCorrectionReview(value: unknown, expected: Pick<VariantCorrectionExpected, 'productId' | 'variantId'>): VariantCorrectionSnapshot {
  if (!budget(value) || !record(value) || !canonicalId(value.id) || value.id !== expected.productId || !version(value.version) || !Array.isArray(value.variants)) throw failure();
  const selected = value.variants.filter(item => record(item) && item.id === expected.variantId);
  if (selected.length !== 1 || !record(selected[0]) || !canonicalId(selected[0].id)) throw failure();
  const item = selected[0]; return snapshot({ sku: item.sku, barcode: item.barcode, options: item.options, version: item.version, productVersion: value.version });
}
