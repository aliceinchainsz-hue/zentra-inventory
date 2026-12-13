import test from 'node:test';
import assert from 'node:assert/strict';
import { readReceiptHistory, receiptHistoryId, receiptHistoryPath, receiptHistoryScope, RECEIPT_HISTORY_MAX_BYTES } from '../lib/receipt-history.ts';
import { fetchReceiptHistory, ReceiptHistoryReadError } from '../lib/receipt-history-read.ts';
import { historyActor, historyFixture, historyId } from './receipt-history-fixture.ts';

const id = historyId(6), scope = `${historyActor}:operator`;
const invalid = (value: unknown) => assert.throws(() => readReceiptHistory(value, id), /doğrulanamadı/);
const mockFetch = (reply: (url: string, init: RequestInit) => Response | Promise<Response>) => ((url: string | URL | Request, init?: RequestInit) => Promise.resolve(reply(String(url), init!))) as typeof fetch;

test('historical snapshot preserves signed balances, opaque options and original metadata without write internals', () => {
  const value = historyFixture(), item = readReceiptHistory(value, id);
  assert.deepEqual(item, value.item); assert.equal(item.lines[0].balanceBefore, -7); assert.equal(item.lines[0].balanceAfter, -5);
  assert.equal(item.lines[0].options['__proto__'], 'literal'); assert.equal(Object.getPrototypeOf(item.lines[0].options), Object.prototype);
  assert.equal(item.lines[0].options[' BEDEN '], ''); assert.equal(item.lines[0].options['Renk🌺'], 'I\u0307');
  assert.equal(item.createdAt, '2026-10-02T12:34:56.789Z'); assert.match(item.reason, /<script>/);
  for (const privateField of ['actorId', 'idempotencyKey', 'intentHash', 'intent', 'scope']) assert.equal(Object.hasOwn(item, privateField), false);
});

test('receipt paths and staff scopes refuse schemes, noncanonical identifiers and unknown roles', async () => {
  for (const value of ['', null, 'https://other.invalid/a', '../attempt', 'A0000000-0000-4000-8000-000000000001', `${id}?key=secret`, `${id}/attempt`]) {
    assert.equal(receiptHistoryId(value), false); assert.throws(() => receiptHistoryPath(value as string));
  }
  assert.equal(receiptHistoryScope(`${historyActor}:admin`), true); assert.equal(receiptHistoryScope(scope), true);
  let calls = 0;
  for (const value of ['', `${historyActor}:customer`, `${historyActor}:operator:extra`, `not-uuid:admin`]) {
    assert.equal(receiptHistoryScope(value), false);
    await assert.rejects(fetchReceiptHistory(id, value, { fetcher: mockFetch(() => { calls++; return Response.json(historyFixture()); }) }));
  }
  assert.equal(calls, 0);
});

test('missing, null, extra private fields and foreign receipt are rejected before display', () => {
  for (const value of [null, [], {}, { item: null }, { item: historyFixture().item, scope: 'private' }]) invalid(value);
  for (const key of Object.keys(historyFixture().item)) { const value = historyFixture() as unknown as { item: Record<string, unknown> }; delete value.item[key]; invalid(value); }
  for (const key of ['idempotencyKey', 'intentHash', 'actorId', 'intent', 'provider']) { const value = historyFixture(); Object.assign(value.item, { [key]: 'hidden' }); invalid(value); }
  invalid(historyFixture(historyId(6, 2)));
});

test('timestamps and original reason are bounded and canonical without silent normalization', () => {
  for (const value of ['', '2026-02-30T12:00:00.000Z', '2026-10-02', '2026-10-02T12:34:56Z', null]) { const fixture = historyFixture(); Object.assign(fixture.item, { createdAt: value }); invalid(fixture); }
  for (const value of ['', 'four', ' padded ', 'x'.repeat(501), null]) { const fixture = historyFixture(); Object.assign(fixture.item, { reason: value }); invalid(fixture); }
});

test('line membership is bounded, sorted and unique including movement identities', () => {
  for (const value of [null, [], [null], Array.from({ length: 31 }, () => historyFixture().item.lines[0])]) { const fixture = historyFixture(); Object.assign(fixture.item, { lines: value }); invalid(fixture); }
  const reversed = historyFixture(); reversed.item.lines.reverse(); invalid(reversed);
  const duplicate = historyFixture(); duplicate.item.lines[1].variantId = duplicate.item.lines[0].variantId; invalid(duplicate);
  const movement = historyFixture(); movement.item.lines[1].movementId = movement.item.lines[0].movementId; invalid(movement);
  for (const key of ['variantId', 'productId', 'movementId']) { const value = historyFixture(); Object.assign(value.item.lines[0], { [key]: 'A0000000-0000-4000-8000-000000000001' }); invalid(value); }
});

test('all thirty complete lines and maximum summed quantity are accepted without truncation', () => {
  const value = historyFixture(), template = value.item.lines[1];
  value.item.lines = Array.from({ length: 30 }, (_, index) => ({ ...structuredClone(template), variantId: historyId(0, index + 1), movementId: historyId(5, index + 1), quantity: 1_000_000, balanceBefore: 0, balanceAfter: 1_000_000, reserved: 0, allocated: 0, safety: 0, available: 1_000_000 }));
  value.item.totalQuantity = 30_000_000;
  const item = readReceiptHistory(value, id); assert.equal(item.lines.length, 30); assert.equal(item.totalQuantity, 30_000_000); assert.equal(item.lines[29].movementId, historyId(5, 30));
});

test('quantity, totals and PG integer bounds reject fractional/string/null/overflow values', () => {
  for (const quantity of [0, -1, 1.5, '2', null, 1_000_001]) { const value = historyFixture(); Object.assign(value.item.lines[0], { quantity }); invalid(value); }
  for (const totalQuantity of [0, 6, 8, 7.5, '7', 30_000_001]) { const value = historyFixture(); Object.assign(value.item, { totalQuantity }); invalid(value); }
  for (const key of ['balanceBefore', 'balanceAfter', 'reserved', 'allocated', 'safety', 'available', 'inventoryVersionBefore', 'inventoryVersion']) {
    for (const wrong of [null, '1', 1.1, 2_147_483_648, -2_147_483_649]) { const value = historyFixture(); Object.assign(value.item.lines[0], { [key]: wrong }); invalid(value); }
  }
  for (const key of ['reserved', 'allocated', 'safety', 'available', 'inventoryVersionBefore', 'inventoryVersion']) { const value = historyFixture(); Object.assign(value.item.lines[0], { [key]: -1 }); invalid(value); }
});

test('exact balance, version, available and suspension transitions remain authoritative', () => {
  for (const patch of [{ balanceAfter: -4 }, { inventoryVersion: 9 }, { available: 1 }, { suspended: false }, { suspendedBefore: null }]) { const value = historyFixture(); Object.assign(value.item.lines[0], patch); invalid(value); }
  const positiveSuspended = historyFixture(); Object.assign(positiveSuspended.item.lines[1], { suspendedBefore: true, suspended: true, available: 0 });
  assert.equal(readReceiptHistory(positiveSuspended, id).lines[1].available, 0);
  const invalidLift = structuredClone(positiveSuspended); invalidLift.item.lines[1].suspended = false; invalidLift.item.lines[1].available = 21; invalid(invalidLift);
});

test('historical new shortfall suspension allows only exact plus two and preserves legacy plus one without added fields',()=>{
  const legacy=historyFixture();assert.equal(readReceiptHistory(legacy,id).lines[0].inventoryVersion,8);
  const modern=historyFixture();Object.assign(modern.item.lines[0],{suspendedBefore:false,inventoryVersion:9});
  assert.equal(readReceiptHistory(modern,id).lines[0].inventoryVersion,9);
  for(const patch of [{suspendedBefore:true},{inventoryVersion:10},{openIssues:{count:1,kinds:['count_shortfall']}},{available:1}]){const value=structuredClone(modern);Object.assign(value.item.lines[0],patch);invalid(value);}
  const nonshortage=historyFixture();nonshortage.item.lines[1].inventoryVersion=12;invalid(nonshortage);
  const overflow=structuredClone(modern);Object.assign(overflow.item.lines[0],{inventoryVersionBefore:2147483646,inventoryVersion:2147483648});invalid(overflow);
});

test('issues require exact shortage transition and preserve unknown valid kinds without a new cardinality cap', () => {
  for (const patch of [{ count: -1, kinds: [] }, { count: 0, kinds: ['count_shortfall'] }, { count: 2, kinds: [] }, { count: 2, kinds: ['z', 'a'] }, { count: 2, kinds: ['a', 'a'] }, { count: '1', kinds: ['a'] }, { count: 1, kinds: [null] }]) {
    const value = historyFixture(); Object.assign(value.item.lines[0], { openIssuesBefore: patch }); invalid(value);
  }
  const wrong = historyFixture(); wrong.item.lines[0].openIssues.count = 1; invalid(wrong);
  const value = historyFixture(), kinds = Array.from({ length: 150 }, (_, i) => `issue_${String(i).padStart(3, '0')}`);
  value.item.lines[0].openIssuesBefore = { count: 151, kinds: ['count_shortfall', ...kinds] };
  value.item.lines[0].openIssues = { count: 152, kinds: ['count_shortfall', ...kinds] };
  assert.equal(readReceiptHistory(value, id).lines[0].openIssues.kinds.length, 151);
});

test('options retain empty/prototype/Unicode entries and reject only agreed string bounds/types', () => {
  const value = historyFixture(); value.item.lines[1].options = Object.fromEntries(Array.from({ length: 150 }, (_, index) => [`option_${index}`, '']));
  assert.equal(Object.keys(readReceiptHistory(value, id).lines[1].options).length, 150);
  for (const options of [null, [], { size: null }, { ['x'.repeat(41)]: '' }, { size: 'x'.repeat(101) }]) { const fixture = historyFixture(); Object.assign(fixture.item.lines[0], { options }); invalid(fixture); }
  for (const key of ['productName', 'sku', 'barcode']) { const fixture = historyFixture(); Object.assign(fixture.item.lines[0], { [key]: 'x'.repeat(key === 'barcode' ? 41 : 101) }); invalid(fixture); }
});

test('reader uses one credentialed GET with no mutation/key/CSRF and validates complete snapshot', async () => {
  let calls = 0;
  const result = await fetchReceiptHistory(id, scope, { apiBase: 'http://127.0.0.1:4100/api', fetcher: mockFetch((url, init) => {
    calls++; assert.equal(new URL(url).pathname, `/api/inventory/receipts/${id}`); assert.equal(new URL(url).search, '');
    assert.equal(init.method, 'GET'); assert.equal(init.credentials, 'include'); assert.equal(init.cache, 'no-store'); assert.equal(init.body, undefined);
    assert.deepEqual(init.headers, { Accept: 'application/json' }); return Response.json(historyFixture());
  }) });
  assert.equal(calls, 1); assert.equal(result.receiptId, id);
});

test('reader refuses declared/streamed over-budget responses without trusting a false small content-length', async () => {
  await assert.rejects(fetchReceiptHistory(id, scope, { fetcher: mockFetch(() => new Response('{}', { headers: { 'content-length': String(RECEIPT_HISTORY_MAX_BYTES + 1) } })) }), /eksiksiz/);
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(RECEIPT_HISTORY_MAX_BYTES)); controller.enqueue(new Uint8Array(1)); }, cancel() { cancelled = true; } });
  await assert.rejects(fetchReceiptHistory(id, scope, { fetcher: mockFetch(() => new Response(stream, { headers: { 'content-length': '2' } })) }), /eksiksiz/);
  assert.equal(cancelled, true);
});

test('reader refuses corrupt UTF8, malformed JSON and a valid foreign response', async () => {
  for (const body of [new Uint8Array([0xc3, 0x28]), '{', JSON.stringify(historyFixture(historyId(6, 2)))]) await assert.rejects(fetchReceiptHistory(id, scope, { fetcher: mockFetch(() => new Response(body)) }), /eksiksiz/);
});

test('reader maps forbidden/unknown/incomplete history without exposing private server messages', async () => {
  for (const status of [401, 403, 404, 409, 500]) {
    await assert.rejects(fetchReceiptHistory(id, scope, { fetcher: mockFetch(() => Response.json({ message: 'private-operation-key' }, { status })) }), error => error instanceof ReceiptHistoryReadError && error.status === status && !error.message.includes('private-operation-key'));
  }
});

test('external abort and timeout cancel pending reads; aborted/stale requests cannot return a snapshot', async () => {
  const controller = new AbortController(); let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
  const pending = fetchReceiptHistory(id, scope, { signal: controller.signal, fetcher: mockFetch(() => new Response(stream)) });
  await new Promise(resolve => setTimeout(resolve, 0)); controller.abort(); await assert.rejects(pending, error => error instanceof DOMException && error.name === 'AbortError'); assert.equal(cancelled, true);
  let signal: AbortSignal | null | undefined;
  await assert.rejects(fetchReceiptHistory(id, scope, { timeoutMs: 5, fetcher: mockFetch((_url, init) => { signal = init.signal; return new Promise<Response>(() => {}); }) }), /zamanında/);
  assert.equal(signal?.aborted, true);
  const already = new AbortController(); already.abort(); let calls = 0;
  await assert.rejects(fetchReceiptHistory(id, scope, { signal: already.signal, fetcher: mockFetch(() => { calls++; return Response.json(historyFixture()); }) })); assert.equal(calls, 0);
});
