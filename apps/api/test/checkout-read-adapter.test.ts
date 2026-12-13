import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { readCheckoutSnapshot, type CheckoutReadStore } from '../src/checkout-read-adapter.js';
import { capability, otherSaleId, saleId, syntheticLine, syntheticSale, syntheticSecrets, SyntheticCheckoutStore } from './fixtures/checkout-read-store.js';

const read = (store: CheckoutReadStore, id: unknown = saleId, ...tokens: unknown[]) => readCheckoutSnapshot(store, syntheticSecrets, id, tokens.length ? tokens[0] : capability);
async function denied(store: SyntheticCheckoutStore, id: unknown = saleId, ...tokens: unknown[]) {
  await assert.rejects(read(store, id, ...tokens), error => {
    assert.ok(error instanceof NotFoundException);
    assert.equal(error.getStatus(), 404);
    assert.equal(error.message, 'Ödeme kaydı bulunamadı.');
    assert.ok(!JSON.stringify(error.getResponse()).includes(capability));
    return true;
  });
}
async function conflicted(store: SyntheticCheckoutStore) {
  await assert.rejects(read(store), error => {
    assert.ok(error instanceof ConflictException);
    assert.equal(error.getStatus(), 409);
    return true;
  });
  assert.deepEqual(store.settlements, ['rollback']);
}
function variant(index: number) { return `${index.toString(16).padStart(8, '0')}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`; }

test('read uses canonical sale scope inside a read-only transaction and exposes the original DTO only', async () => {
  const store = new SyntheticCheckoutStore([syntheticSale({ account_id: 'private-synthetic', customer_note: 'hidden' })], [syntheticLine({ current_price_cents: 9000, cost_cents: 25, archived: true })]);
  const snapshot = await read(store, saleId.toUpperCase());
  assert.deepEqual(snapshot, { id: saleId, status: 'paid', totalCents: 5000, expiresAt: '2026-10-02T09:00:00.000Z', paymentMode: 'test',
    lines: [{ variantId: otherSaleId, quantity: 2, unitPriceCents: 2500, subtotalCents: 5000, productName: 'Sentetik ürün', sku: 'SYNTHETIC', options: { beden: 'M' } }] });
  assert.equal(store.transactions, 1);
  assert.equal(store.calls.length, 3);
  assert.deepEqual(store.calls.slice(1).map(call => call.values), [[saleId], [saleId]]);
  assert.deepEqual(store.settlements, ['commit']);
  snapshot.lines[0].options.beden = 'L';
  assert.deepEqual(store.lines[0].options, { beden: 'M' });
});
test('pending, expired, paid and needs_review snapshots retain their stored state without writes', async () => {
  for (const status of ['pending', 'expired', 'paid', 'needs_review', 'failed']) {
    const store = new SyntheticCheckoutStore([syntheticSale({ status })]);
    assert.equal((await read(store)).status, status);
    assert.equal(store.sales[0].status, status);
    assert.equal(store.calls.length, 3);
    assert.deepEqual(store.settlements, ['commit']);
  }
});
test('malformed capability is rejected before transaction acquisition', async () => {
  for (const token of [null, undefined, [], 42, '', 'a'.repeat(63), 'g'.repeat(64), `${capability},${capability}`]) {
    const store = new SyntheticCheckoutStore();
    await denied(store, saleId, token);
    assert.equal(store.transactions, 0);
    assert.equal(store.calls.length, 0);
  }
});
test('capability case remains opaque and a capability for another sale cannot authorize this sale', async () => {
  const store = new SyntheticCheckoutStore([syntheticSale(), syntheticSale({ id: otherSaleId, token_hash: syntheticSecrets.hash('b'.repeat(64)) })]);
  await denied(store, saleId, capability.toLowerCase());
  await denied(store, otherSaleId, capability);
  await denied(store, saleId, 'b'.repeat(64));
  assert.equal(store.calls.length, 6, 'denied capabilities must not read sale lines');
  assert.deepEqual(store.settlements, ['rollback', 'rollback', 'rollback']);
});
test('the backing relation enforces sale id and website channel before line reads', async () => {
  for (const sales of [[], [syntheticSale({ id: otherSaleId })], [syntheticSale({ channel: 'store' })]]) {
    const store = new SyntheticCheckoutStore(sales, [syntheticLine(), syntheticLine({ sale_id: otherSaleId })]);
    await denied(store);
    assert.equal(store.calls.length, 2);
    assert.deepEqual(store.settlements, ['rollback']);
  }
});
test('malformed or mismatched stored hashes use the same denial and never read lines', async () => {
  for (const token_hash of [null, 42, [], '', syntheticSecrets.hash('b'.repeat(64)), syntheticSecrets.hash(capability).toUpperCase()]) {
    const store = new SyntheticCheckoutStore([syntheticSale({ token_hash })]);
    await denied(store);
    assert.equal(store.calls.length, 2);
  }
});
test('an authorized sale cannot borrow lines from another sale', async () => {
  const store = new SyntheticCheckoutStore([syntheticSale()], [syntheticLine({ sale_id: otherSaleId })]);
  await conflicted(store);
  assert.equal(store.calls.length, 3);
});
test('stable variant order and original line money are independent of fixture insertion order', async () => {
  const lines = [syntheticLine({ variant_id: variant(2), quantity: 1, unit_price_cents: 3000 }), syntheticLine({ variant_id: variant(1), quantity: 2, unit_price_cents: 1000 })];
  const result = await read(new SyntheticCheckoutStore([syntheticSale()], lines));
  assert.deepEqual(result.lines.map(line => [line.variantId, line.subtotalCents]), [[variant(1), 2000], [variant(2), 3000]]);
});
test('complete thirty-line cohort is admitted and thirty-one or larger cohorts fail closed', async () => {
  for (const count of [30, 31, 40]) {
    const lines = Array.from({ length: count }, (_, index) => syntheticLine({ variant_id: variant(index + 1), quantity: 1, unit_price_cents: 100 }));
    const store = new SyntheticCheckoutStore([syntheticSale({ total_cents: count * 100 })], lines);
    if (count === 30) assert.equal((await read(store)).lines.length, 30);
    else await conflicted(store);
  }
});
test('duplicate variant cohorts and malformed quantities, prices or totals cannot produce partial summaries', async () => {
  const stores = [
    new SyntheticCheckoutStore([syntheticSale({ total_cents: 10000 })], [syntheticLine(), syntheticLine({ variant_id: otherSaleId.toUpperCase() })]),
    ...[0, 100, 1.5, '2'].map(quantity => new SyntheticCheckoutStore([syntheticSale()], [syntheticLine({ quantity })])),
    ...[-1, 2500.5, '2500', 2_000_000_001].map(unit_price_cents => new SyntheticCheckoutStore([syntheticSale()], [syntheticLine({ unit_price_cents })])),
    ...[0, 4999, '5000', Number.NaN, 2_000_000_001].map(total_cents => new SyntheticCheckoutStore([syntheticSale({ total_cents })])),
  ];
  for (const store of stores) await conflicted(store);
});
test('missing catalog identity or malformed options fail closed while current names do not change stored money', async () => {
  for (const overrides of [{ product_name: null }, { sku: null }, { options: null }, { options: { size: 2 } }]) {
    await conflicted(new SyntheticCheckoutStore([syntheticSale()], [syntheticLine(overrides)]));
  }
  const result = await read(new SyntheticCheckoutStore([syntheticSale()], [syntheticLine({ product_name: 'Yeni sentetik ad', sku: 'NEW-SYNTHETIC', current_price_cents: 99999 })]));
  assert.equal(result.lines[0].productName, 'Yeni sentetik ad');
  assert.equal(result.lines[0].unitPriceCents, 2500);
  assert.equal(result.totalCents, 5000);
});
test('store errors propagate without fallback snapshots or swallowed transaction failures', async () => {
  const failure = new Error('Synthetic query failure');
  const store: CheckoutReadStore = { tx: async read => read({ query: async () => { throw failure; } }) };
  await assert.rejects(read(store), error => error === failure);
});
