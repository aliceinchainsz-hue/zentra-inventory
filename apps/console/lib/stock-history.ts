export type StockHistoryIdentity = {
  variantId: string; productName: string; sku: string; barcode: string; options: Record<string, string>;
};

// These are the current ledger writer codes, not sale/job status aliases.
export const STOCK_MOVEMENT_KINDS = ['opening', 'adjustment', 'allocation_hold', 'receipt_in', 'web_reserve', 'web_release', 'web_expire', 'website_sale', 'trendyol_sale'] as const;
export type StockMovementKind = typeof STOCK_MOVEMENT_KINDS[number];
export type MovementFilters = { from?: string; until?: string; kind?: StockMovementKind };

function localDayBoundary(day: string): string | undefined {
  if (!day) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('Geçerli bir gün seçin.');
  const [year, month, date] = day.split('-').map(Number);
  // setFullYear avoids Date's special 1900 offset for years 00–99.
  const local = new Date(0);
  local.setFullYear(year, month - 1, date);
  local.setHours(0, 0, 0, 0);
  if (year < 1 || local.getFullYear() !== year || local.getMonth() !== month - 1 || local.getDate() !== date) throw new Error('Geçerli bir yerel gün seçin.');
  const boundary = local.toISOString();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(boundary) || Number(boundary.slice(0, 4)) < 1) throw new Error('Bu gün desteklenen tarih aralığının dışında.');
  return boundary;
}

export function stockHistoryFilters(fromDay: string, untilDay: string, kind: string): MovementFilters {
  const from = localDayBoundary(fromDay), until = localDayBoundary(untilDay);
  if (from && until && until < from) throw new Error('Bitiş günü başlangıç gününden önce olamaz.');
  if (kind && !STOCK_MOVEMENT_KINDS.includes(kind as StockMovementKind)) throw new Error('Geçerli bir hareket türü seçin.');
  return { ...(from ? { from } : {}), ...(until ? { until } : {}), ...(kind ? { kind: kind as StockMovementKind } : {}) };
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function stockHistoryScope(scope: string): string | null {
  const [actorId, role, extra] = scope.split(':');
  return uuid.test(actorId ?? '') && (role === 'admin' || role === 'operator') && extra === undefined ? `${actorId.toLowerCase()}:${role}` : null;
}

export function stockHistoryIdentity(identity: StockHistoryIdentity): StockHistoryIdentity | null {
  if (!uuid.test(identity.variantId)) return null;
  // Only identity is retained. Inventory quantities on an off-page row are not current stock.
  return { variantId: identity.variantId.toLowerCase(), productName: identity.productName, sku: identity.sku, barcode: identity.barcode, options: { ...identity.options } };
}
