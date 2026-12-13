import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductSchema } from '../src/catalog.js';

const product = { name: 'TEST Görsel', brand: 'TEST', category: 'TEST', modelCode: 'TEST', variants: [{ sku: 'TEST', barcode: '00001', priceCents: 150000 }] };
test('catalogue image validation rejects credentials, malformed schemes, control text and local traversal before persistence', () => {
  for (const image of ['https://', 'https://user:secret@example.invalid/photo.jpg', 'http://example.invalid/photo.jpg', '//example.invalid/photo.jpg', 'javascript:alert(1)', 'https://example.invalid\\private', 'https://example.invalid/\nphoto.jpg', ' https://example.invalid/photo.jpg', 'https://example.invalid/\u202ephoto.jpg', '/images/../private.jpg', '/images/%2e%2e/private.jpg']) {
    assert.equal(createProductSchema.safeParse({ ...product, images: [image] }).success, false, `Unexpected accepted image: ${image}`);
  }
});
test('catalogue image validation preserves exact supported local and parsed HTTPS addresses', () => {
  const images = ['/images/kadife-1.jpg', 'https://cdn.example.invalid/dress.jpg?size=large', 'HTTPS://cdn.example.invalid/elbise.jpg'];
  const parsed = createProductSchema.parse({ ...product, images });
  assert.deepEqual(parsed.images, images);
});
