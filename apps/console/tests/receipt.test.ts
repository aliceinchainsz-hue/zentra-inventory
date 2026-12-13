import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addReceiptLine, buildReceiptBody, lookupPath, readReceiptLookup, readReceiptRecovery, readReceiptResult, receiptIntent, receiptQuantity, receiptSignature } from '../lib/receipt-contract.ts';
import { actorId, fixtureHash, key, lookupItem, receiptResult } from './receipt-fixture.ts';

test('exact SKU and barcode lookup preserves spaces, case, leading zeros and reserved URL characters', () => {
  for (const [kind, value] of [['sku', ' MiXeD +&/İpek '], ['barcode', '000AbC._-']] as const) {
    const query = new URL(lookupPath(kind, value), 'http://localhost').searchParams;
    assert.equal(query.get('kind'), kind); assert.equal(query.get('value'), value);
  }
  assert.throws(() => lookupPath('barcode', 'x'.repeat(41)));
  assert.throws(() => lookupPath('id', 'not-an-id'));
});

test('lookup refuses partial/mismatched or malformed matches before adding a receipt line', () => {
  const item = lookupItem();
  assert.strictEqual(readReceiptLookup({ item }, 'sku', item.sku), item);
  assert.throws(() => readReceiptLookup({ item }, 'sku', item.sku.trim()));
  assert.throws(() => readReceiptLookup({ item }, 'barcode', item.barcode.toLowerCase()));
  for (const malformed of [null, {}, { ...item, options: null }, { ...item, available: 9 }, { ...item, openIssues: { count: 1, kinds: [null] } }, { ...item, reviewToken: 'bad' }]) assert.throws(() => readReceiptLookup({ item: malformed }, 'id', item.variantId));
});

test('re-scans accumulate the same variant, preserve draft edits and allow at most 30 distinct variants', () => {
  const item = lookupItem(), second = lookupItem(2);
  let rows = addReceiptLine([], item);
  rows = addReceiptLine([{ ...rows[0], quantity: '5' }], second);
  rows = addReceiptLine(rows, { ...item, inventoryVersion: 8 });
  assert.equal(rows.length, 2); assert.equal(rows[0].quantity, '6'); assert.equal(rows[0].item.inventoryVersion, 8);
  const thirty = Array.from({ length: 30 }, (_, index) => ({ item: lookupItem(index + 1), quantity: '1' }));
  assert.throws(() => addReceiptLine(thirty, lookupItem(31)), /30/);
  assert.equal(addReceiptLine(thirty, lookupItem(1))[0].quantity, '2');
  assert.throws(() => addReceiptLine([{ item, quantity: 'oops' }], item));
});

test('review builds positive bounded incoming quantities and a sorted unique intent without changing SKU/options', () => {
  const first = lookupItem(), second = lookupItem(2);
  const body = buildReceiptBody([{ item: second, quantity: '002' }, { item: first, quantity: '5' }], '  Delivery received  ');
  assert.deepEqual(body.lines.map(line => [line.variantId, line.quantity]), [[first.variantId, 5], [second.variantId, 2]]);
  assert.equal(body.reason, 'Delivery received'); assert.equal(first.sku, ' MiXeD-SKU '); assert.equal(first.options[' BEDEN '], '');
  for (const bad of ['0', '-1', '1.5', '1e2', ' 1 ', '1000001', '']) assert.throws(() => receiptQuantity(bad));
  assert.throws(() => buildReceiptBody([{ item: first, quantity: '1' }, { item: { ...first, variantId: first.variantId.toUpperCase() }, quantity: '1' }], 'Delivery received'), /iki ayrı/);
  assert.throws(() => buildReceiptBody([{ item: { ...second, balance: 2_147_483_647, available: 2_147_483_643 }, quantity: '1' }], 'Delivery received'), /sınır/);
});

test('stable hash matches the server canonical contract and excludes refreshed review guards', async () => {
  const item = lookupItem();
  const body = buildReceiptBody([{ item, quantity: '5' }], 'Delivery received');
  const intent = receiptIntent(body), signature = await receiptSignature(actorId.toUpperCase(), intent);
  assert.equal(signature, fixtureHash(actorId, intent));
  const refreshed = { ...body, lines: body.lines.map(line => ({ ...line, inventoryVersion: 9, reviewToken: 'b'.repeat(64) })) };
  assert.equal(await receiptSignature(actorId, receiptIntent(refreshed)), signature);
  assert.notEqual(await receiptSignature(actorId, { ...intent, reason: 'Another delivery' }), signature);
  assert.notEqual(await receiptSignature(actorId, { ...intent, lines: [{ ...intent.lines[0], quantity: 6 }] }), signature);
});

test('authoritative receipt accepts legitimate negative balances and suspension, without fabricating current stock', async () => {
  const item = lookupItem(), body = buildReceiptBody([{ item, quantity: '5' }], 'Delivery received'), intent = receiptIntent(body);
  const result = receiptResult(intent), expected = { actorId, key, signature: await receiptSignature(actorId, intent) };
  assert.strictEqual(await readReceiptResult(result, expected), result);
  assert.equal(result.lines[0].balanceBefore, -7); assert.equal(result.lines[0].balanceAfter, -2); assert.equal(result.lines[0].available, 0);
  assert.equal(result.lines[0].options.__proto__, 'literal');
  assert.equal((await readReceiptRecovery({ state: 'committed', actorId, idempotencyKey: key, result }, expected)).state, 'committed');
});

test('malformed/misbound 200 results cannot confirm a stock write', async () => {
  const body = buildReceiptBody([{ item: lookupItem(), quantity: '5' }], 'Delivery received'), intent = receiptIntent(body);
  const result = receiptResult(intent), expected = { actorId, key, signature: await receiptSignature(actorId, intent) };
  for (const invalid of [
    {}, null, { ...result, idempotencyKey: actorId }, { ...result, idempotencyKey: key.toUpperCase() }, { ...result, actorId: key }, { ...result, createdAt: 'invalid-date' },
    { ...result, totalQuantity: 6 }, { ...result, lines: [{}] }, { ...result, lines: [{ ...result.lines[0], options: null }] },
    { ...result, lines: [{ ...result.lines[0], quantity: 6 }] }, { ...result, lines: [{ ...result.lines[0], balanceAfter: 500 }] },
    { ...result, lines: [{ ...result.lines[0], suspended: false }] }, { ...result, lines: [{ ...result.lines[0], inventoryVersion: 99 }] },
    { ...result, lines: [{ ...result.lines[0], available: 1 }] }, { ...result, intent: { ...intent, reason: 'Different reason' } },
    { ...result, lines: [{ ...result.lines[0], openIssues: { count: 0, kinds: [] } }] },
    { ...result, lines: [{ ...result.lines[0], inventoryVersionBefore: 2_147_483_647, inventoryVersion: 2_147_483_648 }] },
    { ...result, lines: [{ ...result.lines[0], balanceBefore: 2_147_483_647, balanceAfter: 2_147_483_652 }] },
  ]) await assert.rejects(readReceiptResult(invalid, expected), /anahtarı korunuyor/);
});

test('unconfirmed recovery stays unconfirmed and requires the original actor/key', async () => {
  const intent = receiptIntent(buildReceiptBody([{ item: lookupItem(), quantity: '5' }], 'Delivery received'));
  const expected = { actorId, key, signature: await receiptSignature(actorId, intent) };
  const response = { state: 'unconfirmed' as const, actorId, idempotencyKey: key };
  assert.strictEqual(await readReceiptRecovery(response, expected), response);
  await assert.rejects(readReceiptRecovery({ ...response, actorId: key }, expected));
  await assert.rejects(readReceiptRecovery({ ...response, idempotencyKey: key.toUpperCase() }, expected));
  await assert.rejects(readReceiptRecovery({ state: 'committed', actorId, idempotencyKey: key, result: {} }, expected));
});

test('receipt retains the complete issue cohort and adds exactly one shortage issue when protected stock remains short', async () => {
  const base = { ...lookupItem(2), balance: 0, available: 0, openIssues: { count: 2, kinds: ['legacy_issue'] } };
  const intent = receiptIntent(buildReceiptBody([{ item: base, quantity: '1' }], 'Delivery received'));
  const expected = { actorId, key, signature: await receiptSignature(actorId, intent) }, result = receiptResult(intent, key, actorId, [base]);
  assert.equal(result.lines[0].suspendedBefore, false); assert.equal(result.lines[0].suspended, true);
  assert.deepEqual(result.lines[0].openIssues, { count: 3, kinds: ['count_shortfall', 'legacy_issue'] });
  assert.strictEqual(await readReceiptResult(result, expected), result);
  for (const line of [
    { ...result.lines[0], suspended: false },
    { ...result.lines[0], openIssues: { count: 2, kinds: ['legacy_issue'] } },
    { ...result.lines[0], openIssues: { count: 3, kinds: ['count_shortfall'] } },
    { ...result.lines[0], openIssues: { count: 4, kinds: ['count_shortfall', 'legacy_issue'] } },
  ]) await assert.rejects(readReceiptResult({ ...result, lines: [line] }, expected));
  const sufficient = { ...lookupItem(2), openIssues: { count: 2, kinds: ['legacy_issue'] } };
  const sufficientResult = receiptResult(intent, key, actorId, [sufficient]);
  assert.strictEqual(await readReceiptResult(sufficientResult, expected), sufficientResult);
  await assert.rejects(readReceiptResult({ ...sufficientResult, lines: [{ ...sufficientResult.lines[0], openIssues: { count: 3, kinds: ['count_shortfall', 'legacy_issue'] } }] }, expected));
});

test('new shortfall suspension accepts exact two-step DB version while immutable legacy one-step receipts still recover',async()=>{
  const base={...lookupItem(2),balance:-5,reserved:2,allocated:3,safety:1,suspended:false,available:0,inventoryVersion:1,openIssues:{count:0,kinds:[]}};
  const intent=receiptIntent(buildReceiptBody([{item:base,quantity:'2'}],'Delivery received'));
  const legacy=receiptResult(intent,key,actorId,[base]),expected={actorId,key,signature:await receiptSignature(actorId,intent)};
  assert.equal(legacy.lines[0].inventoryVersion,2);assert.strictEqual(await readReceiptResult(legacy,expected),legacy);
  const modern=structuredClone(legacy);modern.lines[0].inventoryVersion=3;
  assert.equal(modern.lines[0].balanceAfter,-3);assert.equal(modern.lines[0].suspendedBefore,false);assert.equal(modern.lines[0].suspended,true);
  assert.strictEqual(await readReceiptResult(modern,expected),modern);assert.equal((await readReceiptRecovery({state:'committed',actorId,idempotencyKey:key,result:modern},expected)).state,'committed');
  for(const line of [{...modern.lines[0],inventoryVersion:4},{...modern.lines[0],suspendedBefore:true},{...modern.lines[0],openIssues:{count:0,kinds:[]}},{...modern.lines[0],available:1}])await assert.rejects(readReceiptResult({...modern,lines:[line]},expected));
  const sufficient=receiptResult(intent,key,actorId,[lookupItem(2)]);sufficient.lines[0].inventoryVersion=sufficient.lines[0].inventoryVersionBefore+2;await assert.rejects(readReceiptResult(sufficient,expected));
});
