import { z } from 'zod';

export const VARIANT_CORRECTION_INTEGER_MAX = 2_147_483_647;
export const VARIANT_CORRECTION_RESPONSE_BYTES_MAX = 512 * 1024;
const sku = z.string().min(1).max(100).refine(value => value.trim().length > 0, 'SKU boş olamaz.');
const barcode = z.string().min(1).max(40).regex(/^[\p{L}\p{N}._-]+$/u);
// Match createVariant's exact option limits, including empty/whitespace keys.
const options = z.record(z.string().max(40), z.string().max(100));
const version = z.number().int().min(1).max(VARIANT_CORRECTION_INTEGER_MAX);
const fields = { sku, barcode, options };
export const variantCorrectionSchema = z.object({ ...fields, version, productVersion: version }).strict();
export type VariantCorrectionInput = z.infer<typeof variantCorrectionSchema>;
export type VariantCorrectionIntent = Pick<VariantCorrectionInput, 'sku' | 'barcode' | 'options'>;
export const variantCorrectionTargetId = z.string().uuid().transform(value => value.toLowerCase());
export const variantCorrectionOperationKey = (value: unknown) => z.string().uuid().parse(value);
const optionOrder = ([a]: [string, string], [b]: [string, string]) => a.localeCompare(b) || (a < b ? -1 : a > b ? 1 : 0);
const orderedOptions = (value: Record<string, string>) => Object.fromEntries(Object.entries(value).sort(optionOrder));
export function variantCorrectionIntent(input: VariantCorrectionInput): VariantCorrectionIntent {
  // Give locale-equivalent distinct Unicode keys a stable tie order before the
  // generic idempotency helper runs. Preserve both exact keys and their values.
  return { sku: input.sku, barcode: input.barcode, options: orderedOptions(input.options) };
}
// db.idempotent keeps this incoming tie order in its stable localeCompare sort.
// JSONB may reorder keys; rebuilding a total order makes recovery hash stable.
export function variantCorrectionIntentJson(intent: VariantCorrectionIntent): string {
  return JSON.stringify({ barcode: intent.barcode,
    options: orderedOptions(intent.options), sku: intent.sku });
}
const canonicalId = z.string().uuid().refine(value => value === value.toLowerCase());
const intentSchema = z.object(fields).strict();
const snapshotSchema = z.object({ ...fields, version, productVersion: version }).strict();
export type VariantCorrectionSnapshot = z.infer<typeof snapshotSchema>;
const resultSchema = z.object({
  ok: z.literal(true), actorId: canonicalId, variantId: canonicalId, productId: canonicalId,
  idempotencyKey: z.string().uuid(), changed: z.boolean(), intent: intentSchema,
  before: snapshotSchema, after: snapshotSchema,
}).strict().superRefine((result, context) => {
  const sameIdentity = variantCorrectionIntentJson(result.before) === variantCorrectionIntentJson(result.after);
  const valid = variantCorrectionIntentJson(result.after) === variantCorrectionIntentJson(result.intent) && (
    result.changed
      ? !sameIdentity && result.after.version === result.before.version + 1 && result.after.productVersion === result.before.productVersion + 1
      : sameIdentity && result.after.version === result.before.version && result.after.productVersion === result.before.productVersion
  );
  if (!valid) context.addIssue({ code: 'custom', message: 'Özgün varyant düzeltme geçişi doğrulanamadı.' });
});
export type VariantCorrectionResult = z.infer<typeof resultSchema>;
const rejectionSchema = z.object({
  ok: z.literal(false), actorId: canonicalId, variantId: canonicalId, productId: canonicalId,
  idempotencyKey: z.string().uuid(), code: z.literal('VARIANT_CORRECTION_IDENTITY_CONFLICT'), intent: intentSchema,
}).strict();
export type VariantCorrectionRejection = z.infer<typeof rejectionSchema>;
export type VariantCorrectionAttemptResult =
  | { state: 'committed'; actorId: string; variantId: string; idempotencyKey: string; result: VariantCorrectionResult }
  | { state: 'rejected'; actorId: string; variantId: string; idempotencyKey: string; rejection: VariantCorrectionRejection }
  | { state: 'unconfirmed'; actorId: string; variantId: string; idempotencyKey: string };
export function variantCorrectionResultProjection(raw: unknown, actorId: string, variantId: string, key: string, expectedIntent?: VariantCorrectionIntent): VariantCorrectionResult | null {
  try {
    const json = JSON.stringify(raw);
    if (typeof json !== 'string' || Buffer.byteLength(json, 'utf8') > VARIANT_CORRECTION_RESPONSE_BYTES_MAX) return null;
    const parsed = resultSchema.safeParse(raw);
    if (!parsed.success) return null;
    const result = parsed.data;
    if (result.actorId !== actorId || result.variantId !== variantId || result.idempotencyKey !== key) return null;
    if (expectedIntent !== undefined && variantCorrectionIntentJson(result.intent) !== variantCorrectionIntentJson(expectedIntent)) return null;
    return result;
  } catch { return null; }
}
export function variantCorrectionRecordedResultProjection(raw: unknown, actorId: string, variantId: string, key: string, requestHash: unknown, digest: (text: string) => string): VariantCorrectionResult | null {
  const result = variantCorrectionResultProjection(raw, actorId, variantId, key);
  if (!result || typeof requestHash !== 'string' || !/^[a-f0-9]{64}$/.test(requestHash)) return null;
  return digest(variantCorrectionIntentJson(result.intent)) === requestHash ? result : null;
}
/** A durable rejection proves only that this exact key and intent cannot commit. */
export function variantCorrectionRejectionProjection(raw: unknown, actorId: string, variantId: string, key: string, expectedIntent?: VariantCorrectionIntent): VariantCorrectionRejection | null {
  try {
    const json = JSON.stringify(raw);
    if (typeof json !== 'string' || Buffer.byteLength(json, 'utf8') > VARIANT_CORRECTION_RESPONSE_BYTES_MAX) return null;
    const parsed = rejectionSchema.safeParse(raw);
    if (!parsed.success) return null;
    const rejection = parsed.data;
    if (rejection.actorId !== actorId || rejection.variantId !== variantId || rejection.idempotencyKey !== key) return null;
    if (expectedIntent !== undefined && variantCorrectionIntentJson(rejection.intent) !== variantCorrectionIntentJson(expectedIntent)) return null;
    return rejection;
  } catch { return null; }
}
export function variantCorrectionRecordedRejectionProjection(raw: unknown, actorId: string, variantId: string, key: string, requestHash: unknown, digest: (text: string) => string): VariantCorrectionRejection | null {
  const rejection = variantCorrectionRejectionProjection(raw, actorId, variantId, key);
  if (!rejection || typeof requestHash !== 'string' || !/^[a-f0-9]{64}$/.test(requestHash)) return null;
  return digest(variantCorrectionIntentJson(rejection.intent)) === requestHash ? rejection : null;
}
