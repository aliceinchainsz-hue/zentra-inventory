import {receiptVersionTransitionMatches,type IssueSummary,type ReceiptResultLine} from './receipt-contract.ts';

export const RECEIPT_HISTORY_MAX_BYTES = 16 * 1024 * 1024;
export type ReceiptHistory = { receiptId: string; createdAt: string; reason: string; totalQuantity: number; lines: ReceiptResultLine[] };
export type ReceiptHistorySelection = { id: string; scope: string; trigger: HTMLElement | null };

const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/;
export const receiptHistoryId = (value: unknown): value is string => typeof value === 'string' && uuid.test(value);
export function receiptHistoryScope(value: unknown) {
  if (typeof value !== 'string' || value.length > 45) return false;
  const [id, role, extra] = value.split(':');
  return extra === undefined && receiptHistoryId(id) && (role === 'admin' || role === 'operator');
}
export function receiptHistoryPath(id: string) {
  if (!receiptHistoryId(id)) throw new Error('Geçerli bir mal kabulü kaydı seçin.');
  return `/inventory/receipts/${id}`;
}

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const fields = (value: Record<string, unknown>, names: readonly string[]) => Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;
const integer = (value: unknown, min: number, max: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
const stock = (value: unknown) => integer(value, -2_147_483_648, 2_147_483_647);
const nonnegativeStock = (value: unknown) => integer(value, 0, 2_147_483_647);
const positiveStock = (value: unknown) => integer(value, 1, 2_147_483_647);
const lineFields = ['variantId', 'productId', 'productName', 'sku', 'barcode', 'options', 'quantity', 'movementId', 'balanceBefore', 'balanceAfter', 'reserved', 'allocated', 'safety', 'suspendedBefore', 'suspended', 'available', 'inventoryVersionBefore', 'inventoryVersion', 'openIssuesBefore', 'openIssues'];
const failure = () => new Error('Geçmiş mal kabulü yanıtı doğrulanamadı; tarihsel kayıt gösterilmedi.');

function issues(value: unknown): value is IssueSummary {
  if (!object(value) || !fields(value, ['count', 'kinds']) || !integer(value.count, 0, Number.MAX_SAFE_INTEGER) || !Array.isArray(value.kinds) ||
      value.kinds.length > value.count || (value.count === 0) !== (value.kinds.length === 0)) return false;
  return value.kinds.every((kind, index, kinds) => text(kind, 100) && (index === 0 || kinds[index - 1] < kind));
}

/** Validate the immutable historical projection, never an actor-bound write/recovery response. */
export function readReceiptHistory(value: unknown, requestedId: string): ReceiptHistory {
  if (!receiptHistoryId(requestedId) || !object(value) || !fields(value, ['item']) || !object(value.item)) throw failure();
  const item = value.item;
  if (!fields(item, ['receiptId', 'createdAt', 'reason', 'totalQuantity', 'lines']) || item.receiptId !== requestedId ||
      !text(item.createdAt, 100) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(item.createdAt) ||
      !Number.isFinite(Date.parse(item.createdAt)) || new Date(item.createdAt).toISOString() !== item.createdAt ||
      !text(item.reason, 500) || item.reason.length < 5 || item.reason.trim() !== item.reason ||
      !integer(item.totalQuantity, 1, 30_000_000) || !Array.isArray(item.lines) || item.lines.length < 1 || item.lines.length > 30) throw failure();
  let previous = '', total = 0;
  const movements = new Set<string>();
  for (const raw of item.lines) {
    if (!object(raw) || !fields(raw, lineFields) || !receiptHistoryId(raw.variantId) || raw.variantId <= previous || !receiptHistoryId(raw.productId) ||
        !receiptHistoryId(raw.movementId) || movements.has(raw.movementId) || !text(raw.productName, 100) || !text(raw.sku, 100) || !text(raw.barcode, 40) ||
        !object(raw.options) || !Object.entries(raw.options).every(([key, value]) => text(key, 40) && text(value, 100)) || !integer(raw.quantity, 1, 1_000_000) ||
        !stock(raw.balanceBefore) || !stock(raw.balanceAfter) || raw.balanceAfter !== (raw.balanceBefore as number) + raw.quantity ||
        !nonnegativeStock(raw.reserved) || !nonnegativeStock(raw.allocated) || !nonnegativeStock(raw.safety) || !nonnegativeStock(raw.available) ||
        typeof raw.suspendedBefore !== 'boolean' || typeof raw.suspended !== 'boolean' || !positiveStock(raw.inventoryVersionBefore) || !positiveStock(raw.inventoryVersion) ||
        !issues(raw.openIssuesBefore) || !issues(raw.openIssues)) throw failure();
    const line = raw as unknown as ReceiptResultLine;
    const shortage = line.balanceAfter < line.reserved + line.allocated + line.safety;
    const kinds = [...new Set([...line.openIssuesBefore.kinds, ...(shortage ? ['count_shortfall'] : [])])].sort();
    if (line.suspended !== (line.suspendedBefore || shortage) || line.available !== (line.suspended ? 0 : Math.max(0, line.balanceAfter - line.reserved - line.allocated - line.safety)) ||
        line.openIssues.count !== line.openIssuesBefore.count + (shortage ? 1 : 0) || JSON.stringify(line.openIssues.kinds) !== JSON.stringify(kinds) ||
        !receiptVersionTransitionMatches(line.inventoryVersionBefore,line.inventoryVersion,!line.suspendedBefore&&line.suspended&&shortage)) throw failure();
    previous = line.variantId; movements.add(line.movementId); total += line.quantity;
  }
  if (total !== item.totalQuantity) throw failure();
  return item as unknown as ReceiptHistory;
}
