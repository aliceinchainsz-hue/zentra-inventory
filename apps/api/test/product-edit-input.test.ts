import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  PRODUCT_EDIT_INTEGER_MAX, PRODUCT_EDIT_RESPONSE_BYTES_MAX, productEditIntent, productEditIntentJson,
  productEditOperationKey, productEditRecordedResultProjection, productEditResultProjection, productEditSchema, productEditTargetId,
} from '../src/product-edit-input.js';

const actorId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', productId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const key = 'CCCCCCCC-CCCC-4CCC-8CCC-CCCCCCCCCCCC';
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
function committed() {
  return { ok: true as const, actorId, productId, idempotencyKey: key,
    intent: { name: 'Kaydedilen ürün', brand: ' MiXeD ', images: ['/images/First.JPG', 'https://images.example.invalid/A.jpg?Case=Exact'] },
    beforeVersion: 7, afterVersion: 8, contentJobId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' };
}

test('metadata edit retains existing optional fields and name-only normalization', () => {
  const input = productEditSchema.parse({ name: '  İpek ürün  ', description: '  açıklama\n ', brand: ' ZN ', category: ' Elbise ', images: ['/images/A.jpg'], version: 1 });
  assert.deepEqual(input, { name: 'İpek ürün', description: '  açıklama\n ', brand: ' ZN ', category: ' Elbise ', images: ['/images/A.jpg'], version: 1 });
  assert.deepEqual(productEditIntent(productEditSchema.parse({ version: 1 })), {});
  // Retain the original positive-int input rule; the stored INTEGER limit is
  // checked against the actual row before an initial revision is written.
  assert.equal(productEditSchema.parse({ version: PRODUCT_EDIT_INTEGER_MAX + 1 }).version, PRODUCT_EDIT_INTEGER_MAX + 1);
  for (const invalid of [{ version: 0 }, { version: 1.5 }, { version: '1' }, { name: ' A ' }, { brand: '' }, { category: '' },
    { name: 'n'.repeat(101) }, { description: 'd'.repeat(30001) }, { brand: 'b'.repeat(101) }, { category: 'c'.repeat(201) },
    { images: Array(9).fill('/images/A.jpg') }, { images: ['https://user:password@example.invalid/A.jpg'] }, { images: ['http://example.invalid/A.jpg'] },
    { images: [' /images/A.jpg'] }, { modelCode: 'new' }, { sku: 'new' }, { balance: 1 }, { websitePublished: true }, { trendyolDesired: true }, { status: 'active' }]) {
    assert.equal(productEditSchema.safeParse({ version: 1, ...invalid }).success, false);
  }
  for (const field of ['name', 'description', 'brand', 'category', 'images']) assert.equal(productEditSchema.safeParse({ version: 1, [field]: null }).success, false);
});
test('stable intent excludes only version and preserves omission, opaque values and image order', () => {
  const first = productEditIntent(productEditSchema.parse({ version: 1, description: '', brand: ' ZN ', images: ['/images/B.jpg', '/images/A.jpg'], name: '  Ürün  ' }));
  const later = productEditIntent(productEditSchema.parse({ name: 'Ürün', images: ['/images/B.jpg', '/images/A.jpg'], brand: ' ZN ', description: '', version: 99 }));
  assert.deepEqual(first, later);
  assert.equal(productEditIntentJson(first), '{"brand":" ZN ","description":"","images":["/images/B.jpg","/images/A.jpg"],"name":"Ürün"}');
  assert.notEqual(productEditIntentJson(first), productEditIntentJson({ ...first, brand: 'ZN' }));
  assert.notEqual(productEditIntentJson(first), productEditIntentJson({ ...first, images: [...first.images!].reverse() }));
  const { description: _description, ...omitted } = first;
  assert.notEqual(productEditIntentJson(first), productEditIntentJson(omitted));
  assert.notEqual(productEditIntentJson({}), productEditIntentJson({ images: [] }));
});
test('only entity UUIDs normalize and operation key case remains exact', () => {
  assert.equal(productEditTargetId.parse(productId.toUpperCase()), productId);
  assert.equal(productEditOperationKey(key), key);
  assert.notEqual(productEditOperationKey(key), productEditOperationKey(key.toLowerCase()));
  for (const invalid of [undefined, '', ` ${key}`, key.slice(1), `${key}-more`]) assert.throws(() => productEditOperationKey(invalid));
});
test('immutable acknowledgement accepts partial and empty intents without inheriting full metadata', () => {
  const result = committed();
  assert.deepEqual(productEditResultProjection(result, actorId, productId, key, result.intent), result);
  const empty = { ...result, intent: {}, contentJobId: null };
  assert.deepEqual(productEditResultProjection(empty, actorId, productId, key, {}), empty);
  assert.deepEqual(Object.keys(productEditResultProjection(result, actorId, productId, key)!).sort(),
    ['ok', 'actorId', 'productId', 'idempotencyKey', 'intent', 'beforeVersion', 'afterVersion', 'contentJobId'].sort());
});
test('wrong target, actor, opaque key and malformed stored shapes fail closed', () => {
  const result = committed();
  for (const raw of [null, {}, [], { ...result, ok: false }, { ...result, actorId: actorId.toUpperCase() }, { ...result, productId: 'invalid' },
    { ...result, contentJobId: 'invalid' }, { ...result, afterVersion: result.beforeVersion }, { ...result, afterVersion: result.afterVersion + 1 },
    { ...result, beforeVersion: PRODUCT_EDIT_INTEGER_MAX, afterVersion: PRODUCT_EDIT_INTEGER_MAX + 1 },
    { ...result, intent: { ...result.intent, name: ' unparsed name ' } }, { ...result, intent: { ...result.intent, version: 7 } },
    { ...result, customer: { secret: 'never-return' } }, { ...result, intent: { ...result.intent, token: 'never-return' } }]) {
    assert.equal(productEditResultProjection(raw, actorId, productId, key), null);
  }
  assert.equal(productEditResultProjection(result, productId, productId, key), null);
  assert.equal(productEditResultProjection(result, actorId, actorId, key), null);
  assert.equal(productEditResultProjection(result, actorId, productId, key.toLowerCase()), null);
});
test('coherent altered metadata cannot claim submitted intent or original durable request hash', () => {
  const result = committed(), requestHash = digest(productEditIntentJson(result.intent));
  assert.deepEqual(productEditRecordedResultProjection(result, actorId, productId, key, requestHash, digest), result);
  const altered = { ...result, intent: { ...result.intent, name: 'Başka bir ürün' } };
  // IDs, versions, key and job stay coherent; intent provenance still matters.
  assert.deepEqual(productEditResultProjection(altered, actorId, productId, key), altered);
  assert.equal(productEditResultProjection(altered, actorId, productId, key, result.intent), null);
  assert.equal(productEditRecordedResultProjection(altered, actorId, productId, key, requestHash, digest), null);
  for (const invalid of [null, undefined, '', 'invalid', requestHash.toUpperCase(), '0'.repeat(64)]) {
    assert.equal(productEditRecordedResultProjection(result, actorId, productId, key, invalid, digest), null);
  }
});
test('provided empty fields and inherited omitted fields are distinct recovery intents', () => {
  const result = { ...committed(), intent: { name: 'Ürün' } };
  assert.deepEqual(productEditResultProjection(result, actorId, productId, key, { name: 'Ürün' }), result);
  assert.equal(productEditResultProjection(result, actorId, productId, key, { name: 'Ürün', description: '' }), null);
  assert.equal(productEditResultProjection(result, actorId, productId, key, { name: 'Ürün', images: [] }), null);
});
test('all maximum existing editable values fit the bounded UTF8 acknowledgement without loss', () => {
  const image = '/images/' + 'a'.repeat(2040);
  const intent = productEditIntent(productEditSchema.parse({ name: 'ü'.repeat(100), description: '\u0000'.repeat(30000), brand: 'ü'.repeat(100), category: 'ü'.repeat(200), images: Array(8).fill(image), version: 1 }));
  const result = { ...committed(), intent, beforeVersion: 1, afterVersion: 2, contentJobId: null };
  assert.ok(Buffer.byteLength(JSON.stringify(result), 'utf8') < PRODUCT_EDIT_RESPONSE_BYTES_MAX);
  assert.deepEqual(productEditResultProjection(result, actorId, productId, key, intent), result);
  assert.equal(productEditResultProjection({ ...result, unexpected: 'x'.repeat(PRODUCT_EDIT_RESPONSE_BYTES_MAX) }, actorId, productId, key), null);
});
