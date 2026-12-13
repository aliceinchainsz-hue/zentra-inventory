import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { PRICE_CENTS_MAX, PRICE_INTEGER_MAX, priceIntent, priceIntentJson, priceOperationKey, priceRecordedResultProjection, priceResultProjection, priceTargetId, priceUpdateSchema } from '../src/price-update-input.js';

const actorId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', variantId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const key = 'DDDDDDDD-DDDD-4DDD-8DDD-DDDDDDDDDDDD';
function committed() {
  return { ok: true, actorId, variantId, productId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', idempotencyKey: key, changed: true,
    intent: { priceCents: 1100, listPriceCents: 1300 },
    before: { priceCents: 1000, listPriceCents: 1200, version: 1, productVersion: 7 },
    after: { priceCents: 1100, listPriceCents: 1300, version: 2, productVersion: 8 },
    priceJobId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' };
}
test('existing price body remains strict and rejects money, revision and extra mutation fields', () => {
  const body = { priceCents: 1000, listPriceCents: 1200, version: 1 };
  assert.deepEqual(priceUpdateSchema.parse(body), body);
  for (const patch of [{ priceCents: 0 }, { priceCents: -1 }, { priceCents: 1.1 }, { priceCents: PRICE_CENTS_MAX + 1 },
    { listPriceCents: 999 }, { version: 0 }, { version: PRICE_INTEGER_MAX + 1 }, { version: 1.5 },
    { vatRate: 20 }, { origin: 'US' }, { sku: 'renamed' }, { options: {} }, { balance: 100 }]) {
    assert.equal(priceUpdateSchema.safeParse({ ...body, ...patch }).success, false);
  }
  assert.equal(priceUpdateSchema.safeParse({ priceCents: 1000, version: 1 }).success, false);
  assert.deepEqual(priceUpdateSchema.parse({ priceCents: PRICE_CENTS_MAX, listPriceCents: PRICE_CENTS_MAX, version: PRICE_INTEGER_MAX }), { priceCents: PRICE_CENTS_MAX, listPriceCents: PRICE_CENTS_MAX, version: PRICE_INTEGER_MAX });
});
test('review version can refresh while the stable two-price intent stays exact', () => {
  assert.deepEqual(priceIntent(priceUpdateSchema.parse({ priceCents: 1100, listPriceCents: 1300, version: 1 })),
    priceIntent(priceUpdateSchema.parse({ listPriceCents: 1300, version: 99, priceCents: 1100 })));
  assert.notDeepEqual(priceIntent(priceUpdateSchema.parse({ priceCents: 1100, listPriceCents: 1300, version: 1 })),
    priceIntent(priceUpdateSchema.parse({ priceCents: 1101, listPriceCents: 1300, version: 1 })));
});
test('entity UUID casing normalizes while valid opaque operation keys keep exact case', () => {
  assert.equal(priceTargetId.parse(variantId.toUpperCase()), variantId);
  assert.equal(priceOperationKey(key), key); assert.notEqual(priceOperationKey(key), priceOperationKey(key.toLowerCase()));
  for (const invalid of [undefined, '', ` ${key}`, key.slice(1), 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa-more']) assert.throws(() => priceOperationKey(invalid));
});
test('recovery projects only the immutable original transition and removes unneeded private fields', () => {
  const result = committed();
  assert.deepEqual(priceResultProjection({ ...result, provider: { password: 'private' }, session: 'private', before: { ...result.before, balance: 999 }, intent: { ...result.intent, token: 'private' } }, actorId, variantId, key), result);
  assert.deepEqual(priceResultProjection(result, actorId, variantId, key), result);
});
test('wrong actor, target or exact key never becomes a successful recovery result', () => {
  const result = committed();
  for (const [actor, target, operation] of [[variantId, variantId, key], [actorId, actorId, key], [actorId, variantId, key.toLowerCase()]]) {
    assert.equal(priceResultProjection(result, actor!, target!, operation!), null);
  }
  for (const raw of [null, {}, [], { ...result, actorId: actorId.toUpperCase() }, { ...result, productId: 'invalid' }, { ...result, ok: false }]) assert.equal(priceResultProjection(raw, actorId, variantId, key), null);
});
test('malformed successful-looking price transitions cannot release a pending operation', () => {
  const result = committed();
  for (const raw of [{ ...result, priceJobId: null }, { ...result, after: { ...result.after, priceCents: 1150 } },
    { ...result, after: { ...result.after, productVersion: 7 } }, { ...result, after: { ...result.after, version: 3 } },
    { ...result, before: { ...result.before, version: PRICE_INTEGER_MAX }, after: { ...result.after, version: PRICE_INTEGER_MAX + 1 } },
    { ...result, changed: false }, { ...result, intent: { priceCents: 1301, listPriceCents: 1300 } }]) {
    assert.equal(priceResultProjection(raw, actorId, variantId, key), null);
  }
});
test('an exact no-op retains its original revisions without inventing a queue job', () => {
  const result = committed(), snapshot = { ...result.after, version: PRICE_INTEGER_MAX, productVersion: PRICE_INTEGER_MAX };
  const noop = { ...result, changed: false, before: snapshot, after: { ...snapshot }, priceJobId: null };
  assert.deepEqual(priceResultProjection(noop, actorId, variantId, key), noop);
  assert.equal(priceResultProjection({ ...noop, priceJobId: result.priceJobId }, actorId, variantId, key), null);
  assert.equal(priceResultProjection({ ...noop, after: { ...snapshot, version: 1 } }, actorId, variantId, key), null);
});
test('coherently changed durable response intent cannot claim the original input or original stored hash', () => {
  const result = committed(), originalIntent = { priceCents: 1100, listPriceCents: 1300 };
  const digest = (text: string) => createHash('sha256').update(text).digest('hex');
  const requestHash = digest('{"listPriceCents":1300,"priceCents":1100}');
  assert.equal(priceIntentJson(originalIntent), '{"listPriceCents":1300,"priceCents":1100}');
  assert.deepEqual(priceResultProjection(result, actorId, variantId, key, originalIntent), result);
  assert.deepEqual(priceRecordedResultProjection(result, actorId, variantId, key, requestHash, digest), result);
  const altered = { ...result, intent: { priceCents: 1150, listPriceCents: 1350 }, after: { ...result.after, priceCents: 1150, listPriceCents: 1350 } };
  // A valid-looking transition alone is insufficient: all IDs, key, revisions
  // and job stay valid while only intent and after prices change coherently.
  assert.deepEqual(priceResultProjection(altered, actorId, variantId, key), altered);
  assert.equal(priceResultProjection(altered, actorId, variantId, key, originalIntent), null);
  assert.equal(priceRecordedResultProjection(altered, actorId, variantId, key, requestHash, digest), null);
});
test('recorded recovery validates the canonical price hash and preserves exact key case', () => {
  const result = committed(), digest = (text: string) => createHash('sha256').update(text).digest('hex');
  const requestHash = digest(priceIntentJson(result.intent));
  for (const invalid of [undefined, null, '', 'invalid', requestHash.toUpperCase(), '0'.repeat(64)]) assert.equal(priceRecordedResultProjection(result, actorId, variantId, key, invalid, digest), null);
  assert.equal(priceRecordedResultProjection(result, actorId, variantId, key.toLowerCase(), requestHash, digest), null);
  assert.deepEqual(priceRecordedResultProjection({ ...result, provider: { token: 'private' } }, actorId, variantId, key, requestHash, digest), result);
  const noop = { ...result, changed: false, before: { ...result.after }, after: { ...result.after }, priceJobId: null };
  assert.deepEqual(priceRecordedResultProjection(noop, actorId, variantId, key, requestHash, digest), noop);
});
