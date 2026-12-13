export type User = { id: string; email: string; name: string; role: string; capabilities?: ('catalog.edit'|'price.edit'|'stock.adjust'|'channel.publish')[] };
export type Variant = {
  id: string; sku: string; barcode: string; options: Record<string, string>;
  priceCents: number; listPriceCents: number | null; trendyolPriceCents?: number; trendyolListPriceCents?: number; trendyolPriceLinked?: boolean; vatRate: number; origin: string;
  balance: number; reserved: number; safety: number; allocated: number; available: number; version: number; suspended?: boolean; trendyolStatus?: string;
};
export type Product = {
  id: string; name: string; description: string; brand: string; category: string;
  managedNewProduct?:boolean;publicSiteStatus?:unknown;trendyolContentPending?:boolean;inventoryArchived?:boolean;channelOverrides?:{website?:{title?:string;description?:string;images?:string[]};trendyol?:{title?:string;description?:string;images?:string[]}};
  modelCode: string; status: string; websitePublished: boolean; trendyolDesired?: boolean; images: string[]; variants: Variant[]; version: number;
};
export type Movement = { id: string; variantId?: string; sku: string; productName: string; kind: string; delta: number; reservedDelta?: number; allocatedDelta?: number; balanceAfter: number; reference?: string; reason: string; createdAt: string };
export type OrderSummary = { id: string; channel: string; externalId: string | null; orderNumber?: string | null; status: string; totalCents: number | null; createdAt: string; expiresAt?: string | null; updatedAt?: string };
export type OrderLine = { id: string; variantId: string | null; externalLineId: string | null; productName: string | null; sku: string | null; barcode: string | null; options: Record<string, string>; quantity: number | null; unitPriceCents: number | null; appliedQuantity: number; awaitingQuantity: number; reservation: { quantity: number; status: string; expiresAt: string } | null };
export type OrderDetail = OrderSummary & { lines: OrderLine[]; movements: Movement[] };
export type SyncJob = { id: string; kind: string; status: string; channel: string; createdAt: string; lastError: string | null; attempts: number; phase?: string; batchId?: string | null; batchSummary?: unknown };
export type Settings = { websitePublication?:unknown;trendyol: { configured: boolean; writesEnabled: boolean;environment?:'stage'|'production';ordersEnabled?:boolean;readsEnabled?:boolean;paused?:boolean;accountBound?:boolean;mode?:string;credentialsConfigured?:boolean;lastSuccess?:unknown;heartbeat?:unknown;orderImport?:{enabled?:boolean} }; payment: { mode: string }; environment: string };
export type Dashboard = { products: number; variants: number; stockUnits: number; availableUnits: number; openIssues: number; pendingJobs: number };

export function toCents(input: string): number {
  const normalized = input.trim().replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(normalized)) throw new Error('Fiyat, en fazla iki ondalık basamaklı pozitif bir tutar olmalı.');
  const [whole, fractional = ''] = normalized.split('.');
  const result = Number(whole) * 100 + Number(fractional.padEnd(2, '0'));
  if (!Number.isSafeInteger(result) || result <= 0) throw new Error('Geçerli, sıfırdan büyük bir fiyat girin.');
  return result;
}
export function toInteger(input: string, allowNegative = false): number {
  if (!(allowNegative ? /^[+-]?\d+$/ : /^\d+$/).test(input.trim())) throw new Error('Adet tam sayı olmalı.');
  const value = Number(input);
  if (!Number.isSafeInteger(value)) throw new Error('Adet izin verilen aralığın dışında.');
  return value;
}
export const money = (cents: number) => new Intl.NumberFormat('tr-TR', { style: 'currency', currency: 'TRY' }).format(cents / 100);
export const dateTime = (value: string) => new Intl.DateTimeFormat('tr-TR', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Istanbul' }).format(new Date(value));
export const statusText = (value: string) => ({
  DRAFT: 'Taslak', ACTIVE: 'Aktif', ARCHIVED: 'Arşivli', PENDING: 'Bekliyor', RUNNING: 'İşleniyor',
  PROCESSING: 'İşleniyor', SUCCEEDED: 'Tamamlandı', COMPLETED: 'Tamamlandı', FAILED: 'Hata',
  BLOCKED: 'İşlem durduruldu', RETRY: 'Tekrar denenecek', RETRYING: 'Tekrar denenecek',
  PARTIAL_FAILED: 'Kısmi hata', POLLING: 'Toplu sonuç bekleniyor', VERIFYING: 'Doğrulanıyor', DISPATCHING: 'Gönderiliyor',
  SAFETY_STOPPED:'Güvenlik durdurması',
  UNKNOWN: 'Sonucu belirsiz', SUPERSEDED: 'Yeni işlemle değiştirildi', DISABLED: 'Devre dışı',
  WEBSITE: 'Web sitesi', TRENDYOL: 'Trendyol', INITIAL: 'Başlangıç', ADJUSTMENT: 'Düzeltme',
  SALE: 'Satış', RETURN: 'Geri giriş', OPENING: 'Açılış', MANUAL_ADJUSTMENT: 'Manuel düzeltme',
  RECEIPT_IN: 'Mal kabulü', 'STOCK.RECEIPT': 'Mal kabulü',
  ALLOCATION_HOLD: 'Kanal kapasitesi', ALLOCATION_INCREASE: 'Tahsis artırımı', ALLOCATION_REDUCE: 'Tahsis azaltımı',
  RESERVE: 'Web rezervasyonu', RELEASE: 'Rezervasyon çözümü', MANUAL_REVIEW: 'İnceleme gerekli', PUBLISH: 'Yayınlama',
  ARCHIVE: 'Arşivleme', PRICE: 'Fiyat', CONTENT: 'Ürün içeriği', NOT_CONNECTED: 'Bağlantı yok',
  AWAITING_PAYMENT: 'Ödeme bekliyor', PAID: 'Ödendi', CONFIRMED: 'Doğrulandı', CANCELLED: 'İptal edildi',
  NEEDS_REVIEW: 'İnceleme bekliyor', EXPIRED: 'Süresi doldu', CONSUMED: 'Kullanıldı', RELEASED: 'Serbest bırakıldı',
  WEB_RESERVE: 'Web rezervasyonu', WEB_RELEASE: 'Rezervasyon çözümü', WEB_EXPIRE: 'Rezervasyon süresi doldu', WEBSITE_SALE: 'Web satışı', TRENDYOL_SALE: 'Trendyol satışı',
  PENDING_APPROVAL: 'Onay bekliyor', REJECTED: 'Reddedildi', ON_SALE: 'Satışta', NOT_ON_SALE: 'Satışa kapalı', APPROVED: 'Onaylı', LOCKED: 'Kilitli',
}[value.toUpperCase()] ?? value);
