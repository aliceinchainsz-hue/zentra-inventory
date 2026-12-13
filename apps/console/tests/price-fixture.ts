import type { PriceExpected, PriceResult } from '../lib/price-contract.ts';

export const priceActor = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const priceParent = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const priceVariant = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
export const priceKey = 'DDDDDDDD-DDDD-4DDD-8DDD-DDDDDDDDDDDD';
export const priceJob = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
export const priceForeign = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
export const priceIntent = { priceCents: 14990, listPriceCents: 15990 };
export const expectedPrice = (signature: string): PriceExpected => ({ actorId: priceActor, productId: priceParent, variantId: priceVariant, key: priceKey, signature });
export const priceResultFixture = (): PriceResult => ({ ok: true, actorId: priceActor, productId: priceParent, variantId: priceVariant, idempotencyKey: priceKey, changed: true, intent: { ...priceIntent }, before: { priceCents: 10000, listPriceCents: 11000, version: 2, productVersion: 4 }, after: { ...priceIntent, version: 3, productVersion: 5 }, priceJobId: priceJob });
export const priceProductFixture = () => ({ id: priceParent, name: 'Fiyat ürünü <img src=x onerror=window.priceInjected=true>', description: '', brand: 'ZN', category: 'Elbise', modelCode: 'SYNTHETIC-PRICE', status: 'active', websitePublished: true, images: [], version: 4, variants: [{ id: priceVariant, sku: 'MiXeD-SKU ', barcode: '000AbC', options: JSON.parse('{"size":"M","color":"Siyah","__proto__":"literal","":""}') as Record<string, string>, priceCents: 10000, listPriceCents: 11000, vatRate: 10, origin: 'TR', balance: 4, reserved: 1, allocated: 1, safety: 1, available: 1, version: 2, suspended: false }] });
