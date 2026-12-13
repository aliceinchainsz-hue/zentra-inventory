import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readStaffPage, staffListPath, type StaffListResource } from '../lib/staff-list.ts';

const variant = {
  id: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA', sku: 'MiXeD-000', barcode: '000AbC',
  options: { ' BEDEN ': '', 'Özel🌺': 'I\u0307', ['__proto__']: 'literal key' }, priceCents: 10000, listPriceCents: null,
  vatRate: 20, origin: 'TR', balance: -7, reserved: 1, safety: 0, allocated: 2, available: 0, version: 2,
  suspended: true, trendyolStatus: 'unknown_future_state', opaqueExtra: { preserved: true },
};
const product = { id: 'product-1', name: ' İpek ürün ', description: '', brand: 'ZN', category: 'Elbise', modelCode: 'MODEL', status: 'future_status', websitePublished: false, trendyolDesired: true, images: ['/images/kadife.jpg'], variants: [variant], version: 3, createdAt: '2026-10-01T12:00:00Z', extra: { privateDtoExtension: true } };
const order = { id: 'order-1', channel: 'future_channel', externalId: null, orderNumber: null, status: 'future_status', totalCents: null, createdAt: '2026-10-01T12:00:00Z', expiresAt: null, updatedAt: '2026-10-01T12:10:00Z', sellerId: 'private-dto-extra' };
const movement = { id: 'movement-1', variantId: variant.id, sku: variant.sku, productName: product.name, kind: 'future_movement', delta: -12, reservedDelta: -2, allocatedDelta: -3, balanceAfter: -7, reference: null, reason: 'Count adjustment', createdAt: '2026-10-01T12:00:00Z' };
const audit = { id: 'audit-1', action: 'future.action', entityId: null, actorName: null, createdAt: '2026-10-01T12:00:00Z', detail: [null, { arbitrary: { nested: ['value', 7, false] } }], extra: true };
const issue = { id: 'issue-1', variant_id: null, productId: null, productName: null, sku: null, reference: 'ISSUE-1', kind: 'unknown_variant', detail: 'Unmatched item', resolved_at: null, created_at: '2026-10-01T12:00:00Z', extra: true };
const envelope = (items: unknown[]) => ({ items, total: Math.max(901, items.length), pageCursor: 'current.signed', nextCursor: 'next.signed', asOf: '2026-10-01T12:00:00.123456Z' });
const page = envelope([product]);

test('literal search survives transport, including Turkish, spaces and wildcard-looking characters', () => {
  const search = '  İpek % _ + &/Çiçek  ';
  const url = new URL(staffListPath('/products', { search, cursor: 'signed+cursor/with=padding' }), 'http://localhost/api/');
  assert.equal(url.searchParams.get('search'), search);
  assert.equal(url.searchParams.get('cursor'), 'signed+cursor/with=padding');
  assert.equal(url.searchParams.get('limit'), '50');
  assert.equal(url.searchParams.has('asOf'), false);
  assert.equal(url.searchParams.has('pageCursor'), false);
});

test('a fresh reader omits cursor while movement filters use variantId', () => {
  const url = new URL(staffListPath('/inventory/movements', { variantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }), 'http://localhost');
  assert.equal(url.searchParams.has('cursor'), false);
  assert.equal(url.searchParams.has('search'), false);
  assert.equal(url.searchParams.get('variantId'), 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
});

test('server total is retained independently of a page and its current-page token', () => {
  assert.strictEqual(readStaffPage('/products', page), page);
  const empty = { ...page, items: [], total: 0, nextCursor: null };
  assert.strictEqual(readStaffPage('/products', empty), empty);
});

test('legacy or malformed successful list responses never become a fabricated empty or complete list', () => {
  for (const value of [
    { items: [] }, { ...page, total: -1 }, { ...page, total: 0 }, { ...page, total: 1.5 },
    { ...page, pageCursor: '' }, { ...page, nextCursor: undefined }, { ...page, nextCursor: 12 },
    { ...page, asOf: '2026-10-01T12:00:00Z' }, { ...page, asOf: '2026-99-01T12:00:00.000000Z' },
    { ...page, items: Array.from({ length: 51 }, () => product) },
  ]) assert.throws(() => readStaffPage('/products', value), /Liste yanıtı doğrulanamadı/);
});

const malformed: Record<StaffListResource, unknown[]> = {
  '/products': [
    { ...product, variants: null }, { ...product, variants: [null] }, { ...product, variants: [{}] },
    { ...product, images: null }, { ...product, images: [null] }, { ...product, name: {} }, { ...product, status: null },
    { ...product, variants: [{ ...variant, options: null }] }, { ...product, variants: [{ ...variant, options: [] }] },
    { ...product, variants: [{ ...variant, options: { color: {} } }] }, { ...product, variants: [{ ...variant, balance: '20' }] },
    { ...product, variants: [{ ...variant, priceCents: Number.NaN }] }, { ...product, variants: [{ ...variant, version: null }] },
    { ...product, variants: [{ ...variant, suspended: 'yes' }] }, { ...product, websitePublished: 'true' },
  ],
  '/orders': [
    { ...order, channel: null }, { ...order, totalCents: '100' }, { ...order, totalCents: {} },
    { ...order, externalId: [] }, { ...order, orderNumber: 17 }, { ...order, createdAt: 'not-a-date' },
    { ...order, expiresAt: 'not-a-date' }, { ...order, updatedAt: {} },
  ],
  '/inventory/movements': [
    { ...movement, productName: {} }, { ...movement, kind: null }, { ...movement, delta: '12' },
    { ...movement, balanceAfter: Number.POSITIVE_INFINITY }, { ...movement, reservedDelta: null },
    { ...movement, allocatedDelta: {} }, { ...movement, reference: [] }, { ...movement, createdAt: 'not-a-date' },
  ],
  '/audit': [
    { ...audit, action: {} }, { ...audit, actorName: [] }, { ...audit, entityId: 12 }, { ...audit, createdAt: 'not-a-date' },
  ],
  '/inventory/issues': [
    { ...issue, variant_id: {} }, { ...issue, productId: [] }, { ...issue, productName: {} },
    { ...issue, sku: [] }, { ...issue, detail: {} }, { ...issue, created_at: 'not-a-date' }, { ...issue, resolved_at: 'not-a-date' },
  ],
};

for (const resource of Object.keys(malformed) as StaffListResource[]) {
  test(`${resource}: malformed 200 items are rejected before the UI can dereference them`, () => {
    for (const item of [null, {}, [], 42, ...malformed[resource]]) {
      assert.throws(() => readStaffPage(resource, envelope([item])), /Liste yanıtı doğrulanamadı/);
    }
  });
}

test('full legitimate DTOs preserve negative physical balances/deltas, unknown money, option keys and extras without canonicalization', () => {
  const cases: [StaffListResource, unknown[]][] = [
    ['/products', [product]], ['/orders', [order, { ...order, channel: 'website', totalCents: 12000, externalId: 'External-000', orderNumber: 'Order-000', expiresAt: '2026-10-01T12:15:00Z' }]],
    ['/inventory/movements', [movement, { ...movement, reference: 'ORDER-000' }]],
    ['/audit', [audit, { ...audit, detail: 'An arbitrary JSON string' }, { ...audit, detail: null }]],
    ['/inventory/issues', [issue, { ...issue, variant_id: variant.id, productId: product.id, productName: product.name, sku: variant.sku }]],
  ];
  for (const [resource, items] of cases) { const value = envelope(items); assert.strictEqual(readStaffPage(resource, value), value); }
  assert.equal(variant.balance, -7); assert.equal(movement.delta, -12); assert.equal(movement.balanceAfter, -7);
  assert.equal(order.totalCents, null); assert.equal(variant.options[' BEDEN '], ''); assert.equal(variant.options['Özel🌺'], 'I\u0307');
  assert.equal(variant.options.__proto__, 'literal key');
});

test('nested product arrays stay bounded without adding stricter business rules to valid variants', () => {
  const largest = { ...product, variants: Array.from({ length: 200 }, () => variant), images: Array.from({ length: 8 }, () => '/images/kadife.jpg'), description: 'x'.repeat(30000) };
  assert.strictEqual(readStaffPage('/products', envelope([largest])).items[0], largest);
  assert.throws(() => readStaffPage('/products', envelope([{ ...largest, variants: [...largest.variants, variant] }])), /Liste yanıtı doğrulanamadı/);
  assert.throws(() => readStaffPage('/products', envelope([{ ...largest, images: [...largest.images, '/images/kadife.jpg'] }])), /Liste yanıtı doğrulanamadı/);
});
