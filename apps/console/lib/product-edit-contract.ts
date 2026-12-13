export type ProductEditIntent = { name?: string; description?: string; brand?: string; category?: string; images?: string[] };
export type ProductEditBody = ProductEditIntent & { version: number };
export type ProductEditExpected = { actorId: string; productId: string; key: string; signature: string };
export type ProductEditResult = { ok: true; actorId: string; productId: string; idempotencyKey: string; intent: ProductEditIntent; beforeVersion: number; afterVersion: number; contentJobId: string | null };
export type ProductEditAttempt = { state: 'unconfirmed'; actorId: string; productId: string; idempotencyKey: string } | { state: 'committed'; actorId: string; productId: string; idempotencyKey: string; result: ProductEditResult };
export type ProductEditReview = { productId: string; name: string; description: string; brand: string; category: string; images: string[]; modelCode: string; version: number };
export type ProductEditDraft = { name: string; description: string; brand: string; category: string; images: string };
export const PRODUCT_EDIT_MAX_VERSION = 2_147_483_647;
export const PRODUCT_EDIT_MAX_RESPONSE_BYTES = 512 * 1024;
const intentKeys = ['brand', 'category', 'description', 'images', 'name'] as const;
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const digest = /^[a-f\d]{64}$/;
export const productEditUuid = (value: unknown): value is string => typeof value === 'string' && uuid.test(value);
export function canonicalProductEditId(value: string) { if (!productEditUuid(value)) throw new Error('Ürün düzenleme kimliği doğrulanamadı.'); return value.toLowerCase(); }
const canonicalId = (value: unknown): value is string => productEditUuid(value) && value === value.toLowerCase();
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const fields = (value: Record<string, unknown>, names: readonly string[]) => Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
const version = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= PRODUCT_EDIT_MAX_VERSION;
const failure = () => new Error('Ürün düzenleme yanıtı doğrulanamadı. Korunan işlem anahtarıyla kayıtlı sonucu kontrol edin.');

/** Existing catalogue image policy, without rewriting opaque URLs. */
function image(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048 || value.trim() !== value || [...value].some(character => {
    const n = character.codePointAt(0)!; return n <= 31 || n === 127 || n >= 0x202a && n <= 0x202e || n >= 0x2066 && n <= 0x2069;
  })) return false;
  if (/^\/images\/[a-zA-Z0-9._/-]+$/.test(value) && !value.includes('..')) return true;
  if (!/^https:\/\//i.test(value) || value.includes('\\')) return false;
  try { const url = new URL(value); return url.protocol === 'https:' && !!url.hostname && !url.username && !url.password; } catch { return false; }
}

/** Parsed supplied fields only. Only the name is normalized by the server. */
export function parseProductEditIntent(value: unknown, stored = false): ProductEditIntent {
  if (!record(value) || Object.keys(value).some(key => !intentKeys.includes(key as typeof intentKeys[number]))) throw failure();
  const result: ProductEditIntent = {};
  for (const key of intentKeys) {
    if (!Object.hasOwn(value, key) || value[key] === undefined && !stored) continue;
    const supplied = value[key];
    if (key === 'images') {
      if (!Array.isArray(supplied) || supplied.length > 8 || [...supplied].some(item => !image(item))) throw failure();
      result.images = [...supplied] as string[]; continue;
    }
    if (typeof supplied !== 'string') throw failure();
    const parsed = key === 'name' ? supplied.trim() : supplied;
    const max = key === 'description' ? 30000 : key === 'category' ? 200 : 100;
    if (parsed.length > max || key === 'name' && (parsed.length < 2 || stored && parsed !== supplied) || (key === 'brand' || key === 'category') && parsed.length < 1) throw failure();
    result[key] = parsed;
  }
  return result;
}

export function buildProductEditIntent(draft: ProductEditDraft): ProductEditIntent {
  if (typeof draft.name !== 'string' || typeof draft.description !== 'string' || typeof draft.brand !== 'string' || typeof draft.category !== 'string' || typeof draft.images !== 'string') throw failure();
  return parseProductEditIntent({ name: draft.name.trim(), description: draft.description.trim(), brand: draft.brand.trim(), category: draft.category.trim(), images: draft.images.split('\n').map(value => value.trim()).filter(Boolean) });
}
export function productEditBody(intent: ProductEditIntent, reviewedVersion: number): ProductEditBody {
  if (!version(reviewedVersion)) throw new Error('Güncel ürün sürümü doğrulanamadı.');
  return { ...parseProductEditIntent(intent), version: reviewedVersion };
}
export function productEditPath(productId: string, attempt = false) { return `/products/${canonicalProductEditId(productId)}${attempt ? '/edit/attempt' : ''}`; }
export function productEditScope(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 45) return false;
  const [actor, role, extra] = value.split(':'); return extra === undefined && canonicalId(actor) && (role === 'admin' || role === 'operator');
}
export async function productEditSignature(actorId: string, productId: string, intent: ProductEditIntent) {
  const parsed = parseProductEditIntent(intent);
  const bytes = new TextEncoder().encode(JSON.stringify([canonicalProductEditId(actorId), 'PATCH', productEditPath(productId), parsed]));
  const result = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(result), byte => byte.toString(16).padStart(2, '0')).join('');
}
function validExpected(value: ProductEditExpected) { return canonicalId(value.actorId) && canonicalId(value.productId) && productEditUuid(value.key) && typeof value.signature === 'string' && digest.test(value.signature); }
function budget(value: unknown) { try { const text = JSON.stringify(value); return typeof text === 'string' && new TextEncoder().encode(text).byteLength <= PRODUCT_EDIT_MAX_RESPONSE_BYTES; } catch { return false; } }

/** Validate the immutable original snapshot, never the latest product revision. */
export async function readProductEditResult(value: unknown, expected: ProductEditExpected): Promise<ProductEditResult> {
  const bound = { ...expected };
  if (!validExpected(bound) || !budget(value) || !record(value) || !fields(value, ['ok', 'actorId', 'productId', 'idempotencyKey', 'intent', 'beforeVersion', 'afterVersion', 'contentJobId']) || value.ok !== true ||
      !canonicalId(value.actorId) || value.actorId !== bound.actorId || !canonicalId(value.productId) || value.productId !== bound.productId || !productEditUuid(value.idempotencyKey) || value.idempotencyKey !== bound.key ||
      !version(value.beforeVersion) || !version(value.afterVersion) || value.afterVersion !== value.beforeVersion + 1 || !(value.contentJobId === null || canonicalId(value.contentJobId))) throw failure();
  const intent = parseProductEditIntent(value.intent, true);
  const result: ProductEditResult = { ok: true, actorId: value.actorId, productId: value.productId, idempotencyKey: value.idempotencyKey, intent, beforeVersion: value.beforeVersion, afterVersion: value.afterVersion, contentJobId: value.contentJobId };
  if (await productEditSignature(bound.actorId, bound.productId, intent) !== bound.signature) throw failure();
  return result;
}
export async function readProductEditAttempt(value: unknown, expected: ProductEditExpected): Promise<ProductEditAttempt> {
  const bound = { ...expected };
  if (!validExpected(bound) || !budget(value) || !record(value) || (value.state !== 'committed' && value.state !== 'unconfirmed') || !fields(value, value.state === 'committed' ? ['state', 'actorId', 'productId', 'idempotencyKey', 'result'] : ['state', 'actorId', 'productId', 'idempotencyKey']) ||
      !canonicalId(value.actorId) || value.actorId !== bound.actorId || !canonicalId(value.productId) || value.productId !== bound.productId || !productEditUuid(value.idempotencyKey) || value.idempotencyKey !== bound.key) throw failure();
  const base = { actorId: value.actorId, productId: value.productId, idempotencyKey: value.idempotencyKey };
  if (value.state === 'committed') return { state: 'committed', ...base, result: await readProductEditResult(value.result, bound) };
  return { state: 'unconfirmed', ...base };
}

/** Current GET is review metadata only, never evidence of an earlier commit. */
export function readProductEditReview(value: unknown, productId: string): ProductEditReview {
  const target = canonicalProductEditId(productId);
  if (!record(value) || !canonicalId(value.id) || value.id !== target || !version(value.version) || typeof value.modelCode !== 'string' || value.modelCode.length < 1 || value.modelCode.length > 40 ||
      !['name', 'description', 'brand', 'category', 'images'].every(key => Object.hasOwn(value, key))) throw new Error('Güncel ürün bilgileri ve sürümü doğrulanamadı.');
  const intent = parseProductEditIntent({ name: value.name, description: value.description, brand: value.brand, category: value.category, images: value.images }, true);
  return { productId: target, name: intent.name!, description: intent.description!, brand: intent.brand!, category: intent.category!, images: intent.images!, modelCode: value.modelCode, version: value.version };
}
