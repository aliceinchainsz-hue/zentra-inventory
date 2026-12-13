export const STOCK_PAGE_SIZE = 50;
export const STOCK_SEARCH_DELAY = 250;
export const STOCK_STATES = ['all', 'unavailable', 'suspended', 'deficit'] as const;
export type StockState = typeof STOCK_STATES[number];
export type StockSummary = { variants: number; unavailable: number; suspended: number; deficit: number };
export type StockRow = {
  id: string; productId: string; productName: string; productStatus: 'draft' | 'active' | 'archived';
  sku: string; barcode: string; options: Record<string, string>;
  balance: number; reserved: number; safety: number; allocated: number; suspended: boolean;
  available: number; capacityGap: number; createdAt: string;
};
export type StockPage = {
  items: StockRow[]; total: number; pageCursor: string; nextCursor: string | null; asOf: string; summary: StockSummary;
};
export type StockReadTicket = { requestId: string; generation: number };

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const pgMin = -2_147_483_648;
const pgMax = 2_147_483_647;
const failure = () => new Error('Stok yanıtı doğrulanamadı. Listeyi yenileyin.');
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const integer = (value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): value is number => Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;
const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;
const token = (value: unknown): value is string => text(value, 1024) && value.length > 0;
function timestamp(value: unknown): value is string {
  if (!text(value, 27) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19) === value.slice(0, 19);
}

export function stockAttentionScope(scope: string): string | null {
  const [actor, role, extra] = scope.split(':');
  return uuid.test(actor ?? '') && (role === 'admin' || role === 'operator') && extra === undefined ? `${actor.toLowerCase()}:${role}` : null;
}

export function stockStateMatches(row: Pick<StockRow, 'available' | 'suspended' | 'capacityGap'>, state: StockState): boolean {
  return state === 'all' || (state === 'unavailable' ? row.available === 0 : state === 'suspended' ? row.suspended : row.capacityGap > 0);
}

export function stockListPath(search: string, state: StockState, cursor: string | null = null): string {
  if (!text(search, 200) || !STOCK_STATES.includes(state) || (cursor !== null && !token(cursor))) throw failure();
  const query = new URLSearchParams({ limit: String(STOCK_PAGE_SIZE), search, state });
  if (cursor !== null) query.set('cursor', cursor);
  return `/inventory/stock?${query.toString()}`;
}

export function acceptsStockRead(ticket: StockReadTicket, current: StockReadTicket, blocked: boolean, aborted: boolean): boolean {
  return !blocked && !aborted && ticket.requestId === current.requestId && ticket.generation === current.generation;
}

export function readStockPage(value: unknown, state: StockState = 'all'): StockPage {
  if (!STOCK_STATES.includes(state) || !object(value) || !Array.isArray(value.items) || value.items.length > STOCK_PAGE_SIZE
    || !integer(value.total) || value.total < value.items.length || !token(value.pageCursor)
    || !(value.nextCursor === null || token(value.nextCursor)) || value.nextCursor === value.pageCursor
    || !timestamp(value.asOf) || !object(value.summary)) throw failure();
  const summary = value.summary;
  const fields = ['variants', 'unavailable', 'suspended', 'deficit'] as const;
  if (Object.keys(summary).length !== fields.length || fields.some(field => !integer(summary[field]))
    || fields.some(field => (summary[field] as number) > (summary.variants as number))
    || (summary.suspended as number) > (summary.unavailable as number)
    || (summary.deficit as number) > (summary.unavailable as number)
    || value.total !== summary[state === 'all' ? 'variants' : state]
    || (!value.items.length && value.nextCursor !== null)) throw failure();
  const ids = new Set<string>();
  const observed = { unavailable: 0, suspended: 0, deficit: 0 };
  for (const item of value.items) {
    if (!object(item) || !text(item.id, 36) || !uuid.test(item.id) || !text(item.productId, 36) || !uuid.test(item.productId)
      || !text(item.productName, 100) || typeof item.productStatus !== 'string' || !['draft', 'active', 'archived'].includes(item.productStatus)
      || !text(item.sku, 100) || !text(item.barcode, 40) || !object(item.options)
      || Object.entries(item.options).some(([key, option]) => key.length > 40 || !text(option, 100))
      || !integer(item.balance, pgMin, pgMax) || !integer(item.reserved, 0, pgMax)
      || !integer(item.safety, 0, pgMax) || !integer(item.allocated, 0, pgMax)
      || typeof item.suspended !== 'boolean' || !integer(item.available) || !integer(item.capacityGap)
      || !timestamp(item.createdAt)) throw failure();
    const capacity = item.reserved + item.safety + item.allocated;
    if (item.available !== (item.suspended ? 0 : Math.max(0, item.balance - capacity))
      || item.capacityGap !== Math.max(0, capacity - item.balance)
      || !stockStateMatches(item as StockRow, state) || ids.has(item.id.toLowerCase())) throw failure();
    ids.add(item.id.toLowerCase());
    for (const facet of ['unavailable', 'suspended', 'deficit'] as const) if (stockStateMatches(item as StockRow, facet)) observed[facet]++;
  }
  if ((Object.keys(observed) as (keyof typeof observed)[]).some(facet => observed[facet] > (summary[facet] as number))) throw failure();
  // Preserve opaque options, timestamps and additional private DTO fields without rewriting records.
  return value as StockPage;
}
