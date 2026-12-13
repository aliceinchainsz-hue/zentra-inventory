import { toCents, toInteger } from './domain.ts';

export type OptionDraft = { key: string; value: string };
export type VariantDraft = { sku: string; barcode: string; price: string; listPrice: string; vat: string; origin: string; options: OptionDraft[] };
export type VariantBody = { version: number; sku: string; barcode: string; options: Record<string, string>; priceCents: number; listPriceCents: number; vatRate: number; origin: string };
export type VariantCreation = { productId: string; version: number; variant: { id: string; sku: string; barcode: string; options: Record<string, string>; priceCents: number; listPriceCents: number; vatRate: number; origin: string; balance: number; reserved: number; safety: number; allocated: number; available: number; version: number; trendyolStatus: string } };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

export function buildVariantBody(draft: VariantDraft, version: number): VariantBody {
  if (!Number.isSafeInteger(version) || version < 1) throw new Error('Ürün sürümü okunamadı; sayfayı yenileyin.');
  if (!draft.sku.trim() || draft.sku.length > 100) throw new Error('SKU zorunludur ve en fazla 100 karakter olabilir.');
  if (!/^[\p{L}\p{N}._-]+$/u.test(draft.barcode) || draft.barcode.length > 40) throw new Error('Barkod zorunludur; en fazla 40 harf, rakam, nokta, alt çizgi veya tire içerebilir.');
  const priceCents = toCents(draft.price), listPriceCents = draft.listPrice ? toCents(draft.listPrice) : priceCents;
  if (priceCents > 100000000 || listPriceCents > 100000000) throw new Error('Fiyat desteklenen sınırı aşıyor.');
  if (listPriceCents < priceCents) throw new Error('Liste fiyatı satış fiyatından düşük olamaz.');
  const vatRate = toInteger(draft.vat);
  if (![0, 1, 10, 20].includes(vatRate)) throw new Error('KDV 0, 1, 10 veya 20 olmalı.');
  if (!/^[A-Z]{2}$/.test(draft.origin)) throw new Error('Menşei iki büyük harfli ülke kodu olmalı.');
  const entries: Array<[string, string]> = [], keys = new Set<string>();
  for (const option of draft.options) {
    if (!option.key && !option.value) continue;
    if (!option.key || option.key.length > 40 || option.value.length > 100) throw new Error('Seçenek adı 1–40, değeri en fazla 100 karakter olmalı.');
    if (keys.has(option.key)) throw new Error('Her seçenek adı yalnız bir kez kullanılmalı.');
    keys.add(option.key); entries.push([option.key, option.value]);
  }
  return { version, sku: draft.sku, barcode: draft.barcode, options: Object.fromEntries(entries), priceCents, listPriceCents, vatRate, origin: draft.origin };
}

export function validVariantCreation(value: unknown, productId: string, body: VariantBody): value is VariantCreation {
  if (!record(value) || typeof value.productId !== 'string' || value.productId.toLowerCase() !== productId.toLowerCase() || !Number.isSafeInteger(value.version) || Number(value.version) < 2 || !record(value.variant)) return false;
  const variant = value.variant;
  if (typeof variant.id !== 'string' || !uuid.test(variant.id) || !record(variant.options) || Object.values(variant.options).some(option => typeof option !== 'string')) return false;
  const pairs = (options: Record<string, unknown>) => JSON.stringify(Object.entries(options).sort(([a], [b]) => a.localeCompare(b)));
  return variant.sku === body.sku && variant.barcode === body.barcode && pairs(variant.options) === pairs(body.options)
    && variant.priceCents === body.priceCents && variant.listPriceCents === body.listPriceCents && variant.vatRate === body.vatRate && variant.origin === body.origin
    && variant.balance === 0 && variant.reserved === 0 && variant.safety === 0 && variant.allocated === 0 && variant.available === 0 && variant.version === 1 && variant.trendyolStatus === 'not_connected';
}
