import { createHash } from 'node:crypto';
import { z } from 'zod';

export const RECEIPT_MAX_LINES = 30;
export const RECEIPT_MAX_QUANTITY = 1_000_000;
export const POSTGRES_INTEGER_MAX = 2_147_483_647;
const entityId = z.string().uuid().transform(value => value.toLowerCase());
const integerVersion = z.number().int().positive().max(POSTGRES_INTEGER_MAX);
const digest = z.string().regex(/^[a-f0-9]{64}$/);

export const receiptInputSchema = z.object({
  reason: z.string().trim().min(5).max(500),
  lines: z.array(z.object({
    variantId: entityId,
    quantity: z.number().int().min(1).max(RECEIPT_MAX_QUANTITY),
    inventoryVersion: integerVersion,
    reviewToken: digest,
  }).strict()).min(1).max(RECEIPT_MAX_LINES),
}).strict().superRefine((input, context) => {
  const ids = new Set<string>();
  for (const [index, line] of input.lines.entries()) {
    if (ids.has(line.variantId)) context.addIssue({ code: 'custom', path: ['lines', index, 'variantId'], message: 'Aynı varyant bir mal kabulünde yalnız bir kez yer alabilir.' });
    ids.add(line.variantId);
  }
});
export type ReceiptInput = z.infer<typeof receiptInputSchema>;
export type ReceiptIntent = { reason: string; lines: Array<{ variantId: string; quantity: number }> };
export type ReceiptIssueSummary = { count: number; kinds: string[] };
export type ReceiptOpenIssue = { id: string; kind: string; reference: string; detail: string };
export type ReceiptLookupItem = {
  variantId: string; productId: string; productName: string; productStatus: string;
  sku: string; barcode: string; options: Record<string, string>;
  balance: number; reserved: number; allocated: number; safety: number;
  suspended: boolean; available: number; inventoryVersion: number;
  openIssues: ReceiptIssueSummary; reviewToken: string;
};
export type ReceiptLineResult = {
  variantId: string; productId: string; productName: string;
  sku: string; barcode: string; options: Record<string, string>;
  quantity: number; movementId: string; balanceBefore: number; balanceAfter: number;
  reserved: number; allocated: number; safety: number;
  suspendedBefore: boolean; suspended: boolean; available: number;
  inventoryVersionBefore: number; inventoryVersion: number;
  openIssuesBefore: ReceiptIssueSummary; openIssues: ReceiptIssueSummary;
};
export type ReceiptResult = {
  receiptId: string; actorId: string; idempotencyKey: string; intentHash: string;
  intent: ReceiptIntent; createdAt: string; totalQuantity: number; lines: ReceiptLineResult[];
};
export type ReceiptAttemptResult =
  | { state: 'committed'; actorId: string; idempotencyKey: string; result: ReceiptResult }
  | { state: 'unconfirmed'; actorId: string; idempotencyKey: string };

/** Historical +1 receipts stay immutable. A current writer may advance twice
 * only when its physical receipt also starts a new, evidenced suspension. */
export function receiptVersionTransitionMatches(line: Pick<ReceiptLineResult, 'inventoryVersionBefore' | 'inventoryVersion' | 'suspendedBefore' | 'suspended' | 'balanceAfter' | 'reserved' | 'allocated' | 'safety' | 'openIssuesBefore' | 'openIssues'>): boolean {
  if (line.inventoryVersion === line.inventoryVersionBefore + 1) return true;
  return line.inventoryVersion === line.inventoryVersionBefore + 2 && line.suspendedBefore === false && line.suspended === true &&
    line.balanceAfter < line.reserved + line.allocated + line.safety && line.openIssues.count === line.openIssuesBefore.count + 1 && line.openIssues.kinds.includes('count_shortfall');
}

export const receiptLookupSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('sku'), value: z.string().min(1).max(100) }).strict(),
  z.object({ kind: z.literal('barcode'), value: z.string().min(1).max(40) }).strict(),
  z.object({ kind: z.literal('id'), value: entityId }).strict(),
]);
// Operation keys remain opaque, including their case. Only entity UUIDs normalize.
export const receiptOperationKey = (value: unknown) => z.string().uuid().parse(value);
const compareIds = (a: { variantId: string }, b: { variantId: string }) => a.variantId < b.variantId ? -1 : a.variantId > b.variantId ? 1 : 0;
export const sortedReceiptLines = (input: ReceiptInput) => [...input.lines].sort(compareIds);
export function receiptIntent(input: ReceiptInput): ReceiptIntent {
  return { reason: input.reason, lines: sortedReceiptLines(input).map(({ variantId, quantity }) => ({ variantId, quantity })) };
}
export function canonicalReceiptValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalReceiptValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, canonicalReceiptValue(item)]));
  return value;
}
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(canonicalReceiptValue(value))).digest('hex');
export function receiptIntentSignature(actorId: string, intent: ReceiptIntent) {
  return sha([entityId.parse(actorId), 'POST', '/inventory/receipts', intent]);
}
export function receiptIssueSummary(issues: ReceiptOpenIssue[]): ReceiptIssueSummary {
  return { count: issues.length, kinds: [...new Set(issues.map(issue => issue.kind))].sort() };
}
export function receiptReviewToken(item: Omit<ReceiptLookupItem, 'reviewToken'>, issues: ReceiptOpenIssue[]) {
  // Include literal identities and all reviewed fields. Issue detail changes
  // can invalidate review even when the inventory version itself is unchanged.
  return sha({ item, issues: [...issues].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0) });
}
