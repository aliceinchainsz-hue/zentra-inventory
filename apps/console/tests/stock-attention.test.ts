import assert from 'node:assert/strict';
import test from 'node:test';
import { acceptsStockRead, readStockPage, stockAttentionScope, stockListPath, stockStateMatches, type StockPage, type StockRow } from '../lib/stock-attention.ts';

const id = '821042a5-0070-4e31-a3d5-ce2f8a01a16e';
const productId = '12345678-1234-1234-1234-123456789abc';
const time = '2026-10-02T08:00:00.000001Z';
const row = (overrides: Partial<StockRow> = {}): StockRow => ({ id, productId, productName: 'Kadife', productStatus: 'active', sku: 'SKU %_ İ ', barcode: '001234',
  options: { 'Beden': 'M' }, balance: 10, reserved: 2, safety: 1, allocated: 3, suspended: false, available: 4, capacityGap: 0, createdAt: time, ...overrides });
const page = (item = row(), overrides: Partial<StockPage> = {}): StockPage => ({ items: [item], total: 1, pageCursor: 'current opaque', nextCursor: null, asOf: time,
  summary: { variants: 1, unavailable: item.available === 0 ? 1 : 0, suspended: item.suspended ? 1 : 0, deficit: item.capacityGap > 0 ? 1 : 0 }, ...overrides });

test('whole-catalog rows preserve archived/draft identities, opaque options and extra DTO fields', () => {
  for (const productStatus of ['draft', 'active', 'archived'] as const) {
    const options = JSON.parse('{"":"","Renk İ":"ı %_ ","__proto__":"opaque"}');
    const input = { ...page(row({ id: id.toUpperCase(), productStatus, options })), privateFutureField: { ok: true } };
    assert.equal(readStockPage(input), input);
    assert.equal(readStockPage(input).items[0].options, options);
  }
});

test('signed PG balance and capacity exceeding int32 are accepted without stock coercion', () => {
  const item = row({ balance: -2_147_483_648, reserved: 2_147_483_647, safety: 2_147_483_647, allocated: 2_147_483_647, available: 0, capacityGap: 8_589_934_589 });
  assert.equal(readStockPage(page(item), 'deficit').items[0].balance, -2_147_483_648);
  const max = row({ balance: 2_147_483_647, reserved: 0, safety: 0, allocated: 0, available: 2_147_483_647 });
  assert.equal(readStockPage(page(max)).items[0].available, 2_147_483_647);
});

test('overlapping summary counts are preserved rather than added as disjoint buckets', () => {
  const item = row({ suspended: true, balance: 1, available: 0, capacityGap: 5 });
  const input = page(item, { total: 3, summary: { variants: 3, unavailable: 3, suspended: 3, deficit: 3 } });
  for (const state of ['all', 'unavailable', 'suspended', 'deficit'] as const) assert.equal(readStockPage(input, state), input);
});

test('state predicates distinguish suspended positive stock, exact zero and genuine capacity deficit', () => {
  const suspended = row({ suspended: true, available: 0 });
  assert.equal(stockStateMatches(suspended, 'unavailable'), true);
  assert.equal(stockStateMatches(suspended, 'suspended'), true);
  assert.equal(stockStateMatches(suspended, 'deficit'), false);
  const exact = row({ balance: 6, available: 0 });
  assert.equal(stockStateMatches(exact, 'unavailable'), true);
  assert.equal(stockStateMatches(exact, 'deficit'), false);
  const deficit = row({ balance: 5, available: 0, capacityGap: 1 });
  assert.equal(stockStateMatches(deficit, 'deficit'), true);
});

test('literal Turkish search, spaces, percent, underscore and opaque cursors survive URL encoding', () => {
  const search = ' İ  %_ / SKU ';
  const url = new URL(stockListPath(search, 'suspended', 'opaque +/= %'), 'https://local.invalid');
  assert.equal(url.pathname, '/inventory/stock');
  assert.equal(url.searchParams.get('search'), search);
  assert.equal(url.searchParams.get('cursor'), 'opaque +/= %');
  assert.equal(url.searchParams.get('state'), 'suspended');
  assert.equal(url.searchParams.get('limit'), '50');
  assert.equal(new URL(stockListPath('', 'all'), 'https://local.invalid').searchParams.has('cursor'), false);
  assert.throws(() => stockListPath('x'.repeat(201), 'all'));
  assert.throws(() => stockListPath('', 'all', ''));
});

test('malformed successful items fail before rendering consumed stock/name/options fields', () => {
  for (const item of [null, {}, { ...row(), options: null }, { ...row(), productName: {} }, { ...row(), sku: null }, { ...row(), productStatus: 'future' }, { ...row(), productStatus: ['active'] }]) {
    assert.throws(() => readStockPage({ ...page(), items: [item] }), /Stok yanıtı doğrulanamadı/);
  }
});

test('contradictory availability and capacity results fail closed', () => {
  for (const item of [row({ available: 5 }), row({ capacityGap: 1 }), row({ suspended: true }), row({ balance: 5, available: 0, capacityGap: 0 })]) assert.throws(() => readStockPage(page(item)));
  assert.throws(() => readStockPage(page(), 'unavailable'));
});

test('fractional, overflowing, missing and negative capacity inputs cannot become zero guesses', () => {
  for (const item of [row({ balance: 2_147_483_648 }), row({ reserved: -1 }), row({ safety: 0.1 }), row({ allocated: 2_147_483_648 }), row({ capacityGap: Infinity }), row({ available: NaN }), { ...row(), balance: undefined }]) assert.throws(() => readStockPage(page(item as StockRow)));
});

test('invalid or normalized calendar dates, duplicate variants and cyclic page cursors fail', () => {
  for (const createdAt of ['invalid', '2026-02-30T08:00:00.000000Z', '2026-10-02T08:00:00.000Z']) assert.throws(() => readStockPage(page(row({ createdAt }))));
  assert.throws(() => readStockPage(page(row(), { items: [row(), row({ id: id.toUpperCase() })], total: 2, summary: { variants: 2, unavailable: 0, suspended: 0, deficit: 0 } })));
  assert.throws(() => readStockPage(page(row(), { nextCursor: 'current opaque' })));
});

test('malformed summary, mismatched filtered total and more than fifty rows are rejected', () => {
  for (const summary of [{ variants: 1, unavailable: 0, suspended: 1, deficit: 0 }, { variants: 1, unavailable: 2, suspended: 0, deficit: 0 }, { variants: 1, unavailable: 0, suspended: 0 }, { variants: 1, unavailable: 0, suspended: 0, deficit: 0, extra: 1 }]) assert.throws(() => readStockPage({ ...page(), summary }));
  assert.throws(() => readStockPage(page(row(), { total: 2 })));
  assert.throws(() => readStockPage(page(row({ suspended: true, available: 0 }), { summary: { variants: 1, unavailable: 1, suspended: 0, deficit: 0 } })));
  assert.throws(() => readStockPage({ ...page(), items: Array(51).fill(row()), total: 51, summary: { variants: 51, unavailable: 0, suspended: 0, deficit: 0 } }));
});

test('valid empty catalog is distinct from missing or malformed stock', () => {
  const empty = { items: [], total: 0, pageCursor: 'first', nextCursor: null, asOf: time, summary: { variants: 0, unavailable: 0, suspended: 0, deficit: 0 } };
  assert.equal(readStockPage(empty), empty);
  assert.throws(() => readStockPage({ ...empty, summary: null }));
  assert.throws(() => readStockPage({ ...empty, nextCursor: 'next' }));
});

test('stale page, old actor, cancelled generation, paused and aborted reads cannot apply or expire a newer session', () => {
  const current = { requestId: 'actor-b:query-b:page-one', generation: 9 };
  assert.equal(acceptsStockRead(current, current, false, false), true);
  assert.equal(acceptsStockRead({ requestId: 'actor-a:query-a:page-two', generation: 9 }, current, false, false), false);
  assert.equal(acceptsStockRead({ ...current, generation: 8 }, current, false, false), false);
  assert.equal(acceptsStockRead(current, current, true, false), false);
  assert.equal(acceptsStockRead(current, current, false, true), false);
  assert.equal(stockAttentionScope(`${id.toUpperCase()}:operator`), `${id}:operator`);
  for (const scope of [`${id}:viewer`, `${id}:admin:extra`, 'not-a-session']) assert.equal(stockAttentionScope(scope), null);
});
