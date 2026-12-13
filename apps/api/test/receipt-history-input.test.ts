import test from 'node:test';
import assert from 'node:assert/strict';
import { receiptIntentSignature } from '../src/goods-receipt-input.js';
import { RECEIPT_HISTORY_MAX_BYTES, receiptHistoryId, receiptHistoryProjection } from '../src/receipt-history-input.js';

const actorId = '11111111-1111-4111-8111-111111111111', receiptId = '22222222-2222-4222-8222-222222222222', key = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
function fixture() {
  const intent = { reason: 'Özgün teslimat açıklaması', lines: [{ variantId: '33333333-3333-4333-8333-333333333331', quantity: 2 }, { variantId: '33333333-3333-4333-8333-333333333332', quantity: 4 }] };
  const lines = intent.lines.map((line, index) => ({
    ...line, productId: '44444444-4444-4444-8444-444444444444', productName: 'Özgün ürün', sku: ` MiXeD-${index} `, barcode: `0000AbC${index}`,
    options: JSON.parse('{"":"","__proto__":"opaque","İç renk":" mavi "}') as Record<string, string>, movementId: `55555555-5555-4555-8555-55555555555${index}`,
    balanceBefore: index ? 10 : -8, balanceAfter: index ? 14 : -6, reserved: 2, allocated: 1, safety: 1,
    suspendedBefore: true, suspended: true, available: 0, inventoryVersionBefore: 8, inventoryVersion: 9,
    openIssuesBefore: { count: 1, kinds: ['count_shortfall'] }, openIssues: { count: index ? 1 : 2, kinds: ['count_shortfall'] },
  }));
  const record = { scope: `goods-receipt:${actorId}`, key, response: { receiptId, actorId, idempotencyKey: key, intentHash: receiptIntentSignature(actorId, intent), intent, createdAt: '2026-10-02T00:00:00.123Z', totalQuantity: 6, lines } };
  const ledger = lines.map(line => ({ id: line.movementId, variant_id: line.variantId, kind: 'receipt_in', delta: line.quantity, reserved_delta: 0, allocated_delta: 0, balance_after: line.balanceAfter, reference: receiptId, reason: intent.reason, actor_id: actorId }));
  return { record, ledger };
}

test('history keeps signed original snapshots and opaque identities while exposing only approved fields', () => {
  const { record, ledger } = fixture();
  Object.assign(record.response, { sessionToken: 'never-return', providerSecret: 'never-return' });
  Object.assign(record.response.lines[0]!, { rawAudit: 'never-return', operationKey: key });
  Object.assign(record.response.lines[0]!.openIssues, { privateDetail: 'never-return' });
  const result = receiptHistoryProjection(record, receiptId, ledger)!;
  assert.deepEqual(Object.keys(result).sort(), ['createdAt', 'lines', 'reason', 'receiptId', 'totalQuantity']);
  assert.equal(result.lines[0]!.balanceBefore, -8); assert.equal(result.lines[0]!.balanceAfter, -6);
  assert.equal(result.lines[0]!.sku, ' MiXeD-0 '); assert.equal(result.lines[0]!.barcode, '0000AbC0');
  assert.deepEqual(result.lines[0]!.options, JSON.parse('{"":"","__proto__":"opaque","İç renk":" mavi "}'));
  const serialized = JSON.stringify(result);
  for (const secret of ['never-return', 'idempotencyKey', 'intentHash', 'scope', actorId, key, 'privateDetail']) assert.equal(serialized.includes(secret), false);
  record.response.lines[0]!.options['İç renk'] = 'changed later';
  assert.equal(result.lines[0]!.options['İç renk'], ' mavi ');
});

test('history IDs canonicalize entities and reject invalid and injection-shaped input', () => {
  assert.equal(receiptHistoryId.parse(key.toUpperCase()), key);
  for (const id of ['', 'unknown', "' OR true --", key + 'x', null, [receiptId]]) assert.equal(receiptHistoryId.safeParse(id).success, false);
});
test('history accepts an evidenced new shortfall suspension version +2 and immutable legacy +1, without accepting arbitrary deltas', () => {
  const current = fixture(), line = current.record.response.lines[0]!;
  Object.assign(line, { suspendedBefore: false, suspended: true, inventoryVersion: 10, openIssuesBefore: { count: 0, kinds: [] }, openIssues: { count: 1, kinds: ['count_shortfall'] } });
  assert.equal(receiptHistoryProjection(current.record, receiptId, current.ledger)!.lines[0]!.inventoryVersion, 10);
  const legacy = structuredClone(current); legacy.record.response.lines[0]!.inventoryVersion = 9;
  assert.equal(receiptHistoryProjection(legacy.record, receiptId, legacy.ledger)!.lines[0]!.inventoryVersion, 9);
  for (const mutate of [
    (data: typeof current) => { data.record.response.lines[0]!.inventoryVersion = 11; },
    (data: typeof current) => { data.record.response.lines[0]!.suspendedBefore = true; },
    (data: typeof current) => { data.record.response.lines[0]!.openIssues.count = 0; },
    (data: typeof current) => { const item = data.record.response.lines[0]!; item.balanceBefore = 10; item.balanceAfter = 12; item.suspended = false; item.available = 8; item.openIssues = { count: 0, kinds: [] }; data.ledger[0]!.balance_after = 12; },
    (data: typeof current) => { data.record.response.lines[0]!.inventoryVersionBefore = 2_147_483_646; data.record.response.lines[0]!.inventoryVersion = 2_147_483_648; },
  ]) { const bad = structuredClone(current); mutate(bad); assert.equal(receiptHistoryProjection(bad.record, receiptId, bad.ledger), null); }
});

test('missing, extra, misbound or partial ledger cohorts cannot fabricate a historical receipt', () => {
  for (const mutation of [
    (data: ReturnType<typeof fixture>) => data.ledger.pop(),
    (data: ReturnType<typeof fixture>) => data.ledger.push({ ...data.ledger[0]! }),
    (data: ReturnType<typeof fixture>) => { data.ledger[1]!.reference = key; },
    (data: ReturnType<typeof fixture>) => { data.ledger[1]!.delta += 1; },
    (data: ReturnType<typeof fixture>) => { data.ledger[1]!.allocated_delta = 1; },
    (data: ReturnType<typeof fixture>) => { data.ledger[1]!.balance_after += 1; },
    (data: ReturnType<typeof fixture>) => { data.ledger[1]!.actor_id = key; },
    (data: ReturnType<typeof fixture>) => { data.ledger[1]!.reason += 'changed'; },
  ]) { const data = fixture(); mutation(data); assert.equal(receiptHistoryProjection(data.record, receiptId, data.ledger), null); }
});

test('wrong provenance, key case, stable intent or receipt identity is refused without leaking its raw response', () => {
  for (const mutation of [
    (data: ReturnType<typeof fixture>) => { data.record.scope = 'other-mutation'; },
    (data: ReturnType<typeof fixture>) => { data.record.response.idempotencyKey = key.toUpperCase(); },
    (data: ReturnType<typeof fixture>) => { data.record.response.intent.reason += 'changed'; },
    (data: ReturnType<typeof fixture>) => { data.record.response.receiptId = key; },
    (data: ReturnType<typeof fixture>) => { data.record.response.lines[1]!.variantId = data.record.response.lines[0]!.variantId; },
    (data: ReturnType<typeof fixture>) => { data.record.response.totalQuantity = 7; },
  ]) { const data = fixture(); mutation(data); assert.equal(receiptHistoryProjection(data.record, receiptId, data.ledger), null); }
});

test('malformed numeric, metadata, issue and suspension relations fail closed', () => {
  for (const mutation of [
    (data: ReturnType<typeof fixture>) => { data.record.response.createdAt = 'invalid'; },
    (data: ReturnType<typeof fixture>) => { data.record.response.lines[0]!.balanceBefore = -2_147_483_649; },
    (data: ReturnType<typeof fixture>) => { data.record.response.lines[0]!.inventoryVersion = 2_147_483_648; },
    (data: ReturnType<typeof fixture>) => { data.record.response.lines[0]!.reserved = -1; },
    (data: ReturnType<typeof fixture>) => { data.record.response.lines[0]!.suspended = false; },
    (data: ReturnType<typeof fixture>) => { data.record.response.lines[1]!.suspended = false; },
    (data: ReturnType<typeof fixture>) => { data.record.response.lines[0]!.openIssues.count = 1; },
    (data: ReturnType<typeof fixture>) => { data.record.response.lines[0]!.openIssues.kinds = ['invented']; },
    (data: ReturnType<typeof fixture>) => { data.record.response.lines[0]!.options['nested'] = {} as string; },
    (data: ReturnType<typeof fixture>) => { data.record.response.lines[0]!.available = 1; },
  ]) { const data = fixture(); mutation(data); assert.equal(receiptHistoryProjection(data.record, receiptId, data.ledger), null); }
});

test('existing option entry counts stay valid while the UTF-8 whole-history budget refuses oversized snapshots', () => {
  const accepted = fixture();
  accepted.record.response.lines[0]!.options = Object.fromEntries(Array.from({ length: 1000 }, (_, index) => [`opaque-${index}`, 'İ '.repeat(30)]));
  const item = receiptHistoryProjection(accepted.record, receiptId, accepted.ledger)!;
  assert.equal(Object.keys(item.lines[0]!.options).length, 1000);
  assert.equal(item.lines[0]!.options['opaque-999'], 'İ '.repeat(30));
  const oversized = fixture();
  oversized.record.response.lines[0]!.options = Object.fromEntries(Array.from({ length: 70_000 }, (_, index) => [`opaque-${index}`, '漢'.repeat(100)]));
  assert.ok(Buffer.byteLength(JSON.stringify({ item: { ...oversized.record.response, reason: oversized.record.response.intent.reason } }), 'utf8') > RECEIPT_HISTORY_MAX_BYTES);
  assert.equal(receiptHistoryProjection(oversized.record, receiptId, oversized.ledger), null);
  assert.equal(oversized.ledger.length, 2); assert.equal(oversized.ledger[0]!.delta, 2);
});

test('oversized groups and unsafe versions are refused rather than returning a partial history', () => {
  const oversized = fixture();
  for (let index = 0; index < 30; index++) oversized.record.response.intent.lines.push({ ...oversized.record.response.intent.lines[0]! });
  assert.equal(receiptHistoryProjection(oversized.record, receiptId, oversized.ledger), null);
  const versionOverflow = fixture();
  versionOverflow.record.response.lines[0]!.inventoryVersionBefore = 2_147_483_647;
  versionOverflow.record.response.lines[0]!.inventoryVersion = 2_147_483_648;
  assert.equal(receiptHistoryProjection(versionOverflow.record, receiptId, versionOverflow.ledger), null);
});

test('all thirty original lines remain complete and ordered at the receipt boundary', () => {
  const data = fixture(), template = data.record.response.lines[0]!;
  data.record.response.lines = Array.from({ length: 30 }, (_, index) => {
    const suffix = (index + 1).toString(16).padStart(12, '0'), quantity = index + 1, balanceBefore = index - 15, balanceAfter = balanceBefore + quantity;
    return { ...template, variantId: `33333333-3333-4333-8333-${suffix}`, movementId: `55555555-5555-4555-8555-${suffix}`, quantity, balanceBefore, balanceAfter, openIssues: { count: balanceAfter < 4 ? 2 : 1, kinds: ['count_shortfall'] } };
  });
  data.record.response.intent.lines = data.record.response.lines.map(({ variantId, quantity }) => ({ variantId, quantity }));
  data.record.response.intentHash = receiptIntentSignature(actorId, data.record.response.intent);
  data.record.response.totalQuantity = data.record.response.lines.reduce((sum, line) => sum + line.quantity, 0);
  data.ledger = data.record.response.lines.map(line => ({ id: line.movementId, variant_id: line.variantId, kind: 'receipt_in', delta: line.quantity, reserved_delta: 0, allocated_delta: 0, balance_after: line.balanceAfter, reference: receiptId, reason: data.record.response.intent.reason, actor_id: actorId }));
  const projected = receiptHistoryProjection(data.record, receiptId, data.ledger)!;
  assert.equal(projected.lines.length, 30); assert.equal(projected.totalQuantity, 465);
  assert.deepEqual(projected.lines.map(line => line.variantId), data.record.response.intent.lines.map(line => line.variantId));
  assert.deepEqual(projected.lines, data.record.response.lines);
});
