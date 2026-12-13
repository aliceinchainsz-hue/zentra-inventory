import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  receiptInputSchema, receiptLookupSchema, receiptOperationKey, receiptIntent,
  receiptIntentSignature, receiptReviewToken, receiptIssueSummary, canonicalReceiptValue,
  type ReceiptLookupItem, type ReceiptOpenIssue,
} from '../src/goods-receipt-input.js';

const token = 'a'.repeat(64);
const first = '11111111-1111-4111-8111-111111111111';
const second = 'abcdefab-1234-4123-8123-abcdefabcdef';
const line = (variantId = first) => ({ variantId, quantity: 2, inventoryVersion: 7, reviewToken: token });
const body = () => ({ reason: '  Yeni gelen ürünler  ', lines: [line()] });

test('receipt input permits only bounded positive incoming quantities and stock review guards', () => {
  assert.equal(receiptInputSchema.parse(body()).reason, 'Yeni gelen ürünler');
  for (const quantity of [0, -1, 1.5, 1_000_001, Number.MAX_SAFE_INTEGER, '2', null, Infinity, NaN]) assert.equal(receiptInputSchema.safeParse({ ...body(), lines: [{ ...line(), quantity }] }).success, false);
  for (const change of [{ inventoryVersion: 0 }, { inventoryVersion: '7' }, { inventoryVersion: 2_147_483_648 }, { reviewToken: 'abc' }, { reviewToken: 'A'.repeat(64) }, { variantId: 'not-an-id' }]) assert.equal(receiptInputSchema.safeParse({ ...body(), lines: [{ ...line(), ...change }] }).success, false);
  for (const quantity of [1, 1_000_000]) assert.equal(receiptInputSchema.safeParse({ ...body(), lines: [{ ...line(), quantity }] }).success, true);
});

test('receipt rejects duplicate canonical variants, too many rows and supplied stock/provider/money fields', () => {
  assert.equal(receiptInputSchema.safeParse({ ...body(), lines: [line(second), line(second.toUpperCase())] }).success, false);
  assert.equal(receiptInputSchema.safeParse({ ...body(), lines: [] }).success, false);
  assert.equal(receiptInputSchema.safeParse({ ...body(), lines: Array.from({ length: 30 }, () => line(randomUUID())) }).success, true);
  assert.equal(receiptInputSchema.safeParse({ ...body(), lines: Array.from({ length: 31 }, () => line(randomUUID())) }).success, false);
  for (const field of ['balance', 'reserved', 'allocated', 'safety', 'suspended', 'priceCents', 'websitePublished', 'supplier', 'channel']) {
    assert.equal(receiptInputSchema.safeParse({ ...body(), [field]: 1 }).success, false);
    assert.equal(receiptInputSchema.safeParse({ ...body(), lines: [{ ...line(), [field]: 1 }] }).success, false);
  }
});

test('exact lookup preserves leading zeros, case, whitespace, Unicode and literal wildcard characters', () => {
  for (const value of ['000AbC', ' MiXeD SKU ', 'İı_Ürün', 'A%_B']) assert.equal(receiptLookupSchema.parse({ kind: 'sku', value }).value, value);
  assert.equal(receiptLookupSchema.parse({ kind: 'barcode', value: '000001AbC' }).value, '000001AbC');
  assert.equal(receiptLookupSchema.parse({ kind: 'id', value: second.toUpperCase() }).value, second);
  for (const query of [{ kind: 'name', value: 'Ürün' }, { kind: 'sku', value: '' }, { kind: 'sku', value: 'a'.repeat(101) }, { kind: 'barcode', value: 'a'.repeat(41) }, { kind: 'barcode', value: 123 }, { kind: 'id', value: 'x' }, { kind: 'sku', value: 'SKU', extra: true }, { kind: ['sku', 'barcode'], value: 'SKU' }, { kind: 'sku', value: ['SKU', 'another'] }]) assert.equal(receiptLookupSchema.safeParse(query).success, false);
});

test('entity IDs canonicalize while operation key case remains opaque', () => {
  assert.equal(receiptInputSchema.parse({ ...body(), lines: [line(second.toUpperCase())] }).lines[0]!.variantId, second);
  assert.equal(receiptOperationKey(second.toUpperCase()), second.toUpperCase());
  for (const key of [undefined, '', 'key', second + '-extra']) assert.throws(() => receiptOperationKey(key));
});

test('stable receipt intent ignores refreshed guards and input order without merging changed goods', () => {
  const parsed = receiptInputSchema.parse({ reason: 'Yeni ürün teslimi', lines: [line(second), line(first)] });
  const refreshed = receiptInputSchema.parse({ reason: ' Yeni ürün teslimi ', lines: [{ ...line(first), inventoryVersion: 99, reviewToken: 'b'.repeat(64) }, { ...line(second.toUpperCase()), inventoryVersion: 25, reviewToken: 'c'.repeat(64) }] });
  assert.deepEqual(receiptIntent(parsed), receiptIntent(refreshed));
  const signature = receiptIntentSignature(second, receiptIntent(parsed));
  assert.equal(receiptIntentSignature(second.toUpperCase(), receiptIntent(refreshed)), signature);
  const expected = createHash('sha256').update(JSON.stringify([second, 'POST', '/inventory/receipts', { lines: [{ quantity: 2, variantId: first }, { quantity: 2, variantId: second }], reason: 'Yeni ürün teslimi' }])).digest('hex');
  assert.equal(signature, expected);
  for (const changed of [{ ...receiptIntent(parsed), reason: 'Başka bir teslim' }, { ...receiptIntent(parsed), lines: [{ variantId: first, quantity: 3 }, { variantId: second, quantity: 2 }] }, { ...receiptIntent(parsed), lines: [{ variantId: randomUUID(), quantity: 2 }, { variantId: second, quantity: 2 }] }]) assert.notEqual(receiptIntentSignature(second, changed), signature);
  assert.notEqual(receiptIntentSignature(first, receiptIntent(parsed)), signature);
});

function reviewed(): Omit<ReceiptLookupItem, 'reviewToken'> {
  return { variantId: first, productId: second, productName: 'Ürün', productStatus: 'active', sku: ' MiXeD ', barcode: '000AbC', options: { Beden: ' 36 ', color: 'Mavi' }, balance: -4, reserved: 2, allocated: 3, safety: 1, suspended: true, available: 0, inventoryVersion: 8, openIssues: { count: 1, kinds: ['count_shortfall'] } };
}
const issue = (): ReceiptOpenIssue => ({ id: first, kind: 'count_shortfall', reference: 'opaque-receipt', detail: 'İnceleme' });

test('review fingerprint changes for identities, reviewed stock and suspension/issue-only edits', () => {
  const item = reviewed(), issues = [issue()], original = receiptReviewToken(item, issues);
  for (const change of [{ sku: ' mixed ' }, { barcode: '000abc' }, { productName: 'Değişen ürün' }, { productStatus: 'archived' }, { options: { ...item.options, Beden: '36' } }, { balance: -3 }, { reserved: 1 }, { allocated: 2 }, { safety: 0 }, { suspended: false }, { inventoryVersion: 9 }]) assert.notEqual(receiptReviewToken({ ...item, ...change }, issues), original);
  for (const changed of [[], [{ ...issue(), detail: 'Yeni inceleme' }], [{ ...issue(), reference: 'new-reference' }], [{ ...issue(), kind: 'paid_stock_shortfall' }], [issue(), { ...issue(), id: second }]]) assert.notEqual(receiptReviewToken(item, changed), original);
});

test('fingerprint ignores object and issue ordering while preserving opaque option keys/values', () => {
  const item = reviewed(), issues = [issue(), { ...issue(), id: second, kind: 'legacy_suspension_review' }];
  const reordered = { ...item, options: { color: 'Mavi', Beden: ' 36 ' } };
  assert.equal(receiptReviewToken(item, issues), receiptReviewToken(reordered, [...issues].reverse()));
  assert.deepEqual(receiptIssueSummary(issues), { count: 2, kinds: ['count_shortfall', 'legacy_suspension_review'] });
  const options = JSON.parse('{"":"", "__proto__":"literal", "İ":"ı"}') as Record<string, string>;
  assert.equal(receiptReviewToken({ ...item, options }, issues).length, 64);
  const canonicalOptions = canonicalReceiptValue(options) as Record<string, string>;
  assert.equal(Object.getPrototypeOf(canonicalOptions), Object.prototype);
  assert.equal(Object.hasOwn(canonicalOptions, '__proto__'), true);
  assert.equal(canonicalOptions.__proto__, 'literal');
  assert.equal(canonicalOptions[''], ''); assert.equal(canonicalOptions['İ'], 'ı');
});
