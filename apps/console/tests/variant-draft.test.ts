import test from 'node:test';
import assert from 'node:assert/strict';
import { buildVariantBody, validVariantCreation, type VariantDraft } from '../lib/variant-draft.ts';

const productId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', variantId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
function draft(): VariantDraft { return { sku: ' MiXeD SKU ', barcode: '000AbC-01', price: '149,90', listPrice: '', vat: '10', origin: 'TR', options: [{ key: 'Beden', value: ' 36 ' }, { key: 'fit', value: '' }] }; }
test('variant draft preserves opaque identities and option values while converting the entered prices', () => {
  const body = buildVariantBody(draft(), 4);
  assert.deepEqual(body, { version: 4, sku: ' MiXeD SKU ', barcode: '000AbC-01', options: { Beden: ' 36 ', fit: '' }, priceCents: 14990, listPriceCents: 14990, vatRate: 10, origin: 'TR' });
  assert.equal('initialStock' in body, false);
});
test('variant draft rejects duplicate keys, unsupported money/VAT/origin and unusable identity before dispatch', () => {
  for (const value of [
    { ...draft(), sku: ' ' }, { ...draft(), barcode: 'not a barcode' }, { ...draft(), price: '0' }, { ...draft(), price: '1000000,01' },
    { ...draft(), listPrice: '1,00' }, { ...draft(), vat: '8' }, { ...draft(), origin: 'tr' },
    { ...draft(), options: [{ key: 'size', value: 'S' }, { key: 'size', value: 'M' }] }, { ...draft(), options: [{ key: '', value: 'M' }] },
  ]) assert.throws(() => buildVariantBody(value, 4));
  assert.throws(() => buildVariantBody(draft(), 0));
});
test('a replayed creation DTO may carry its original parent version and must still match every created field', () => {
  const body = buildVariantBody(draft(), 9);
  const response = { productId, version: 5, variant: { ...body, id: variantId, version: 1, balance: 0, reserved: 0, safety: 0, allocated: 0, available: 0, trendyolStatus: 'not_connected' } };
  assert.equal(validVariantCreation(response, productId.toUpperCase(), body), true);
  for (const value of [
    {}, { ...response, productId: variantId }, { ...response, version: '5' },
    { ...response, variant: { ...response.variant, id: 'invalid' } }, { ...response, variant: { ...response.variant, sku: body.sku.trim() } },
    { ...response, variant: { ...response.variant, barcode: body.barcode.toLowerCase() } }, { ...response, variant: { ...response.variant, options: { Beden: '36' } } },
    { ...response, variant: { ...response.variant, balance: 1 } }, { ...response, variant: { ...response.variant, allocated: 1 } },
    { ...response, variant: { ...response.variant, trendyolStatus: 'connected' } }, { ...response, variant: { ...response.variant, priceCents: 1 } },
  ]) assert.equal(validVariantCreation(value, productId, body), false);
});
