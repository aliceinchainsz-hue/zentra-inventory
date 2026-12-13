import assert from 'node:assert/strict';
import test from 'node:test';
import { acceptsSalesRead, readSalesDetail, readSalesReviewPage, readSalesStatusSelection, salesDetailPath, salesReviewPath, salesReviewScope, salesStatusLabel, salesStatusSelection } from '../lib/sales-review.ts';

const uuid = (kind: number, n = 1) => `${kind}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const saleId = uuid(1), variantId = uuid(2), createdAt = '2026-10-02T10:00:00.000Z', expiresAt = '2026-10-02T10:30:00.000Z';
function row(status = 'pending', n = 1) {
  return { id: uuid(1, n), channel: 'website', externalId: null, orderNumber: null, status, totalCents: 5000, createdAt, updatedAt: createdAt, expiresAt };
}
function page(statuses = ['pending']) {
  const counts = new Map<string, number>();
  for (const status of statuses) counts.set(status, (counts.get(status) ?? 0) + 1);
  return { items: statuses.map((status, index) => row(status, index + 1)), total: statuses.length, pageCursor: 'first', nextCursor: null, asOf: '2026-10-02T10:00:00.000000Z',
    summary: { sales: statuses.length, statuses: [...counts].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([status, count]) => ({ status, count })) } };
}
function detail() {
  return { ...row(), lines: [{ id: uuid(3), variantId, externalLineId: null, productName: 'Güncel ürün', sku: 'SKU %_ İ ', barcode: '000AbC', options: { Beden: 'M' }, quantity: 2, unitPriceCents: 2500, appliedQuantity: 0, awaitingQuantity: 0, reservation: { quantity: 2, status: 'active', expiresAt } }],
    movements: [{ id: uuid(4), variantId, sku: 'SKU %_ İ ', productName: 'Güncel ürün', kind: 'web_reserve', delta: 0, reservedDelta: 2, allocatedDelta: 0, balanceAfter: 8, reference: saleId, reason: 'Kaydedilen web rezervasyonu', createdAt }] };
}

test('All and literal empty/all/prototype-looking status codes remain separate controls and queries', () => {
  for (const status of [null, '', 'all', '__proto__', '   ', 'Needs_Review']) {
    assert.equal(readSalesStatusSelection(salesStatusSelection(status)), status);
    const query = new URL(salesReviewPath('', status), 'http://example.test').searchParams;
    assert.equal(query.has('status'), status !== null);
    assert.equal(query.get('status'), status);
  }
  assert.notEqual(salesStatusSelection(null), salesStatusSelection('all'));
});

test('search, exact status and cursor preserve Turkish text, spaces and wildcard-looking literals', () => {
  const search = ' İ %_ sipariş ', status = ' needs_review ', cursor = 'A_b-C123';
  const url = new URL(salesReviewPath(search, status, cursor), 'http://example.test');
  assert.equal(url.pathname, '/orders/review'); assert.equal(url.searchParams.get('limit'), '50');
  assert.equal(url.searchParams.get('search'), search); assert.equal(url.searchParams.get('status'), status); assert.equal(url.searchParams.get('cursor'), cursor);
  assert.throws(() => salesReviewPath('x'.repeat(201), null)); assert.throws(() => readSalesStatusSelection('["status"]'));
});

test('long stored status is readable with full count in All but cannot become a truncated query', () => {
  const status = 'x'.repeat(201), value = page([status]);
  assert.equal(readSalesReviewPage(value).items[0].status, status); assert.equal(readSalesReviewPage(value).summary.statuses[0].status, status);
  assert.throws(() => salesReviewPath('', status)); assert.throws(() => readSalesStatusSelection(salesStatusSelection(status)));
});

test('only exact service-emitted codes receive known labels; raw case/space/blank codes keep visible identity', () => {
  assert.equal(salesStatusLabel('paid'), 'Ödendi'); assert.equal(salesStatusLabel('needs_review'), 'İnceleme bekliyor');
  assert.equal(salesStatusLabel('confirmed'), 'Doğrulandı');
  for (const raw of ['PAID', 'Needs_Review', ' paid ', '', '   ', 'all', '__proto__', 'cancelled']) assert.equal(salesStatusLabel(raw), JSON.stringify(raw));
});

test('whole-search counts remain present before a selected status and bounded page', () => {
  const value = { ...page(['paid']), total: 49, nextCursor: 'second', summary: { sales: 100, statuses: [{ status: 'needs_review', count: 51 }, { status: 'paid', count: 49 }] } };
  const selected = readSalesReviewPage(value, 'paid');
  assert.equal(selected.total, 49); assert.equal(selected.items.length, 1); assert.deepEqual(selected.summary.statuses, value.summary.statuses); assert.equal(selected.summary.sales, 100);
  assert.equal(readSalesReviewPage({ ...value, total: 100 }).total, 100);
});

test('unknown and blank raw states participate in an exact array partition without object-key merging', () => {
  const value = page(['', '__proto__', 'all', 'confirmed', 'needs_review', 'paid', ' pending ']);
  assert.equal(readSalesReviewPage(value).summary.sales, 7);
  for (const facet of value.summary.statuses) {
    const selected = { ...value, items: value.items.filter(item => item.status === facet.status), total: facet.count };
    assert.equal(readSalesReviewPage(selected, facet.status).items[0].status, facet.status);
  }
});

test('corrupt, duplicate, unsorted or contradictory status counts fail before display', () => {
  const value = page(['paid']);
  for (const summary of [null, {}, { sales: 1, statuses: { paid: 1 } }, { sales: 2, statuses: [{ status: 'paid', count: 1 }] },
    { sales: 2, statuses: [{ status: 'paid', count: 1 }, { status: 'paid', count: 1 }] }, { sales: 2, statuses: [{ status: 'paid', count: 1 }, { status: 'needs_review', count: 1 }] },
    { sales: 1, statuses: [{ status: ['paid'], count: 1 }] }, { sales: 1, statuses: [{ status: 'paid', count: 0 }] }]) assert.throws(() => readSalesReviewPage({ ...value, summary }));
  assert.throws(() => readSalesReviewPage({ ...value, total: 0 })); assert.throws(() => readSalesReviewPage(value, 'pending'));
});

test('malformed list items, wrong selected states and duplicate UUIDs cannot masquerade as a valid page', () => {
  const value = page(['paid']);
  for (const item of [null, {}, { ...value.items[0], createdAt: 'bad' }, { ...value.items[0], status: ['paid'] }, { ...value.items[0], totalCents: '5000' }]) assert.throws(() => readSalesReviewPage({ ...value, items: [item] }));
  assert.throws(() => readSalesReviewPage({ ...page(['paid', 'paid']), items: [row('paid'), { ...row('paid'), id: saleId.toUpperCase() }] }));
  assert.throws(() => readSalesReviewPage(page(Array(51).fill('paid'))));
});

test('cursor/time envelope rejects empty navigation, self-next and nonexistent dates', () => {
  const value = page();
  for (const change of [{ pageCursor: '' }, { nextCursor: 'first' }, { asOf: '2026-02-30T10:00:00.000000Z' }, { asOf: createdAt }, { items: [], nextCursor: 'second' }]) assert.throws(() => readSalesReviewPage({ ...value, ...change }));
  assert.deepEqual(readSalesReviewPage(page([])).summary, { sales: 0, statuses: [] });
});

test('both active staff roles are accepted while malformed actor/role scopes are blocked', () => {
  for (const role of ['admin', 'operator']) assert.equal(salesReviewScope(`${saleId.toUpperCase()}:${role}`), `${saleId}:${role}`);
  for (const scope of ['', 'not-uuid:admin', `${saleId}:viewer`, `${saleId}:admin:extra`]) assert.equal(salesReviewScope(scope), null);
});

test('full website detail binds exact target and preserves its recorded line/reservation/movement', () => {
  const value = detail(), selected = readSalesDetail(value, saleId.toUpperCase());
  assert.deepEqual(selected, value); assert.equal(selected.lines[0].unitPriceCents, 2500); assert.equal(selected.movements[0].reservedDelta, 2);
  assert.equal(salesDetailPath(saleId.toUpperCase()), `/orders/${saleId}`);
  assert.throws(() => readSalesDetail(value, uuid(1, 2))); assert.throws(() => salesDetailPath('bad'));
});

test('matching-id malformed details fail locally rather than reaching lines/map/date rendering', () => {
  const value = detail();
  for (const invalid of [null, {}, { id: saleId }, { ...value, lines: null }, { ...value, movements: null }, { ...value, lines: [{}] }, { ...value, lines: [null] }]) {
    assert.throws(() => readSalesDetail(invalid, saleId), /Satış ayrıntısı doğrulanamadı/);
  }
});

test('external unknown mappings/quantity and zero observed price remain readable without payment or stock guesses', () => {
  const value = detail();
  const external = { ...value, channel: 'trendyol', totalCents: null, externalId: JSON.stringify(['s'.repeat(200), 'o'.repeat(200)]), status: 'confirmed',
    lines: [{ ...value.lines[0], variantId: null, externalLineId: 'opaque %_ ', productName: null, sku: null, barcode: null, quantity: null, unitPriceCents: 0, appliedQuantity: 3, awaitingQuantity: 1, reservation: null }] };
  const selected = readSalesDetail(external, saleId);
  assert.equal(selected.totalCents, null); assert.equal(selected.lines[0].quantity, null); assert.equal(selected.lines[0].unitPriceCents, 0); assert.equal(selected.status, 'confirmed');
  assert.equal(selected.externalId, external.externalId);
});

test('applied quantity above observed quantity is a legitimate review record', () => {
  const value = detail(); value.lines[0].quantity = 1; value.lines[0].appliedQuantity = 5;
  assert.equal(readSalesDetail({ ...value, status: 'needs_review' }, saleId).lines[0].appliedQuantity, 5);
});

test('signed PostgreSQL movement extrema and negative reserve/allocation deltas are retained', () => {
  const value = detail(); value.movements[0] = { ...value.movements[0], delta: -2147483648, balanceAfter: -2147483648, reservedDelta: -2, allocatedDelta: -3 };
  assert.deepEqual(readSalesDetail(value, saleId).movements, value.movements);
  assert.throws(() => readSalesDetail({ ...value, movements: [{ ...value.movements[0], delta: -2147483649 }] }, saleId));
});

test('opaque option keys/empty values and many entries are preserved without prototype or count policy', () => {
  const value = detail();
  const literal = JSON.parse('{"":"","__proto__":"opaque","İ %_":"  "}');
  Object.assign(literal, Object.fromEntries(Array.from({ length: 80 }, (_, index) => [`k${index}`, 'value'])));
  value.lines[0].options = literal;
  const selected = readSalesDetail(value, saleId);
  assert.equal(selected.lines[0].options, literal); assert.equal(selected.lines[0].options.__proto__, 'opaque'); assert.equal(Object.keys(selected.lines[0].options).length, 83);
});

test('consumed malformed option/numeric/reservation and date fields are rejected', () => {
  const value = detail(), line = value.lines[0];
  for (const change of [{ options: null }, { options: { size: 1 } }, { quantity: -1 }, { unitPriceCents: -1 }, { appliedQuantity: '2' }, { awaitingQuantity: -1 },
    { reservation: {} }, { reservation: { ...line.reservation, expiresAt: '2026-02-30T10:00:00.000Z' } }]) assert.throws(() => readSalesDetail({ ...value, lines: [{ ...line, ...change }] }, saleId));
  assert.throws(() => readSalesDetail({ ...value, updatedAt: 'invalid' }, saleId));
});

test('additional DTO fields are accepted but cannot enter the consumed detail projection', () => {
  const value = detail();
  const selected = readSalesDetail({ ...value, privateSession: 'fixture', lines: [{ ...value.lines[0], providerPayload: 'fixture' }], movements: [{ ...value.movements[0], extra: 'fixture' }] }, saleId);
  assert.deepEqual(selected, value); assert.equal(Object.hasOwn(selected, 'privateSession'), false); assert.equal(Object.hasOwn(selected.lines[0], 'providerPayload'), false);
});

test('late same-target or same-query replies cannot land after reset, actor ABA, pause or abort', () => {
  const old = { requestId: 'actor-a/paid/epoch-1', generation: 4 }, returnedA = { requestId: 'actor-a/paid/epoch-3', generation: 8 };
  assert.equal(acceptsSalesRead(old, returnedA, false, false), false);
  assert.equal(acceptsSalesRead(old, { ...old, generation: 5 }, false, false), false);
  assert.equal(acceptsSalesRead(old, old, true, false), false); assert.equal(acceptsSalesRead(old, old, false, true), false);
  assert.equal(acceptsSalesRead(returnedA, returnedA, false, false), true);
});
