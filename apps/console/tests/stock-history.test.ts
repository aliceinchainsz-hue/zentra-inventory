import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readStaffPage, staffListPath } from '../lib/staff-list.ts';
import { stockHistoryIdentity, stockHistoryScope } from '../lib/stock-history.ts';

const a = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const b = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const movement = { id: 'movement-1', variantId: a, sku: 'MiXeD-000', productName: ' İpek ürün ', kind: 'receipt_in', delta: 3, reservedDelta: 0, allocatedDelta: 0, balanceAfter: -7, reference: b, reason: ' Giriş % _ ', createdAt: '2026-10-01T12:00:00.000001Z' };
const page = (items: unknown[]) => ({ items, total: 75, pageCursor: 'first.scope.token', nextCursor: 'next.scope.token', asOf: '2026-10-01T12:00:00.123456Z' });

test('every focused page rejects a single foreign or absent variant instead of mixing the ledger', () => {
  for (const bad of [{ ...movement, variantId: b }, { ...movement, variantId: undefined }, { ...movement, variantId: 'not-a-uuid' }]) {
    for (const pageCursor of ['first.scope.token', 'later.scope.token']) {
      const input = { ...page([movement, bad]), pageCursor };
      assert.throws(() => readStaffPage('/inventory/movements', input, 50, a), /Seçili varyantın hareket yanıtı doğrulanamadı/);
    }
  }
});

test('UUID case is equivalent while signed history, references and opaque identity stay literal', () => {
  const input = page([{ ...movement, variantId: a.toUpperCase() }, { ...movement, id: 'movement-2', kind: 'website_sale', delta: -3, reservedDelta: -3, balanceAfter: -10 }]);
  const result = readStaffPage<typeof movement>('/inventory/movements', input, 50, a);
  assert.strictEqual(result, input);
  assert.equal(result.items[0].variantId, a.toUpperCase());
  assert.equal(result.items[0].sku, 'MiXeD-000');
  assert.equal(result.items[0].productName, ' İpek ürün ');
  assert.equal(result.items[0].reason, ' Giriş % _ ');
  assert.equal(result.items[1].reservedDelta, -3);
  assert.equal(result.items[1].balanceAfter, -10);
});

test('empty selected history still requires a valid movement scope; global legacy rows remain supported', () => {
  const empty = { ...page([]), total: 0, nextCursor: null };
  assert.strictEqual(readStaffPage('/inventory/movements', empty, 50, a), empty);
  assert.throws(() => readStaffPage('/inventory/movements', empty, 50, ''), /Seçili varyantın hareket yanıtı doğrulanamadı/);
  assert.throws(() => readStaffPage('/orders', empty, 50, a), /Seçili varyantın hareket yanıtı doğrulanamadı/);
  const legacy = page([{ ...movement, variantId: undefined }]);
  assert.strictEqual(readStaffPage('/inventory/movements', legacy), legacy);
});

test('malformed focused pages cannot bypass ordinary DTO and envelope validation', () => {
  for (const input of [
    page([{ ...movement, balanceAfter: '7' }]), page([{ ...movement, reservedDelta: null }]),
    { ...page([movement]), asOf: '2026-10-01T12:00:00Z' },
    { ...page([movement]), total: 0 }, { ...page([movement]), nextCursor: undefined },
    page(Array.from({ length: 51 }, () => movement)),
  ]) assert.throws(() => readStaffPage('/inventory/movements', input, 50, a), /Liste yanıtı doğrulanamadı/);
});

test('stock history identity drops stale inventory quantities without normalizing catalog values', () => {
  const candidate = { variantId: a.toUpperCase(), productName: ' İpek ürün ', sku: 'MiXeD-000', barcode: '000AbC', options: { ' BEDEN ': '', 'Özel🌺': 'I\u0307', ['__proto__']: 'literal' }, balance: 99, reserved: 5, allocated: 9, safety: 3, suspended: true };
  const identity = stockHistoryIdentity(candidate)!;
  assert.deepEqual(Object.keys(identity).sort(), ['variantId', 'productName', 'sku', 'barcode', 'options'].sort());
  assert.equal(identity.variantId, a); assert.equal(identity.sku, candidate.sku); assert.equal(identity.barcode, candidate.barcode);
  assert.deepEqual(identity.options, candidate.options); assert.notStrictEqual(identity.options, candidate.options);
  assert.equal(identity.options.__proto__, 'literal');
  assert.equal(stockHistoryIdentity({ ...candidate, variantId: 'SKU-MIXED' }), null);
});

test('only exact active staff identity scopes may retain a selection; role changes form distinct scopes', () => {
  assert.equal(stockHistoryScope(`${a.toUpperCase()}:admin`), `${a}:admin`);
  assert.equal(stockHistoryScope(`${a}:operator`), `${a}:operator`);
  assert.notEqual(stockHistoryScope(`${a}:admin`), stockHistoryScope(`${a}:operator`));
  assert.notEqual(stockHistoryScope(`${a}:admin`), stockHistoryScope(`${b}:admin`));
  for (const scope of ['', `${a}:viewer`, `${a}:ADMIN`, `${a}:admin:extra`, 'not-an-actor:admin']) assert.equal(stockHistoryScope(scope), null);
});

test('focused transport keeps its variant on first, later and refreshed pages without rewriting cursor bytes', () => {
  const cursor = 'Signed+Token/With=Padding';
  for (const token of [undefined, cursor, null]) {
    const url = new URL(staffListPath('/inventory/movements', { variantId: a, cursor: token }), 'http://localhost');
    assert.equal(url.searchParams.get('variantId'), a); assert.equal(url.searchParams.get('limit'), '50');
    assert.equal(url.searchParams.get('cursor'), token ?? null);
    assert.equal(url.searchParams.has('search'), false);
  }
});

// Exercise the same date/type helper used by the history UI, without API calls.
import { STOCK_MOVEMENT_KINDS, stockHistoryFilters, type MovementFilters } from '../lib/stock-history.ts';

test('movement kind choices are exactly the existing writer codes and empty history filters preserve legacy transport', () => {
  const kinds = ['opening', 'adjustment', 'allocation_hold', 'receipt_in', 'web_reserve', 'web_release', 'web_expire', 'website_sale', 'trendyol_sale'];
  assert.deepEqual(STOCK_MOVEMENT_KINDS, kinds);
  assert.deepEqual(stockHistoryFilters('', '', ''), {});
  for (const kind of kinds) assert.deepEqual(stockHistoryFilters('', '', kind), { kind });
  const url = new URL(staffListPath('/inventory/movements', { variantId: a, ...stockHistoryFilters('', '', '') }), 'http://localhost');
  for (const name of ['from', 'until', 'kind']) assert.equal(url.searchParams.has(name), false);
  const legacy = page([{ ...movement, kind: 'legacy %_İ unknown' }]);
  assert.strictEqual(readStaffPage('/inventory/movements', legacy, 50, a), legacy);
});

test('history calendar days convert local midnight to explicit UTC, including leap days, short years and DST-adjacent days', () => {
  for (const [fromDay, untilDay] of [
    ['2026-03-29', '2026-03-30'], ['2026-11-01', '2026-11-02'], ['2000-02-29', '2000-03-01'],
    ['2024-02-29', '2024-03-01'], ['0001-01-02', '0001-01-03'], ['0099-02-28', '0099-03-01'],
    ['9999-12-29', '9999-12-30'], ['2026-10-01', '2026-10-01'],
  ]) {
    const expected: string[] = [];
    for (const day of [fromDay, untilDay]) {
      const [year, month, date] = day.split('-').map(Number);
      // Independent ISO local-time parsing avoids repeating the helper's setters
      // and the numeric Date constructor's special treatment of years 00–99.
      const midnight = new Date(`${day}T00:00:00`);
      assert.equal(midnight.getFullYear(), year); assert.equal(midnight.getMonth(), month - 1); assert.equal(midnight.getDate(), date);
      expected.push(midnight.toISOString());
    }
    const filters = stockHistoryFilters(fromDay, untilDay, 'receipt_in');
    assert.deepEqual(filters, { from: expected[0], until: expected[1], kind: 'receipt_in' });
    for (const value of [filters.from!, filters.until!]) assert.match(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.deepEqual(stockHistoryFilters(fromDay, '', ''), { from: expected[0] });
    assert.deepEqual(stockHistoryFilters('', untilDay, ''), { until: expected[1] });
  }
});

test('history calendar validation rejects impossible days, year zero, reversed ranges and unknown kinds with Turkish errors', () => {
  const invalid = ['2026-02-29', '1900-02-29', '2024-02-30', '2026-04-31', '2026-00-01', '2026-13-01',
    '2026-01-00', '2026-01-32', '0000-01-01', '10000-01-01', '2026-1-01', '2026-01-1',
    '2026-01-01T00:00:00.000Z', ' 2026-01-01', '2026-01-01 '];
  for (const day of invalid) {
    for (const [fromDay, untilDay] of [[day, ''], ['', day]]) {
      assert.throws(() => stockHistoryFilters(fromDay, untilDay, ''), error => error instanceof Error && /[çğıöşüÇĞİÖŞÜ]|tarih|hareket|filtre/i.test(error.message));
    }
  }
  assert.throws(() => stockHistoryFilters('2026-10-02', '2026-10-01', ''), Error);
  for (const kind of ['legacy %_İ unknown', '__proto__', 'ADJUSTMENT', ' adjustment', 'adjustment ']) {
    assert.throws(() => stockHistoryFilters('', '', kind), error => error instanceof Error && /[çğıöşüÇĞİÖŞÜ]|tarih|hareket|filtre/i.test(error.message));
  }
  const equal = stockHistoryFilters('2026-10-01', '2026-10-01', 'adjustment');
  assert.equal(equal.from, equal.until);
});

test('date and kind transport stays reversible and unchanged on first, next, previous and refreshed selected pages', () => {
  const selected = stockHistoryFilters('2026-10-01', '2026-10-02', 'website_sale');
  const cursors = [undefined, 'Next+Opaque/Token=Bytes', 'Previous+Opaque/Token=Bytes', null];
  for (const filters of [selected, { from: selected.from }, { until: selected.until }, { kind: selected.kind }]) {
    for (const cursor of cursors) {
      const url = new URL(staffListPath('/inventory/movements', { variantId: a, limit: 17, cursor, ...filters }), 'http://localhost');
      assert.equal(url.searchParams.get('variantId'), a); assert.equal(url.searchParams.get('limit'), '17');
      assert.equal(url.searchParams.get('cursor'), cursor ?? null); assert.equal(url.searchParams.has('search'), false);
      for (const name of ['from', 'until', 'kind'] as const) {
        assert.equal(url.searchParams.get(name), (filters as MovementFilters)[name] ?? null);
        assert.equal(url.searchParams.getAll(name).length, (filters as MovementFilters)[name] === undefined ? 0 : 1);
      }
    }
  }
});

test('filtered movement pages accept inclusive millisecond start and PG microseconds below the exclusive end', () => {
  const filters: MovementFilters = { from: '2026-10-01T12:00:00.123Z', until: '2026-10-01T12:00:00.125Z', kind: 'receipt_in' };
  const accepted = ['2026-10-01T12:00:00.123000Z', '2026-10-01T12:00:00.123001Z', '2026-10-01T12:00:00.124999Z'];
  for (const pageCursor of ['first.scope.token', 'later.scope.token', 'previous.scope.token']) {
    const input = { ...page(accepted.map((createdAt, index) => ({ ...movement, id: `included-${index}`, createdAt }))), asOf: '2026-10-01T12:00:00.126000Z', pageCursor };
    assert.strictEqual(readStaffPage('/inventory/movements', input, 50, a, filters), input);
  }
  for (const createdAt of ['2026-10-01T12:00:00.122999Z', '2026-10-01T12:00:00.125000Z', '2026-10-01T12:00:00.125001Z']) {
    for (const pageCursor of ['first.scope.token', 'later.scope.token']) {
      const input = { ...page([{ ...movement, createdAt }]), pageCursor };
      assert.throws(() => readStaffPage('/inventory/movements', input, 50, a, filters), Error);
    }
  }
  for (const invalid of [{ kind: 'adjustment' }, { variantId: b }, { variantId: undefined }]) {
    assert.throws(() => readStaffPage('/inventory/movements', page([{ ...movement, createdAt: accepted[0], ...invalid }]), 50, a, filters), Error);
  }
  // Date filtering never turns the kind allowlist into a restriction on old rows.
  const legacy = { ...page([{ ...movement, kind: 'legacy %_İ unknown', createdAt: accepted[2] }]), asOf: '2026-10-01T12:00:00.126000Z' };
  assert.strictEqual(readStaffPage('/inventory/movements', legacy, 50, a, { from: filters.from, until: filters.until }), legacy);
});

test('one-sided and equal movement intervals retain the selected-variant defense and optional global legacy identity', () => {
  const at = '2026-10-01T12:00:00.123Z', createdAt = '2026-10-01T12:00:00.123001Z';
  const input = page([{ ...movement, createdAt }]);
  assert.strictEqual(readStaffPage('/inventory/movements', input, 50, a, { from: at }), input);
  assert.throws(() => readStaffPage('/inventory/movements', input, 50, a, { until: at }), Error);
  assert.throws(() => readStaffPage('/inventory/movements', page([{ ...movement, createdAt: '2026-10-01T12:00:00.122999Z' }]), 50, a, { from: at }), Error);
  assert.strictEqual(readStaffPage('/inventory/movements', input, 50, a, { until: '2026-10-01T12:00:00.124Z' }), input);
  const empty = { ...page([]), total: 0, nextCursor: null };
  assert.strictEqual(readStaffPage('/inventory/movements', empty, 50, a, { from: at, until: at }), empty);
  assert.throws(() => readStaffPage('/inventory/movements', input, 50, a, { from: at, until: at }), Error);
  const global = page([{ ...movement, variantId: undefined, createdAt }]);
  assert.strictEqual(readStaffPage('/inventory/movements', global, 50, undefined, { from: at }), global);
  assert.throws(() => readStaffPage('/inventory/movements', global, 50, a, { from: at }), Error);
  assert.throws(() => readStaffPage('/orders', empty, 50, a, { from: at }), Error);
});

test('every supported selected kind accepts its exact row and refuses a mismatched row without mutating the page', () => {
  for (const kind of STOCK_MOVEMENT_KINDS) {
    const input = page([{ ...movement, kind }]), before = structuredClone(input);
    assert.strictEqual(readStaffPage('/inventory/movements', input, 50, a, { kind }), input);
    assert.deepEqual(input, before);
    const otherKind = kind === 'opening' ? 'adjustment' : 'opening';
    assert.throws(() => readStaffPage('/inventory/movements', page([{ ...movement, kind: otherKind }]), 50, a, { kind }), Error);
  }
});
