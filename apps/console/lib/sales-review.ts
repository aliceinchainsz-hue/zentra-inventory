import type { Movement, OrderDetail, OrderLine, OrderSummary } from './domain';

export const SALES_PAGE_SIZE = 50;
export const SALES_SEARCH_DELAY = 250;
export type SalesStatusCount = { status: string; count: number };
export type SalesReviewPage = {
  items: OrderSummary[]; total: number; pageCursor: string; nextCursor: string | null; asOf: string;
  summary: { sales: number; statuses: SalesStatusCount[] };
};
export type SalesReadTicket = { requestId: string; generation: number };

export function salesStatusLabel(status: string): string {
  switch (status) {
    case 'pending': return 'Bekliyor';
    case 'paid': return 'Ödendi';
    case 'failed': return 'Hata';
    case 'expired': return 'Süresi doldu';
    case 'needs_review': return 'İnceleme bekliyor';
    case 'confirmed': return 'Doğrulandı';
    default: return JSON.stringify(status);
  }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const pgMin = -2_147_483_648, pgMax = 2_147_483_647;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, max = Number.MAX_SAFE_INTEGER): value is string => typeof value === 'string' && value.length <= max;
const id = (value: unknown): value is string => text(value, 36) && uuid.test(value);
const integer = (value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): value is number => Number.isSafeInteger(value) && Number(value) >= min && Number(value) <= max;
const nullableText = (value: unknown, max = Number.MAX_SAFE_INTEGER): value is string | null => value === null || text(value, max);
const token = (value: unknown): value is string => text(value, 1024) && value.length > 0;
const options = (value: unknown): value is Record<string, string> => object(value) && !Object.entries(value).some(([key, option]) => key.length > 40 || !text(option, 100));
const listFailure = () => new Error('Liste yanıtı doğrulanamadı. Yenileyerek tekrar deneyin.');
const detailFailure = () => new Error('Satış ayrıntısı doğrulanamadı. Ayrıntıyı yenileyin.');

function timestamp(value: unknown): value is string {
  if (!text(value, 32) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(value)) return false;
  const date = new Date(value);
  return Number(value.slice(0, 4)) > 0 && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19) === value.slice(0, 19);
}

export function salesReviewScope(scope: string): string | null {
  const [actor, role, extra] = scope.split(':');
  return id(actor) && (role === 'admin' || role === 'operator') && extra === undefined ? `${actor.toLowerCase()}:${role}` : null;
}

export function salesStatusSelection(status: string | null): string {
  return JSON.stringify(status === null ? ['all'] : ['status', status]);
}

export function readSalesStatusSelection(value: string): string | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.length === 1 && parsed[0] === 'all') return null;
    if (Array.isArray(parsed) && parsed.length === 2 && parsed[0] === 'status' && text(parsed[1], 200)) return parsed[1];
  } catch { /* A malformed control value cannot change a reader's scope. */ }
  throw listFailure();
}

export function salesReviewPath(search: string, status: string | null, cursor: string | null = null): string {
  if (!text(search, 200) || !(status === null || text(status, 200)) || !(cursor === null || token(cursor))) throw listFailure();
  const query = new URLSearchParams({ limit: String(SALES_PAGE_SIZE), search });
  if (status !== null) query.set('status', status);
  if (cursor !== null) query.set('cursor', cursor);
  return `/orders/review?${query.toString()}`;
}

export function acceptsSalesRead(ticket: SalesReadTicket, current: SalesReadTicket, blocked: boolean, aborted: boolean): boolean {
  return !blocked && !aborted && ticket.requestId === current.requestId && ticket.generation === current.generation;
}

function readSummary(value: unknown, fail: () => Error): OrderSummary {
  if (!object(value) || !id(value.id) || !text(value.channel) || !nullableText(value.externalId)
    || !(value.orderNumber === undefined || nullableText(value.orderNumber)) || !text(value.status)
    || !(value.totalCents === null || integer(value.totalCents, 0, pgMax)) || !timestamp(value.createdAt)
    || !(value.expiresAt === undefined || value.expiresAt === null || timestamp(value.expiresAt))
    || !(value.updatedAt === undefined || timestamp(value.updatedAt))) throw fail();
  return { id: value.id, channel: value.channel, externalId: value.externalId, status: value.status,
    totalCents: value.totalCents, createdAt: value.createdAt,
    ...(value.orderNumber !== undefined ? { orderNumber: value.orderNumber } : {}),
    ...(value.expiresAt !== undefined ? { expiresAt: value.expiresAt } : {}),
    ...(value.updatedAt !== undefined ? { updatedAt: value.updatedAt } : {}) };
}

export function readSalesReviewPage(value: unknown, status: string | null = null): SalesReviewPage {
  if (!(status === null || text(status, 200)) || !object(value) || !Array.isArray(value.items) || value.items.length > SALES_PAGE_SIZE
    || !integer(value.total) || value.total < value.items.length || !token(value.pageCursor)
    || !(value.nextCursor === null || token(value.nextCursor)) || value.nextCursor === value.pageCursor
    || !text(value.asOf, 27) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value.asOf) || !timestamp(value.asOf)
    || !object(value.summary) || Object.keys(value.summary).length !== 2 || !integer(value.summary.sales) || !Array.isArray(value.summary.statuses)) throw listFailure();
  const counts = new Map<string, number>();
  const statuses: SalesStatusCount[] = [];
  let sum = 0, previous: string | undefined;
  for (const facet of value.summary.statuses) {
    if (!object(facet) || Object.keys(facet).length !== 2 || !text(facet.status) || !integer(facet.count, 1)
      || counts.has(facet.status) || (previous !== undefined && previous >= facet.status)) throw listFailure();
    counts.set(facet.status, facet.count); statuses.push({ status: facet.status, count: facet.count });
    previous = facet.status; sum += facet.count;
    if (!Number.isSafeInteger(sum)) throw listFailure();
  }
  if (sum !== value.summary.sales || value.total !== (status === null ? sum : counts.get(status) ?? 0)
    || (!value.items.length && value.nextCursor !== null)) throw listFailure();
  const items = value.items.map(item => readSummary(item, listFailure));
  const ids = new Set<string>(), observed = new Map<string, number>();
  for (const item of items) {
    if (ids.has(item.id.toLowerCase()) || !counts.has(item.status) || (status !== null && item.status !== status)) throw listFailure();
    ids.add(item.id.toLowerCase()); observed.set(item.status, (observed.get(item.status) ?? 0) + 1);
  }
  if ([...observed].some(([code, count]) => count > counts.get(code)!)) throw listFailure();
  return { items, total: value.total, pageCursor: value.pageCursor, nextCursor: value.nextCursor, asOf: value.asOf, summary: { sales: value.summary.sales, statuses } };
}

export function salesDetailPath(selectedId: string): string {
  if (!id(selectedId)) throw detailFailure();
  return `/orders/${encodeURIComponent(selectedId.toLowerCase())}`;
}

export function readSalesDetail(value: unknown, expectedId: string): OrderDetail {
  if (!id(expectedId)) throw detailFailure();
  const summary = readSummary(value, detailFailure);
  if (!object(value) || summary.id.toLowerCase() !== expectedId.toLowerCase() || !Array.isArray(value.lines) || !Array.isArray(value.movements)) throw detailFailure();
  const lineIds = new Set<string>();
  const lines: OrderLine[] = value.lines.map(line => {
    if (!object(line) || !id(line.id) || !(line.variantId === null || id(line.variantId)) || !nullableText(line.externalLineId, 200)
      || !nullableText(line.productName, 100) || !nullableText(line.sku, 100)
      || !(line.barcode === undefined || nullableText(line.barcode, 200)) || !options(line.options)
      || !(line.quantity === null || integer(line.quantity, 0, pgMax)) || !(line.unitPriceCents === null || integer(line.unitPriceCents, 0, pgMax))
      || !integer(line.appliedQuantity, 0, pgMax) || !integer(line.awaitingQuantity, 0, pgMax) || lineIds.has(line.id.toLowerCase())) throw detailFailure();
    lineIds.add(line.id.toLowerCase());
    let reservation: OrderLine['reservation'] = null;
    if (line.reservation !== null) {
      if (!object(line.reservation) || !integer(line.reservation.quantity, 0, pgMax) || !text(line.reservation.status) || !timestamp(line.reservation.expiresAt)) throw detailFailure();
      reservation = { quantity: line.reservation.quantity, status: line.reservation.status, expiresAt: line.reservation.expiresAt };
    }
    return { id: line.id, variantId: line.variantId, externalLineId: line.externalLineId, productName: line.productName, sku: line.sku,
      barcode: line.barcode ?? null, options: line.options, quantity: line.quantity, unitPriceCents: line.unitPriceCents,
      appliedQuantity: line.appliedQuantity, awaitingQuantity: line.awaitingQuantity, reservation };
  });
  const movementIds = new Set<string>();
  const movements: Movement[] = value.movements.map(movement => {
    if (!object(movement) || !id(movement.id) || !(movement.variantId === undefined || id(movement.variantId))
      || !text(movement.sku, 100) || !text(movement.productName, 100) || !text(movement.kind) || !text(movement.reason)
      || !integer(movement.delta, pgMin, pgMax) || !integer(movement.balanceAfter, pgMin, pgMax)
      || !(movement.reservedDelta === undefined || integer(movement.reservedDelta, pgMin, pgMax))
      || !(movement.allocatedDelta === undefined || integer(movement.allocatedDelta, pgMin, pgMax))
      || !(movement.reference === undefined || nullableText(movement.reference)) || !timestamp(movement.createdAt)
      || movementIds.has(movement.id.toLowerCase())) throw detailFailure();
    movementIds.add(movement.id.toLowerCase());
    return { id: movement.id, sku: movement.sku, productName: movement.productName, kind: movement.kind, reason: movement.reason,
      delta: movement.delta, balanceAfter: movement.balanceAfter, createdAt: movement.createdAt,
      ...(movement.variantId !== undefined ? { variantId: movement.variantId } : {}),
      ...(movement.reservedDelta !== undefined ? { reservedDelta: movement.reservedDelta } : {}),
      ...(movement.allocatedDelta !== undefined ? { allocatedDelta: movement.allocatedDelta } : {}),
      ...(typeof movement.reference === 'string' ? { reference: movement.reference } : {}) };
  });
  return { ...summary, lines, movements };
}
