import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  VARIANT_CORRECTION_INTEGER_MAX, VARIANT_CORRECTION_RESPONSE_BYTES_MAX,
  variantCorrectionIntent, variantCorrectionIntentJson, variantCorrectionOperationKey,
  variantCorrectionRecordedResultProjection, variantCorrectionResultProjection,
  variantCorrectionSchema, variantCorrectionTargetId,
} from '../src/variant-correction-input.js';

const actorId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', variantId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const productId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', key = 'DDDDDDDD-DDDD-4DDD-8DDD-DDDDDDDDDDDD';
const intent = { sku: '  AbC  ', barcode: '000Çağ._-01', options: { size: ' 38 ', color: 'Mavi' } };
const body = { ...intent, version: 1, productVersion: 7 };
function committed() {
  return { ok: true, actorId, variantId, productId, idempotencyKey: key, changed: true, intent,
    before: { sku: 'Before', barcode: '001', options: {}, version: 1, productVersion: 7 },
    after: { ...intent, version: 2, productVersion: 8 } };
}
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

test('VARIANT_CORRECTION input preserves exact strings and rejects missing, malformed and unrelated fields', () => {
  assert.deepEqual(variantCorrectionSchema.parse(body), body);
  for (const change of [{ sku: '' }, { sku: ' \t\n ' }, { sku: 'x'.repeat(101) }, { barcode: '' }, { barcode: 'a'.repeat(41) },
    { barcode: 'a b' }, { barcode: 'A/B' }, { options: { ['k'.repeat(41)]: 'v' } }, { options: { k: 'v'.repeat(101) } },
    { options: { k: 1 } }, { version: 0 }, { productVersion: 1.1 }, { productVersion: VARIANT_CORRECTION_INTEGER_MAX + 1 },
    { priceCents: 1200 }, { vatRate: 20 }, { origin: 'US' }, { initialStock: 1 }, { productId }, { balance: 10 }]) {
    assert.equal(variantCorrectionSchema.safeParse({ ...body, ...change }).success, false);
  }
  for (const omitted of ['sku', 'barcode', 'options', 'version', 'productVersion']) {
    const incomplete: Record<string, unknown> = { ...body }; delete incomplete[omitted];
    assert.equal(variantCorrectionSchema.safeParse(incomplete).success, false);
  }
  assert.equal(variantCorrectionSchema.safeParse({ ...body, options: { '': '', ' ': ' exact ' } }).success, true);
});
test('VARIANT_CORRECTION exact full intent ignores both review revisions and only canonicalizes option key order', () => {
  const first = variantCorrectionIntent(variantCorrectionSchema.parse(body));
  const second = variantCorrectionIntent(variantCorrectionSchema.parse({ ...body, options: { color: 'Mavi', size: ' 38 ' }, version: 99, productVersion: 88 }));
  assert.equal(variantCorrectionIntentJson(first), variantCorrectionIntentJson(second));
  assert.equal(variantCorrectionIntentJson(first), JSON.stringify({ barcode: intent.barcode, options: { color: 'Mavi', size: ' 38 ' }, sku: intent.sku }));
  for (const changed of [{ ...first, sku: first.sku.trim() }, { ...first, barcode: first.barcode.toUpperCase() }, { ...first, options: { size: '38', color: 'Mavi' } }]) {
    assert.notEqual(variantCorrectionIntentJson(first), variantCorrectionIntentJson(changed));
  }
});
test('VARIANT_CORRECTION entity IDs normalize and operation key casing remains opaque', () => {
  assert.equal(variantCorrectionTargetId.parse(variantId.toUpperCase()), variantId);
  assert.equal(variantCorrectionOperationKey(key), key);
  assert.notEqual(variantCorrectionOperationKey(key), variantCorrectionOperationKey(key.toLowerCase()));
  for (const invalid of [undefined, '', ` ${key}`, key.slice(1)]) assert.throws(() => variantCorrectionOperationKey(invalid));
});
test('VARIANT_CORRECTION distinct locale-equivalent Unicode option keys have a total exact canonical order', () => {
  const composed = 'é', decomposed = 'e\u0301';
  assert.notEqual(composed, decomposed); assert.equal(composed.localeCompare(decomposed), 0);
  const a = variantCorrectionIntent(variantCorrectionSchema.parse({ ...body, options: { [composed]: 'first', [decomposed]: 'second' } }));
  const b = variantCorrectionIntent(variantCorrectionSchema.parse({ ...body, options: { [decomposed]: 'second', [composed]: 'first' } }));
  assert.equal(variantCorrectionIntentJson(a), variantCorrectionIntentJson(b));
  assert.equal(digest(variantCorrectionIntentJson(a)), digest(variantCorrectionIntentJson(b)));
  assert.deepEqual(a.options, { [decomposed]: 'second', [composed]: 'first' });
  assert.notEqual(variantCorrectionIntentJson(a), variantCorrectionIntentJson({ ...a, options: { [composed]: 'second', [decomposed]: 'first' } }));
});
test('VARIANT_CORRECTION ACK binds actor target opaque key exact intent and valid before/after revisions', () => {
  const ack = committed(); assert.deepEqual(variantCorrectionResultProjection(ack, actorId, variantId, key, intent), ack);
  for (const invalid of [null, {}, [], { ...ack, actorId: productId }, { ...ack, variantId: actorId },
    { ...ack, actorId: actorId.toUpperCase() }, { ...ack, idempotencyKey: key.toLowerCase() },
    { ...ack, productId: 'invalid' }, { ...ack, ok: false }, { ...ack, changed: false },
    { ...ack, after: { ...ack.after, version: 3 } }, { ...ack, after: { ...ack.after, productVersion: 7 } },
    { ...ack, after: { ...ack.after, barcode: 'altered' } }, { ...ack, before: { ...ack.after, version: 1, productVersion: 7 } },
    { ...ack, after: { ...ack.after, version: VARIANT_CORRECTION_INTEGER_MAX + 1 } },
    { ...ack, provider: 'private' }, { ...ack, intent: { ...intent, token: 'private' } }, { ...ack, before: { ...ack.before, balance: 0 } }]) {
    assert.equal(variantCorrectionResultProjection(invalid, actorId, variantId, key, intent), null);
  }
  assert.equal(variantCorrectionResultProjection(ack, actorId, variantId, key, { ...intent, sku: intent.sku.trim() }), null);
});
test('VARIANT_CORRECTION no-op ACK keeps exact identity and versions including revision ceiling', () => {
  const ack = committed(), state = { ...intent, version: VARIANT_CORRECTION_INTEGER_MAX, productVersion: VARIANT_CORRECTION_INTEGER_MAX };
  const noop = { ...ack, changed: false, before: state, after: { ...state } };
  assert.deepEqual(variantCorrectionResultProjection(noop, actorId, variantId, key), noop);
  assert.equal(variantCorrectionResultProjection({ ...noop, after: { ...state, productVersion: 1 } }, actorId, variantId, key), null);
});
test('VARIANT_CORRECTION bounded ACK and recorded hash fail closed for corrupted or oversized stored evidence', () => {
  const ack = committed(), originalHash = digest(variantCorrectionIntentJson(intent));
  assert.deepEqual(variantCorrectionRecordedResultProjection(ack, actorId, variantId, key, originalHash, digest), ack);
  const altered = { ...ack, intent: { ...intent, barcode: 'Altered' }, after: { ...ack.after, barcode: 'Altered' } };
  assert.equal(variantCorrectionRecordedResultProjection(altered, actorId, variantId, key, originalHash, digest), null);
  for (const hash of [undefined, '', originalHash.toUpperCase(), '0'.repeat(64)]) assert.equal(variantCorrectionRecordedResultProjection(ack, actorId, variantId, key, hash, digest), null);
  const huge = Object.fromEntries(Array.from({ length: 5000 }, (_, n) => [String(n), 'ğ'.repeat(100)]));
  const oversized = { ...ack, intent: { ...intent, options: huge }, after: { ...ack.after, options: huge } };
  assert.ok(Buffer.byteLength(JSON.stringify(oversized)) > VARIANT_CORRECTION_RESPONSE_BYTES_MAX);
  assert.equal(variantCorrectionResultProjection(oversized, actorId, variantId, key), null);
});
