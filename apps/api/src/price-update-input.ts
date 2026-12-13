import { z } from 'zod';

export const PRICE_INTEGER_MAX = 2_147_483_647;
export const PRICE_CENTS_MAX = 100_000_000;
const money = z.number().int().min(1).max(PRICE_CENTS_MAX);
const version = z.number().int().min(1).max(PRICE_INTEGER_MAX);
const canonicalId = z.string().uuid().refine(value => value === value.toLowerCase());
export const priceTargetId = z.string().uuid().transform(value => value.toLowerCase());
// Only entity IDs normalize. Operation keys, including their case, remain opaque.
export const priceOperationKey = (value: unknown) => z.string().uuid().parse(value);
export const priceUpdateSchema = z.object({ priceCents: money, listPriceCents: money, version }).strict()
  .refine(input => input.listPriceCents >= input.priceCents, 'Liste fiyatı satış fiyatından küçük olamaz.');
export type PriceInput = z.infer<typeof priceUpdateSchema>;
export type PriceIntent = { priceCents: number; listPriceCents: number };
export function priceIntent(input: PriceInput): PriceIntent {
  return { priceCents: input.priceCents, listPriceCents: input.listPriceCents };
}
// The existing idempotency helper orders these two ASCII keys canonically.
// Hash this exact JSON through db.hash; review version never enters the intent.
export function priceIntentJson(intent: PriceIntent): string {
  return JSON.stringify({ listPriceCents: intent.listPriceCents, priceCents: intent.priceCents });
}
const intentSchema = z.object({ priceCents: money, listPriceCents: money })
  .refine(input => input.listPriceCents >= input.priceCents);
const snapshotSchema = z.object({ priceCents: money, listPriceCents: money, version, productVersion: version })
  .refine(input => input.listPriceCents >= input.priceCents);
export type PriceSnapshot = z.infer<typeof snapshotSchema>;
const resultSchema = z.object({
  ok: z.literal(true), actorId: canonicalId, variantId: canonicalId, productId: canonicalId,
  idempotencyKey: z.string().uuid(), changed: z.boolean(), intent: intentSchema,
  before: snapshotSchema, after: snapshotSchema, priceJobId: canonicalId.nullable(),
  // INV-005: present only when the variant's Trendyol price is managed independently.
  trendyolPrice: z.literal('independent').optional(),
}).superRefine((result, context) => {
  const { before, after, intent } = result;
  const samePrices = before.priceCents === after.priceCents && before.listPriceCents === after.listPriceCents;
  const valid = after.priceCents === intent.priceCents && after.listPriceCents === intent.listPriceCents && (
    result.changed
      ? !samePrices && after.version === before.version + 1 && after.productVersion === before.productVersion + 1 && (result.trendyolPrice === 'independent' ? result.priceJobId === null : result.priceJobId !== null)
      : samePrices && after.version === before.version && after.productVersion === before.productVersion && result.priceJobId === null
  );
  if (!valid) context.addIssue({ code: 'custom', message: 'Özgün fiyat işlemi geçişi doğrulanamadı.' });
});
export type PriceResult = z.infer<typeof resultSchema>;
export type PriceAttemptResult =
  | { state: 'committed'; actorId: string; variantId: string; idempotencyKey: string; result: PriceResult }
  | { state: 'unconfirmed'; actorId: string; variantId: string; idempotencyKey: string };

// A recovery response has a fixed whitelist and must belong to this exact actor,
// target and opaque key. It is the original transition, never a current-stock DTO.
export function priceResultProjection(raw: unknown, actorId: string, variantId: string, key: string, expectedIntent?: PriceIntent): PriceResult | null {
  const parsed = resultSchema.safeParse(raw);
  if (!parsed.success) return null;
  const result = parsed.data;
  if (result.actorId !== actorId || result.variantId !== variantId || result.idempotencyKey !== key) return null;
  if (expectedIntent && (result.intent.priceCents !== expectedIntent.priceCents || result.intent.listPriceCents !== expectedIntent.listPriceCents)) return null;
  return result;
}
export function priceRecordedResultProjection(raw: unknown, actorId: string, variantId: string, key: string, requestHash: unknown, digest: (text: string) => string): PriceResult | null {
  const result = priceResultProjection(raw, actorId, variantId, key);
  if (!result || typeof requestHash !== 'string' || !/^[a-f0-9]{64}$/.test(requestHash)) return null;
  return digest(priceIntentJson(result.intent)) === requestHash ? result : null;
}
