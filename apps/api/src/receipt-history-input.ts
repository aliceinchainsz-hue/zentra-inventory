import { z } from 'zod';
import { receiptIntentSignature, receiptVersionTransitionMatches, type ReceiptIntent, type ReceiptLineResult } from './goods-receipt-input.js';

export type ReceiptHistoryItem = { receiptId: string; createdAt: string; reason: string; totalQuantity: number; lines: ReceiptLineResult[] };
export type ReceiptHistoryRecord = { scope: unknown; key: unknown; response: unknown };
export const receiptHistoryId = z.string().uuid().transform(value => value.toLowerCase());
export const RECEIPT_HISTORY_MAX_BYTES = 16 * 1024 * 1024;
const withinBudget = (value: unknown) => {
  try { return Buffer.byteLength(JSON.stringify(value), 'utf8') <= RECEIPT_HISTORY_MAX_BYTES; }
  catch { return false; }
};

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;
const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);
const stock = (value: unknown): value is number => integer(value) && value >= -2_147_483_648 && value <= 2_147_483_647;
const nonnegativeStock = (value: unknown): value is number => stock(value) && value >= 0;
const version = (value: unknown): value is number => nonnegativeStock(value) && value > 0;
const uuid = (value: unknown): value is string => z.string().uuid().safeParse(value).success;
const canonicalId = (value: unknown): value is string => uuid(value) && value === value.toLowerCase();
const options = (value: unknown): value is Record<string, string> => object(value) && Object.entries(value).every(([key, item]) => text(key, 40) && text(item, 100));
const available = (line: ReceiptLineResult) => line.suspended ? 0 : Math.max(0, line.balanceAfter - line.reserved - line.allocated - line.safety);
function issueSummary(value: unknown): value is ReceiptLineResult['openIssues'] {
  if (!object(value) || !integer(value.count) || value.count < 0 || !Array.isArray(value.kinds) || value.kinds.length > value.count || (value.count > 0 && !value.kinds.length) || !value.kinds.every(kind => text(kind, 100))) return false;
  return JSON.stringify(value.kinds) === JSON.stringify([...new Set(value.kinds)].sort());
}
function intent(value: unknown): value is ReceiptIntent {
  if (!object(value) || !text(value.reason, 500) || value.reason.length < 5 || value.reason !== value.reason.trim() || !Array.isArray(value.lines) || !value.lines.length || value.lines.length > 30) return false;
  let previous = '';
  for (const line of value.lines) {
    if (!object(line) || !canonicalId(line.variantId) || line.variantId <= previous || !integer(line.quantity) || line.quantity < 1 || line.quantity > 1_000_000) return false;
    previous = line.variantId;
  }
  return true;
}
function lineProjection(raw: unknown, requested: ReceiptIntent['lines'][number]): ReceiptLineResult | null {
  if (!object(raw) || raw.variantId !== requested.variantId || !canonicalId(raw.productId) || !canonicalId(raw.movementId) || raw.quantity !== requested.quantity ||
      !text(raw.productName, 100) || !text(raw.sku, 100) || !text(raw.barcode, 40) || !options(raw.options) ||
      !stock(raw.balanceBefore) || !stock(raw.balanceAfter) || raw.balanceAfter !== raw.balanceBefore + requested.quantity ||
      !nonnegativeStock(raw.reserved) || !nonnegativeStock(raw.allocated) || !nonnegativeStock(raw.safety) || !nonnegativeStock(raw.available) ||
      typeof raw.suspendedBefore !== 'boolean' || typeof raw.suspended !== 'boolean' || !version(raw.inventoryVersionBefore) || !version(raw.inventoryVersion) ||
      !issueSummary(raw.openIssuesBefore) || !issueSummary(raw.openIssues)) return null;
  const shortage = raw.balanceAfter < raw.reserved + raw.allocated + raw.safety;
  const expectedKinds = [...new Set([...raw.openIssuesBefore.kinds, ...(shortage ? ['count_shortfall'] : [])])].sort();
  if (raw.suspended !== (raw.suspendedBefore || shortage) || raw.openIssues.count !== raw.openIssuesBefore.count + (shortage ? 1 : 0) || JSON.stringify(raw.openIssues.kinds) !== JSON.stringify(expectedKinds)) return null;
  // Project each approved field explicitly. Unknown persisted/provider/audit data
  // can never hitchhike on either the receipt, its lines or its issue summaries.
  const line: ReceiptLineResult = {
    variantId: requested.variantId, productId: raw.productId, productName: raw.productName,
    sku: raw.sku, barcode: raw.barcode, options: Object.fromEntries(Object.entries(raw.options)), quantity: requested.quantity, movementId: raw.movementId,
    balanceBefore: raw.balanceBefore, balanceAfter: raw.balanceAfter, reserved: raw.reserved, allocated: raw.allocated, safety: raw.safety,
    suspendedBefore: raw.suspendedBefore, suspended: raw.suspended, available: raw.available,
    inventoryVersionBefore: raw.inventoryVersionBefore, inventoryVersion: raw.inventoryVersion,
    openIssuesBefore: { count: raw.openIssuesBefore.count, kinds: [...raw.openIssuesBefore.kinds] },
    openIssues: { count: raw.openIssues.count, kinds: [...raw.openIssues.kinds] },
  };
  return receiptVersionTransitionMatches(line) && line.available === available(line) ? line : null;
}

/** A full original commit plus its exact immutable ledger cohort is required.
 * Missing/corrupt snapshots are never reconstructed from current inventory. */
export function receiptHistoryProjection(record: ReceiptHistoryRecord, expectedId: string, ledger: unknown[]): ReceiptHistoryItem | null {
  const response = record.response;
  if (!withinBudget(response) || !object(response) || response.receiptId !== expectedId || !canonicalId(response.receiptId) || !canonicalId(response.actorId) || !uuid(record.key) || record.key !== response.idempotencyKey || record.scope !== `goods-receipt:${response.actorId}` ||
      !text(response.createdAt, 100) || !Number.isFinite(new Date(response.createdAt).getTime()) || new Date(response.createdAt).toISOString() !== response.createdAt ||
      !intent(response.intent) || response.intentHash !== receiptIntentSignature(response.actorId, response.intent) || !Array.isArray(response.lines) || response.lines.length !== response.intent.lines.length || ledger.length !== response.lines.length) return null;
  const lines: ReceiptLineResult[] = [], movements = new Set<string>();
  let totalQuantity = 0;
  for (const [index, requested] of response.intent.lines.entries()) {
    const line = lineProjection(response.lines[index], requested);
    if (!line || movements.has(line.movementId)) return null;
    const movement = ledger[index];
    if (!object(movement) || movement.id !== line.movementId || movement.variant_id !== line.variantId || movement.kind !== 'receipt_in' || movement.reference !== expectedId || movement.delta !== line.quantity ||
        movement.reserved_delta !== 0 || movement.allocated_delta !== 0 || movement.balance_after !== line.balanceAfter || movement.reason !== response.intent.reason || movement.actor_id !== response.actorId) return null;
    movements.add(line.movementId); lines.push(line); totalQuantity += line.quantity;
  }
  if (response.totalQuantity !== totalQuantity) return null;
  const item = { receiptId: response.receiptId, createdAt: response.createdAt, reason: response.intent.reason, totalQuantity, lines };
  return withinBudget({ item }) ? item : null;
}
