import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  VARIANT_CORRECTION_RESPONSE_BYTES_MAX, variantCorrectionIntentJson,
  variantCorrectionRejectionProjection, variantCorrectionRecordedRejectionProjection,
} from '../src/variant-correction-input.js';

const actorId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', variantId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const productId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', key = 'DDDDDDDD-DDDD-4DDD-8DDD-DDDDDDDDDDDD';
const intent = { sku: '  Exact SKU  ', barcode: '000Çağ._-01', options: { color: ' Mavi ', size: '38' } };
const rejection = () => ({ ok: false as const, actorId, variantId, productId, idempotencyKey: key,
  code: 'VARIANT_CORRECTION_IDENTITY_CONFLICT' as const, intent });
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

test('VARIANT_CORRECTION terminal rejection accepts only bounded exact identity-conflict evidence', () => {
  const value = rejection(); assert.deepEqual(variantCorrectionRejectionProjection(value, actorId, variantId, key, intent), value);
  for (const invalid of [null, {}, [], { ...value, ok: true }, { ...value, actorId: productId }, { ...value, variantId: actorId },
    { ...value, actorId: actorId.toUpperCase() }, { ...value, productId: 'invalid' }, { ...value, idempotencyKey: key.toLowerCase() },
    { ...value, code: 'VARIANT_CORRECTION_BUSY' }, { ...value, state: 'rejected' }, { ...value, before: intent },
    { ...value, version: 1 }, { ...value, provider: 'private' }, { ...value, intent: { ...intent, balance: 0 } }]) {
    assert.equal(variantCorrectionRejectionProjection(invalid, actorId, variantId, key, intent), null);
  }
  assert.equal(variantCorrectionRejectionProjection(value, actorId, variantId, key, { ...intent, sku: intent.sku.trim() }), null);
  const huge = { ...value, intent: { ...intent, options: Object.fromEntries(Array.from({ length: 5000 }, (_, n) => [String(n), 'ğ'.repeat(100)])) } };
  assert.ok(Buffer.byteLength(JSON.stringify(huge)) > VARIANT_CORRECTION_RESPONSE_BYTES_MAX);
  assert.equal(variantCorrectionRejectionProjection(huge, actorId, variantId, key), null);
});

test('VARIANT_CORRECTION terminal rejection validates the recorded request hash rather than accepting a coherent altered intent', () => {
  const value = rejection(), originalHash = digest(variantCorrectionIntentJson(intent));
  assert.deepEqual(variantCorrectionRecordedRejectionProjection(value, actorId, variantId, key, originalHash, digest), value);
  for (const invalid of [undefined, '', originalHash.toUpperCase(), '0'.repeat(64)]) {
    assert.equal(variantCorrectionRecordedRejectionProjection(value, actorId, variantId, key, invalid, digest), null);
  }
  const changed = { ...value, intent: { ...intent, barcode: 'Coherently-Altered' } };
  assert.equal(variantCorrectionRecordedRejectionProjection(changed, actorId, variantId, key, originalHash, digest), null);
});

test('VARIANT_CORRECTION terminal rejection JSONB reordering preserves both distinct Unicode option keys and exact values', () => {
  const options = { 'é': 'composed exact', 'e\u0301': 'decomposed exact' }, value = { ...rejection(), intent: { ...intent, options } };
  const reordered = { ...value, intent: { ...value.intent, options: { 'e\u0301': 'decomposed exact', 'é': 'composed exact' } } };
  const originalHash = digest(variantCorrectionIntentJson(value.intent));
  assert.deepEqual(variantCorrectionRecordedRejectionProjection(reordered, actorId, variantId, key, originalHash, digest), reordered);
  const changed = { ...value, intent: { ...value.intent, options: { 'é': 'decomposed exact', 'e\u0301': 'composed exact' } } };
  assert.equal(variantCorrectionRecordedRejectionProjection(changed, actorId, variantId, key, originalHash, digest), null);
});
