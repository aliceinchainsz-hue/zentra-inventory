import test from 'node:test';
import assert from 'node:assert/strict';
import { checkoutSummaryLines } from '../src/checkout-summary.js';

const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const row = { variant_id: id.toUpperCase(), quantity: 2, unit_price_cents: 12345, product_name: ' Güncel İpek ', sku: 'MiXeD-000', options: { ' BEDEN ': '', 'Özel🌺': 'I\u0307', ['__proto__']: 'literal' } };

test('checkout summary whitelists recorded monetary values and literal current identity only', () => {
  const result = checkoutSummaryLines([{ ...row, price_cents: 99000, balance: 999, reserved: 10, token_hash: 'private', customer: 'private', request_hash: 'private' }], 24690)!;
  assert.deepEqual(result, [{ variantId: id, quantity: 2, unitPriceCents: 12345, subtotalCents: 24690, productName: row.product_name, sku: row.sku, options: row.options }]);
  assert.notStrictEqual(result[0]!.options, row.options);
  assert.equal(result[0]!.options.__proto__, 'literal');
  assert.doesNotMatch(JSON.stringify(result), /private|token_hash|customer|request_hash|balance|reserved/);
});

test('the complete thirty-line boundary is accepted, while thirty-one lines are never partially returned', () => {
  const rows = Array.from({ length: 30 }, (_, index) => ({ ...row, variant_id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, '0')}`, quantity: 1 }));
  assert.equal(checkoutSummaryLines(rows, 30 * 12345)!.length, 30);
  assert.equal(checkoutSummaryLines([...rows, { ...row, variant_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', quantity: 1 }], 31 * 12345), null);
});

test('case-equivalent duplicate variants and absent cohorts cannot certify a sale summary', () => {
  assert.equal(checkoutSummaryLines([row, { ...row, variant_id: id }], 49380), null);
  assert.equal(checkoutSummaryLines([], 24690), null);
  for (const variant_id of [null, undefined, 7, 'SKU-000', 'aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa']) assert.equal(checkoutSummaryLines([{ ...row, variant_id }], 24690), null);
});

test('strict original quantity, price and total validation refuses strings, invalid numbers and inconsistent sums', () => {
  for (const quantity of [0, -1, 1.5, 100, '2', null, Number.NaN]) assert.equal(checkoutSummaryLines([{ ...row, quantity }], 24690), null);
  for (const unit_price_cents of [0, -1, 1.5, '12345', null, Number.POSITIVE_INFINITY, 2000000001]) assert.equal(checkoutSummaryLines([{ ...row, unit_price_cents }], 24690), null);
  for (const total of [0, -1, 24689, 24691, '24690', null, Number.NaN, 2000000001]) assert.equal(checkoutSummaryLines([row], total), null);
  assert.equal(checkoutSummaryLines([{ ...row, quantity: 99, unit_price_cents: 2000000000 }], 2000000000), null);
  assert.equal(checkoutSummaryLines([{ ...row, quantity: 1, unit_price_cents: 2000000000 }], 2000000000)![0]!.subtotalCents, 2000000000);
});

test('missing live identity or malformed option values do not become fabricated original names', () => {
  for (const patch of [{ product_name: null }, { product_name: 'x'.repeat(101) }, { sku: null }, { sku: 'x'.repeat(101) }, { options: null }, { options: [] }, { options: { size: 36 } }, { options: { ['x'.repeat(41)]: '' } }, { options: { size: 'x'.repeat(101) } }]) {
    assert.equal(checkoutSummaryLines([{ ...row, ...patch }], 24690), null);
  }
  assert.equal(checkoutSummaryLines([null], 24690), null);
});

test('existing arbitrary option counts and empty literal keys/values retain their semantics', () => {
  const options = Object.fromEntries(Array.from({ length: 80 }, (_, index) => [`option-${index}`, index % 2 ? '' : ` ${index} `]));
  options[''] = '';
  assert.deepEqual(checkoutSummaryLines([{ ...row, options }], 24690)![0]!.options, options);
});
