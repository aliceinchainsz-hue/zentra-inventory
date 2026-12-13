import { z } from 'zod';
import { validCatalogImage } from './catalog-image.js';

export const PRODUCT_EDIT_INTEGER_MAX = 2_147_483_647;
// Submitted fields have the existing catalogue limits. The acknowledgement
// contains none of the omitted, potentially longer inherited database fields.
export const PRODUCT_EDIT_RESPONSE_BYTES_MAX = 512 * 1024;
const image = z.string().max(2048).refine(validCatalogImage, 'Kimlik bilgisi içermeyen geçerli HTTPS görsel adresi veya yerel /images/ dosyası gerekli.');
const editableFields = {
  name: z.string().trim().min(2).max(100).optional(),
  description: z.string().max(30000).optional(),
  brand: z.string().min(1).max(100).optional(),
  category: z.string().min(1).max(200).optional(),
  images: z.array(image).max(8).optional(),
};
export const productEditSchema = z.object({ ...editableFields, version: z.number().int().positive() }).strict();
export type ProductEditInput = z.infer<typeof productEditSchema>;
export type ProductEditIntent = Omit<ProductEditInput, 'version'>;
export const productEditTargetId = z.string().uuid().transform(value => value.toLowerCase());
// Operation keys are opaque; only entity UUIDs normalize.
export const productEditOperationKey = (value: unknown) => z.string().uuid().parse(value);
const intentKeys = ['brand', 'category', 'description', 'images', 'name'] as const;
export function productEditIntent(input: ProductEditInput): ProductEditIntent {
  const { version: _version, ...intent } = input;
  // JSON requests cannot contain undefined. Keep the same semantics for direct
  // service callers without converting omitted fields into current values.
  return Object.fromEntries(intentKeys.filter(key => intent[key] !== undefined).map(key => [key, intent[key]])) as ProductEditIntent;
}
// These five ASCII keys have this order in db.idempotent's canonical JSON.
// Version is deliberately absent; strings and image-array order stay exact.
export function productEditIntentJson(intent: ProductEditIntent): string {
  return JSON.stringify(Object.fromEntries(intentKeys.filter(key => intent[key] !== undefined).map(key => [key, intent[key]])));
}
const canonicalId = z.string().uuid().refine(value => value === value.toLowerCase());
const storedVersion = z.number().int().min(1).max(PRODUCT_EDIT_INTEGER_MAX);
const storedIntent = z.object({ ...editableFields,
  // A stored acknowledgement must already contain the parsed name. Do not
  // repair a malformed stored value by trimming it during recovery.
  name: z.string().min(2).max(100).refine(value => value === value.trim()).optional(),
}).strict();
const resultSchema = z.object({
  ok: z.literal(true), actorId: canonicalId, productId: canonicalId,
  idempotencyKey: z.string().uuid(), intent: storedIntent,
  beforeVersion: storedVersion, afterVersion: storedVersion,
  contentJobId: canonicalId.nullable(),
}).strict().refine(result => result.afterVersion === result.beforeVersion + 1, 'Özgün ürün düzenleme sürümü doğrulanamadı.');
export type ProductEditResult = z.infer<typeof resultSchema>;
export type ProductEditAttemptResult =
  | { state: 'committed'; actorId: string; productId: string; idempotencyKey: string; result: ProductEditResult }
  | { state: 'unconfirmed'; actorId: string; productId: string; idempotencyKey: string };

export function productEditResultProjection(raw: unknown, actorId: string, productId: string, key: string, expectedIntent?: ProductEditIntent): ProductEditResult | null {
  try {
    const json = JSON.stringify(raw);
    if (typeof json !== 'string' || Buffer.byteLength(json, 'utf8') > PRODUCT_EDIT_RESPONSE_BYTES_MAX) return null;
    const parsed = resultSchema.safeParse(raw);
    if (!parsed.success) return null;
    const result = parsed.data;
    if (result.actorId !== actorId || result.productId !== productId || result.idempotencyKey !== key) return null;
    if (expectedIntent !== undefined && productEditIntentJson(result.intent) !== productEditIntentJson(expectedIntent)) return null;
    return result;
  } catch { return null; }
}
export function productEditRecordedResultProjection(raw: unknown, actorId: string, productId: string, key: string, requestHash: unknown, digest: (text: string) => string): ProductEditResult | null {
  const result = productEditResultProjection(raw, actorId, productId, key);
  if (!result || typeof requestHash !== 'string' || !/^[a-f0-9]{64}$/.test(requestHash)) return null;
  return digest(productEditIntentJson(result.intent)) === requestHash ? result : null;
}
