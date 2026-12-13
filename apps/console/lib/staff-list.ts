import { STOCK_MOVEMENT_KINDS, type MovementFilters } from './stock-history.ts';
import { productFilterParameters, type ProductFilterQuery } from './product-filters.ts';

export const STAFF_PAGE_SIZE = 50;
export const STAFF_SEARCH_DELAY = 250;

export type StaffPage<T> = {
  items: T[];
  total: number;
  pageCursor: string;
  nextCursor: string | null;
  asOf: string;
};

export type StaffListResource = '/products' | '/orders' | '/inventory/movements' | '/audit' | '/inventory/issues';
type Item = Record<string, unknown>;
const record = (value: unknown): value is Item => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, max = 30000) => typeof value === 'string' && value.length <= max;
const id = (value: unknown) => text(value, 1024) && (value as string).length > 0;
const integer = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value);
const nonnegative = (value: unknown) => integer(value) && (value as number) >= 0;
const version = (value: unknown) => integer(value) && (value as number) > 0;
const nullableText = (value: unknown) => value === null || text(value);
const optional = (value: unknown, check: (value: unknown) => boolean) => value === undefined || check(value);
const timestamp = (value: unknown) => text(value, 100) && (value as string).length > 0 && Number.isFinite(new Date(value as string).getTime());
const nullableTimestamp = (value: unknown) => value === null || timestamp(value);

function validVariant(value: unknown): boolean {
  if (!record(value) || !id(value.id) || !text(value.sku, 100) || !text(value.barcode, 40) || !record(value.options)) return false;
  // Existing arbitrary option keys and empty string values remain literal; do not normalize them.
  if (!Object.entries(value.options).every(([key, option]) => text(key, 40) && text(option, 100))) return false;
  return integer(value.priceCents) && (value.listPriceCents === null || integer(value.listPriceCents)) &&
    typeof value.vatRate === 'number' && Number.isFinite(value.vatRate) && text(value.origin, 100) &&
    integer(value.balance) && nonnegative(value.reserved) && nonnegative(value.safety) && nonnegative(value.allocated) && nonnegative(value.available) && version(value.version) &&
    optional(value.suspended, value => typeof value === 'boolean') && optional(value.trendyolStatus, value => text(value, 100));
}

function validItem(resource: StaffListResource, value: unknown): boolean {
  if (!record(value) || !id(value.id)) return false;
  if (resource === '/products') return text(value.name, 100) && text(value.description) && text(value.brand, 100) && text(value.category, 200) && text(value.modelCode, 40) &&
    text(value.status, 100) && typeof value.websitePublished === 'boolean' && version(value.version) &&
    optional(value.trendyolDesired, value => typeof value === 'boolean') &&
    Array.isArray(value.images) && value.images.length <= 8 && value.images.every(image => text(image, 2048)) &&
    Array.isArray(value.variants) && value.variants.length <= 200 && value.variants.every(validVariant);
  if (resource === '/orders') return text(value.channel, 100) && text(value.status, 100) && nullableText(value.externalId) &&
    optional(value.orderNumber, nullableText) && (value.totalCents === null || integer(value.totalCents)) && timestamp(value.createdAt) &&
    optional(value.expiresAt, nullableTimestamp) && optional(value.updatedAt, timestamp);
  if (resource === '/inventory/movements') return text(value.sku, 100) && text(value.productName, 100) && text(value.kind, 100) && text(value.reason) &&
    integer(value.delta) && integer(value.balanceAfter) && optional(value.variantId, id) && optional(value.reservedDelta, integer) && optional(value.allocatedDelta, integer) &&
    optional(value.reference, nullableText) && timestamp(value.createdAt);
  if (resource === '/audit') return text(value.action, 200) && nullableText(value.entityId) && nullableText(value.actorName) && timestamp(value.createdAt);
  return (value.variant_id === null || id(value.variant_id)) && (value.productId === null || id(value.productId)) && nullableText(value.productName) && nullableText(value.sku) &&
    text(value.reference) && text(value.kind, 100) && text(value.detail) && nullableTimestamp(value.resolved_at) && timestamp(value.created_at);
}

export function staffListPath(path: string, options: { search?: string; variantId?: string; cursor?: string | null; limit?: number; productFilters?:ProductFilterQuery } & MovementFilters = {}) {
  const query = new URLSearchParams({ limit: String(options.limit ?? STAFF_PAGE_SIZE) });
  // Search is literal: preserve spaces, Turkish characters and wildcard-looking text.
  if (options.search !== undefined) query.set('search', options.search);
  if (options.variantId !== undefined) query.set('variantId', options.variantId);
  if (options.from !== undefined) query.set('from', options.from);
  if (options.until !== undefined) query.set('until', options.until);
  if (options.kind !== undefined) query.set('kind', options.kind);
  if(path==='/products'&&options.productFilters)for(const [field,value] of productFilterParameters(options.productFilters))query.set(field,value);
  if (options.cursor) query.set('cursor', options.cursor);
  return `${path}?${query}`;
}

export function readStaffPage<T>(resource: StaffListResource, value: unknown, limit = STAFF_PAGE_SIZE, expectedVariantId?: string, expectedFilters?: MovementFilters): StaffPage<T> {
  const page = value as Partial<StaffPage<T>> | null;
  const token = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 1024;
  if (!page || !Array.isArray(page.items) || page.items.length > limit || !Number.isSafeInteger(page.total) || page.total! < page.items.length ||
      !token(page.pageCursor) || !(page.nextCursor === null || token(page.nextCursor)) ||
      typeof page.asOf !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(page.asOf) || !timestamp(page.asOf) ||
      !page.items.every(item => validItem(resource, item))) {
    throw new Error('Liste yanıtı doğrulanamadı. Yenileyerek tekrar deneyin.');
  }
  // A selected history may never inherit the global reader's optional variant ID.
  if (expectedVariantId !== undefined) {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (resource !== '/inventory/movements' || !uuid.test(expectedVariantId) || !page.items.every(item => {
      const variantId = (item as Item).variantId;
      return typeof variantId === 'string' && uuid.test(variantId) && variantId.toLowerCase() === expectedVariantId.toLowerCase();
    })) throw new Error('Seçili varyantın hareket yanıtı doğrulanamadı. Yenileyerek tekrar deneyin.');
  }
  if (expectedFilters && (expectedFilters.from !== undefined || expectedFilters.until !== undefined || expectedFilters.kind !== undefined)) {
    const boundary = (value: string | undefined) => value === undefined || (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && Number(value.slice(0, 4)) > 0 && timestamp(value) && new Date(value).toISOString() === value);
    const { from, until, kind } = expectedFilters;
    if (resource !== '/inventory/movements' || !boundary(from) || !boundary(until) || (from && until && until < from) || (kind !== undefined && !STOCK_MOVEMENT_KINDS.includes(kind)) || !page.items.every(item => {
      const movement = item as Item, createdAt = new Date(movement.createdAt as string).getTime();
      // Boundaries have millisecond precision; PG microseconds within a boundary's
      // millisecond therefore preserve the same inclusive/exclusive membership.
      return (kind === undefined || movement.kind === kind) && (from === undefined || createdAt >= new Date(from).getTime()) && (until === undefined || createdAt < new Date(until).getTime());
    })) throw new Error('Filtrelenmiş hareket yanıtı doğrulanamadı. Yenileyerek tekrar deneyin.');
  }
  return page as StaffPage<T>;
}
