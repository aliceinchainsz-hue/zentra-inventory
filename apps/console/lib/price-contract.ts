import type { Product, Variant } from './domain';

export type PriceIntent = { priceCents: number; listPriceCents: number };
export type PriceBody = PriceIntent & { version: number };
export type PriceSnapshot = PriceIntent & { version: number; productVersion: number };
export type PriceResult = {
  ok: true; actorId: string; variantId: string; productId: string; idempotencyKey: string; changed: boolean;
  intent: PriceIntent; before: PriceSnapshot; after: PriceSnapshot; priceJobId: string | null;
};
export type PriceExpected = { actorId: string; variantId: string; productId: string; key: string; signature: string };
export type PriceAttempt = { state: 'unconfirmed'; actorId: string; variantId: string; idempotencyKey: string } |
  { state: 'committed'; actorId: string; variantId: string; idempotencyKey: string; result: PriceResult };
export type PriceSelection = { actorId: string; product: Product; variant: Variant; trigger: HTMLElement | null };
export const PRICE_MAX_CENTS = 100_000_000;
export const PRICE_MAX_VERSION = 2_147_483_647;

const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
export const priceUuid = (value: unknown): value is string => typeof value === 'string' && uuid.test(value);
export const canonicalPriceId = (value: string) => { if (!priceUuid(value)) throw new Error('Fiyat işlemi kimliği doğrulanamadı.'); return value.toLowerCase(); };
const canonicalId = (value: unknown) => priceUuid(value) && value === value.toLowerCase();
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const fields = (value: Record<string, unknown>, names: readonly string[]) => Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
const integer = (value: unknown, max: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= max;
const intent = (value: unknown): value is PriceIntent => record(value) && fields(value, ['priceCents', 'listPriceCents']) && integer(value.priceCents, PRICE_MAX_CENTS) && integer(value.listPriceCents, PRICE_MAX_CENTS) && value.listPriceCents >= value.priceCents;
const snapshot = (value: unknown): value is PriceSnapshot => record(value) && fields(value, ['priceCents', 'listPriceCents', 'version', 'productVersion']) && integer(value.priceCents, PRICE_MAX_CENTS) && integer(value.listPriceCents, PRICE_MAX_CENTS) && value.listPriceCents >= value.priceCents && integer(value.version, PRICE_MAX_VERSION) && integer(value.productVersion, PRICE_MAX_VERSION);
const failure = () => new Error('Fiyat işleminin yanıtı doğrulanamadı. Korunan işlem anahtarıyla kayıtlı sonucu kontrol edin.');

export function priceBody(priceCents: number, listPriceCents: number, version: number): PriceBody {
  if (!intent({ priceCents, listPriceCents }) || !integer(version, PRICE_MAX_VERSION)) throw new Error('Satış ve liste fiyatı 0,01–1.000.000,00 ₺ aralığında olmalı; liste fiyatı satış fiyatından düşük olamaz. Güncel sürüm gerekli.');
  return { priceCents, listPriceCents, version };
}
export function pricePath(variantId: string, attempt = false) { return `/variants/${canonicalPriceId(variantId)}/price${attempt ? '/attempt' : ''}`; }
export function priceScope(scope: unknown) {
  if (typeof scope !== 'string' || scope.length > 45) return false;
  const [actor, role, extra] = scope.split(':');
  return extra === undefined && canonicalId(actor) && (role === 'admin' || role === 'operator');
}
export async function priceSignature(actorId: string, variantId: string, value: PriceIntent) {
  if (!intent({ priceCents: value.priceCents, listPriceCents: value.listPriceCents })) throw failure();
  const canonical = { priceCents: value.priceCents, listPriceCents: value.listPriceCents };
  const bytes = new TextEncoder().encode(JSON.stringify([canonicalPriceId(actorId), 'PATCH', pricePath(variantId), canonical]));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Original immutable acknowledgement: a replay is independent of the current review version. */
export async function readPriceResult(value: unknown, expected: PriceExpected): Promise<PriceResult> {
  if (!record(value) || !fields(value, ['ok', 'actorId', 'variantId', 'productId', 'idempotencyKey', 'changed', 'intent', 'before', 'after', 'priceJobId']) || value.ok !== true ||
      !canonicalId(value.actorId) || value.actorId !== expected.actorId || !canonicalId(value.variantId) || value.variantId !== expected.variantId ||
      !canonicalId(value.productId) || value.productId !== expected.productId || !priceUuid(value.idempotencyKey) || value.idempotencyKey !== expected.key ||
      typeof value.changed !== 'boolean' || !intent(value.intent) || !snapshot(value.before) || !snapshot(value.after)) throw failure();
  const result = value as unknown as PriceResult, changed = result.before.priceCents !== result.intent.priceCents || result.before.listPriceCents !== result.intent.listPriceCents;
  if (result.changed !== changed || result.after.priceCents !== result.intent.priceCents || result.after.listPriceCents !== result.intent.listPriceCents ||
      result.after.version !== result.before.version + (changed ? 1 : 0) || result.after.productVersion !== result.before.productVersion + (changed ? 1 : 0) ||
      (changed ? !canonicalId(result.priceJobId) : result.priceJobId !== null) || await priceSignature(expected.actorId, expected.variantId, result.intent) !== expected.signature) throw failure();
  return result;
}

export async function readPriceAttempt(value: unknown, expected: PriceExpected): Promise<PriceAttempt> {
  if (!record(value) || (value.state !== 'committed' && value.state !== 'unconfirmed') ||
      !fields(value, value.state === 'committed' ? ['state', 'actorId', 'variantId', 'idempotencyKey', 'result'] : ['state', 'actorId', 'variantId', 'idempotencyKey']) ||
      !canonicalId(value.actorId) || value.actorId !== expected.actorId || !canonicalId(value.variantId) || value.variantId !== expected.variantId || !priceUuid(value.idempotencyKey) || value.idempotencyKey !== expected.key) throw failure();
  if (value.state === 'committed') await readPriceResult(value.result, expected);
  return value as unknown as PriceAttempt;
}

/** Select the exact parent and variant from the existing private product GET. */
export function readPriceReview(value: unknown, expected: Pick<PriceExpected, 'productId' | 'variantId'>): PriceSnapshot {
  if (!record(value) || value.id !== expected.productId || !canonicalId(value.id) || !integer(value.version, PRICE_MAX_VERSION) || !Array.isArray(value.variants)) throw new Error('Güncel ürün ve fiyat sürümü doğrulanamadı.');
  const selected = value.variants.filter(item => record(item) && item.id === expected.variantId);
  if (selected.length !== 1 || !record(selected[0]) || !canonicalId(selected[0].id)) throw new Error('Seçilen varyant bu ürünle doğrulanamadı.');
  const item = selected[0];
  const result = { priceCents: item.priceCents, listPriceCents: item.listPriceCents, version: item.version, productVersion: value.version };
  if (!snapshot(result)) throw new Error('Güncel fiyat bilgisi doğrulanamadı.');
  return result;
}
