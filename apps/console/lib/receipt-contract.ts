export const RECEIPT_MAX_LINES = 30;
export const RECEIPT_MAX_QUANTITY = 1_000_000;
export type LookupKind = 'sku' | 'barcode' | 'id';
export type IssueSummary = { count: number; kinds: string[] };
export type ReceiptLookup = {
  variantId: string; productId: string; productName: string; productStatus: string; sku: string; barcode: string; options: Record<string, string>;
  balance: number; reserved: number; allocated: number; safety: number; suspended: boolean; available: number;
  inventoryVersion: number; openIssues: IssueSummary; reviewToken: string;
};
export type ReceiptDraftLine = { item: ReceiptLookup; quantity: string };
export type ReceiptIntent = { reason: string; lines: { variantId: string; quantity: number }[] };
export type ReceiptBody = { reason: string; lines: { variantId: string; quantity: number; inventoryVersion: number; reviewToken: string }[] };
export type ReceiptResultLine = {
  variantId: string; productId: string; productName: string; sku: string; barcode: string; options: Record<string, string>; quantity: number; movementId: string;
  balanceBefore: number; balanceAfter: number; reserved: number; allocated: number; safety: number; suspendedBefore: boolean; suspended: boolean; available: number;
  inventoryVersionBefore: number; inventoryVersion: number; openIssuesBefore: IssueSummary; openIssues: IssueSummary;
};
export type ReceiptResult = { receiptId: string; actorId: string; idempotencyKey: string; intentHash: string; intent: ReceiptIntent; createdAt: string; totalQuantity: number; lines: ReceiptResultLine[] };
export type ReceiptRecovery = { state: 'unconfirmed'; actorId: string; idempotencyKey: string } | { state: 'committed'; actorId: string; idempotencyKey: string; result: ReceiptResult };

const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const digest = /^[\da-f]{64}$/;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, max: number) => typeof value === 'string' && value.length <= max;
const integer = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value);
const nonnegative = (value: unknown) => integer(value) && (value as number) >= 0;
const positive = (value: unknown) => integer(value) && (value as number) > 0;
const stockInteger = (value: unknown) => integer(value) && (value as number) >= -2_147_483_648 && (value as number) <= 2_147_483_647;
const stockNonnegative = (value: unknown) => stockInteger(value) && (value as number) >= 0;
const stockPositive = (value: unknown) => stockInteger(value) && (value as number) > 0;
const isUuid = (value: unknown) => typeof value === 'string' && uuid.test(value);
const options = (value: unknown) => object(value) && Object.entries(value).every(([key, item]) => text(key, 40) && text(item, 100));
const issues = (value: unknown): value is IssueSummary => object(value) && nonnegative(value.count) && Array.isArray(value.kinds) &&
  value.kinds.length <= (value.count as number) && ((value.count as number) === 0 || value.kinds.length > 0) && value.kinds.every(kind => text(kind, 100));
const timestamp = (value: unknown) => text(value, 100) && Number.isFinite(new Date(value as string).getTime());
const available = (balance: number, reserved: number, allocated: number, safety: number, suspended: boolean) => suspended ? 0 : Math.max(0, balance - reserved - allocated - safety);
const sameId = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();
const failure = () => new Error('Mal kabulü yanıtı doğrulanamadı. İşlem anahtarı korunuyor; yeni bir mal kabulü başlatmayın.');

function receiptIssues(before: IssueSummary, after: IssueSummary, shortage: boolean) {
  const sorted = [...new Set(before.kinds)].sort();
  if (JSON.stringify(before.kinds) !== JSON.stringify(sorted)) return false;
  const expected = [...new Set([...sorted, ...(shortage ? ['count_shortfall'] : [])])].sort();
  return after.count === before.count + (shortage ? 1 : 0) && JSON.stringify(after.kinds) === JSON.stringify(expected);
}

// Stored receipts used +1 before the post-movement suspension version was
// reported. Preserve those immutable records; +2 is valid only for a newly
// applied shortfall suspension, never for an arbitrary later stock version.
export function receiptVersionTransitionMatches(before:number,after:number,newShortfallSuspension:boolean){
  return stockPositive(before)&&stockPositive(after)&&(after===before+1||(newShortfallSuspension&&after===before+2));
}

export function lookupPath(kind: LookupKind, value: string) {
  if (!value.length || value.length > (kind === 'sku' ? 100 : kind === 'barcode' ? 40 : 36) || (kind === 'id' && !uuid.test(value))) throw new Error('Geçerli bir SKU veya barkod girin. Değer birebir aranır.');
  return `/inventory/lookup?${new URLSearchParams({ kind, value })}`;
}

export function readReceiptLookup(value: unknown, kind: LookupKind, query: string): ReceiptLookup {
  const item = object(value) ? value.item : null;
  if (!object(item) || !isUuid(item.variantId) || !isUuid(item.productId) || !text(item.productName, 100) || !text(item.productStatus, 100) ||
      !text(item.sku, 100) || !text(item.barcode, 40) || !options(item.options) || !stockInteger(item.balance) ||
      !stockNonnegative(item.reserved) || !stockNonnegative(item.allocated) || !stockNonnegative(item.safety) || !stockNonnegative(item.available) || typeof item.suspended !== 'boolean' ||
      !stockPositive(item.inventoryVersion) || !issues(item.openIssues) || typeof item.reviewToken !== 'string' || !digest.test(item.reviewToken)) throw new Error('Varyant yanıtı doğrulanamadı; mal kabulüne satır eklenmedi.');
  const result = item as unknown as ReceiptLookup;
  if ((kind === 'sku' && result.sku !== query) || (kind === 'barcode' && result.barcode !== query) || (kind === 'id' && !sameId(result.variantId, query)) ||
      result.available !== available(result.balance, result.reserved, result.allocated, result.safety, result.suspended)) throw new Error('Arama sonucu girilen değerle eşleşmiyor; mal kabulüne satır eklenmedi.');
  return result;
}

export function receiptQuantity(input: string) {
  if (!/^\d+$/.test(input)) throw new Error('Gelen adet, 1 ile 1.000.000 arasında bir tam sayı olmalı.');
  const quantity = Number(input);
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > RECEIPT_MAX_QUANTITY) throw new Error('Gelen adet, 1 ile 1.000.000 arasında bir tam sayı olmalı.');
  return quantity;
}

export function addReceiptLine(rows: ReceiptDraftLine[], item: ReceiptLookup): ReceiptDraftLine[] {
  const index = rows.findIndex(row => sameId(row.item.variantId, item.variantId));
  if (index >= 0) {
    const quantity = receiptQuantity(rows[index].quantity) + 1;
    if (quantity > RECEIPT_MAX_QUANTITY) throw new Error('Bu varyant için miktar sınırına ulaşıldı.');
    return rows.map((row, position) => position === index ? { item, quantity: String(quantity) } : row);
  }
  if (rows.length >= RECEIPT_MAX_LINES) throw new Error('Bir mal kabulüne en fazla 30 farklı varyant eklenebilir.');
  return [...rows, { item, quantity: '1' }];
}

export function buildReceiptBody(rows: ReceiptDraftLine[], reason: string): ReceiptBody {
  reason = reason.trim();
  if (reason.length < 5 || reason.length > 500) throw new Error('Ortak gerekçe 5 ile 500 karakter arasında olmalı.');
  if (!rows.length || rows.length > RECEIPT_MAX_LINES) throw new Error('Mal kabulü 1 ile 30 farklı varyant içermeli.');
  const seen = new Set<string>();
  const lines = rows.map(row => {
    const item = readReceiptLookup({ item: row.item }, 'id', row.item.variantId), variantId = item.variantId.toLowerCase();
    if (seen.has(variantId)) throw new Error('Aynı varyant mal kabulüne iki ayrı satır olarak eklenemez.');
    seen.add(variantId);
    const quantity = receiptQuantity(row.quantity);
    if (item.balance + quantity > 2_147_483_647) throw new Error(`${item.sku}: bu miktar stok bakiyesinin desteklenen sınırını aşıyor.`);
    return { variantId, quantity, inventoryVersion: item.inventoryVersion, reviewToken: item.reviewToken };
  }).sort((left, right) => left.variantId < right.variantId ? -1 : left.variantId > right.variantId ? 1 : 0);
  return { reason, lines };
}

export function receiptIntent(body: ReceiptBody): ReceiptIntent {
  return { reason: body.reason, lines: body.lines.map(({ variantId, quantity }) => ({ variantId: variantId.toLowerCase(), quantity })).sort((left, right) => left.variantId < right.variantId ? -1 : left.variantId > right.variantId ? 1 : 0) };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (object(value)) return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}

export async function receiptSignature(actorId: string, intent: ReceiptIntent) {
  const bytes = new TextEncoder().encode(JSON.stringify([actorId.toLowerCase(), 'POST', '/inventory/receipts', canonical(intent)]));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

function readIntent(value: unknown): ReceiptIntent {
  if (!object(value) || typeof value.reason !== 'string' || value.reason.length < 5 || value.reason.length > 500 || value.reason !== value.reason.trim() ||
      !Array.isArray(value.lines) || !value.lines.length || value.lines.length > RECEIPT_MAX_LINES) throw failure();
  let previous = '';
  for (const line of value.lines) {
    if (!object(line) || !isUuid(line.variantId) || !positive(line.quantity) || (line.quantity as number) > RECEIPT_MAX_QUANTITY || (line.variantId as string) !== (line.variantId as string).toLowerCase() || (line.variantId as string) <= previous) throw failure();
    previous = line.variantId as string;
  }
  return value as unknown as ReceiptIntent;
}

export async function readReceiptResult(value: unknown, expected: { actorId: string; key: string; signature: string }): Promise<ReceiptResult> {
  if (!object(value) || !isUuid(value.receiptId) || !isUuid(value.actorId) || !isUuid(value.idempotencyKey) || !sameId(value.actorId as string, expected.actorId) || value.idempotencyKey !== expected.key ||
      typeof value.intentHash !== 'string' || value.intentHash !== expected.signature || !timestamp(value.createdAt) || !positive(value.totalQuantity) ||
      !Array.isArray(value.lines) || !value.lines.length || value.lines.length > RECEIPT_MAX_LINES) throw failure();
  const intent = readIntent(value.intent);
  if (await receiptSignature(expected.actorId, intent) !== expected.signature || intent.lines.length !== value.lines.length) throw failure();
  const movements = new Set<string>();
  let total = 0;
  for (let index = 0; index < value.lines.length; ++index) {
    const line = value.lines[index], requested = intent.lines[index];
    if (!object(line) || !isUuid(line.variantId) || !sameId(line.variantId as string, requested.variantId) || !isUuid(line.productId) || !isUuid(line.movementId) || movements.has((line.movementId as string).toLowerCase()) ||
        !text(line.productName, 100) || !text(line.sku, 100) || !text(line.barcode, 40) || !options(line.options) || line.quantity !== requested.quantity ||
        !stockInteger(line.balanceBefore) || !stockInteger(line.balanceAfter) || line.balanceAfter !== (line.balanceBefore as number) + requested.quantity ||
        !stockNonnegative(line.reserved) || !stockNonnegative(line.allocated) || !stockNonnegative(line.safety) || !stockNonnegative(line.available) ||
        typeof line.suspendedBefore !== 'boolean' || typeof line.suspended !== 'boolean' || (line.suspendedBefore && !line.suspended) ||
        !stockPositive(line.inventoryVersionBefore) || !stockPositive(line.inventoryVersion) ||
        !issues(line.openIssuesBefore) || !issues(line.openIssues) ||
        line.available !== available(line.balanceAfter as number, line.reserved as number, line.allocated as number, line.safety as number, line.suspended as boolean)) throw failure();
    const shortage = (line.balanceAfter as number) < (line.reserved as number) + (line.allocated as number) + (line.safety as number);
    if (line.suspended !== (line.suspendedBefore || shortage) || !receiptIssues(line.openIssuesBefore, line.openIssues, shortage) ||
        !receiptVersionTransitionMatches(line.inventoryVersionBefore as number,line.inventoryVersion as number,!line.suspendedBefore&&line.suspended&&shortage)) throw failure();
    movements.add((line.movementId as string).toLowerCase());
    total += requested.quantity;
  }
  if (value.totalQuantity !== total) throw failure();
  return value as unknown as ReceiptResult;
}

export async function readReceiptRecovery(value: unknown, expected: { actorId: string; key: string; signature: string }): Promise<ReceiptRecovery> {
  if (!object(value) || !isUuid(value.actorId) || !isUuid(value.idempotencyKey) || !sameId(value.actorId as string, expected.actorId) || value.idempotencyKey !== expected.key) throw failure();
  if (value.state === 'unconfirmed') return value as unknown as ReceiptRecovery;
  if (value.state !== 'committed') throw failure();
  await readReceiptResult(value.result, expected);
  return value as unknown as ReceiptRecovery;
}
