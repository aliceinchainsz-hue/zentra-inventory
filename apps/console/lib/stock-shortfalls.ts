// Stock shortfall (INV-002) and Trendyol price policy (INV-005) client contracts.
// Pure functions: every API reply is validated before it reaches the UI.
export type StockShortfall = { id: string; variantId: string; productId: string; sku: string; barcode: string; productName: string; kind: string; reference: string; quantity: number; settled: number; open: number; balance: number; detail: string; createdAt: string; resolvedAt: string | null };
export type SettleResult = { ok: true; settled: number; open: number };
export type PricePolicyResult = { ok: true; variantId: string; linked: boolean; changed: boolean; trendyolPriceCents: number; trendyolListPriceCents: number; priceJobId: string | null };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const text = (v: unknown, max = 500) => typeof v === 'string' && v.length <= max;
const object = (v: unknown): Record<string, unknown> | null => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;

export function readShortfalls(value: unknown): StockShortfall[] {
  const items = object(value)?.items;
  if (!Array.isArray(items) || items.length > 500) throw new Error('Stok açığı listesi doğrulanamadı.');
  return items.map(raw => {
    const r = object(raw);
    if (!r || !UUID.test(String(r.id)) || !UUID.test(String(r.variantId)) || !UUID.test(String(r.productId)) || !text(r.sku, 100) || !text(r.barcode, 40) || !text(r.productName, 300) || !text(r.kind, 80) || !text(r.reference, 300)
      || !count(r.quantity) || !count(r.settled) || !count(r.open) || !count(r.balance) || (r.settled as number) > (r.quantity as number) || (r.open as number) !== (r.quantity as number) - (r.settled as number)
      || !text(r.detail, 1000) || !text(r.createdAt, 40) || !(r.resolvedAt === null || text(r.resolvedAt, 40))) throw new Error('Stok açığı kaydı doğrulanamadı.');
    return r as unknown as StockShortfall;
  });
}
export function readSettle(value: unknown): SettleResult {
  const r = object(value);
  if (!r || r.ok !== true || !count(r.settled) || !count(r.open)) throw new Error('Stok açığı kapatma sonucu doğrulanamadı.');
  return { ok: true, settled: r.settled as number, open: r.open as number };
}
export function readPricePolicy(value: unknown, variantId: string, linked: boolean): PricePolicyResult {
  const r = object(value);
  if (!r || r.ok !== true || r.variantId !== variantId || r.linked !== linked || typeof r.changed !== 'boolean' || !count(r.trendyolPriceCents) || !count(r.trendyolListPriceCents) || !(r.priceJobId === null || UUID.test(String(r.priceJobId)))) throw new Error('Fiyat politikası sonucu doğrulanamadı.');
  return r as unknown as PricePolicyResult;
}
/** What the "settle" button can do right now (stock that is physically present). */
export function settleable(item: Pick<StockShortfall, 'open' | 'balance'>): number { return Math.min(item.open, item.balance); }
export const shortfallKindText: Record<string, string> = { trendyol_sale_stock_shortfall: 'Trendyol satışı', paid_stock_shortfall: 'Web geç ödeme', count_shortfall: 'Sayım / taşıma' };
