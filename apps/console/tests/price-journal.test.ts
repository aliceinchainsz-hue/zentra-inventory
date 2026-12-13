import test from 'node:test';
import assert from 'node:assert/strict';
import { claimPricePending, completePricePending, holdPricePending, PRICE_JOURNAL_KEY, readPricePending } from '../lib/price-journal.ts';
import { expectedPrice, priceActor, priceForeign, priceKey, priceParent, priceVariant } from './price-fixture.ts';

const signature = 'a'.repeat(64), storage = () => { const values = new Map<string, string>(); return { values, getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } }; };
const claim = (store: ReturnType<typeof storage>, createKey = () => priceKey) => claimPricePending(priceActor, priceVariant, priceParent, signature, store, createKey);
test('new price key is durable before dispatch and F5 reuses it without a new nonce', () => {
  const store = storage(); let created = 0; const create = () => { ++created; return priceKey; }; const first = claim(store, create);
  const reloaded = storage(); reloaded.values.set(PRICE_JOURNAL_KEY, store.getItem(PRICE_JOURNAL_KEY)!);
  assert.deepEqual(readPricePending(priceActor, priceVariant, reloaded), first); assert.deepEqual(claim(reloaded, create), first); assert.equal(created, 1);
});
test('entity IDs normalize while opaque key case remains byte exact', () => {
  const store = storage(), value = claimPricePending(priceActor.toUpperCase(), priceVariant.toUpperCase(), priceParent.toUpperCase(), signature, store, () => priceKey);
  assert.equal(value.key, priceKey); assert.equal(value.actorId, priceActor); assert.equal(value.variantId, priceVariant); assert.equal(value.productId, priceParent);
});
test('different intent or parent cannot replace retained key', () => {
  const store = storage(), original = claim(store); let created = 0;
  assert.throws(() => claimPricePending(priceActor, priceVariant, priceParent, 'b'.repeat(64), store, () => { ++created; return priceForeign; }));
  assert.throws(() => claimPricePending(priceActor, priceVariant, priceForeign, signature, store, () => { ++created; return priceForeign; }));
  assert.equal(created, 0); assert.deepEqual(readPricePending(priceActor, priceVariant, store), original);
});
test('unconfirmed review hold preserves key and permanent conflict cannot downgrade', () => {
  const store = storage(), original = claim(store); assert.equal(holdPricePending(original, 'review', store).key, original.key);
  assert.equal(holdPricePending(original, 'conflict', store).hold, 'conflict'); assert.equal(holdPricePending(original, 'review', store).hold, 'conflict');
  assert.throws(() => claim(store)); assert.equal(readPricePending(priceActor, priceVariant, store)?.key, original.key);
});
test('foreign completion refuses to delete another intent or opaque key', () => {
  const store = storage(), original = claim(store);
  for (const changed of [{ ...original, key: priceKey.toLowerCase() }, { ...original, signature: 'b'.repeat(64) }, { ...original, productId: priceForeign }]) assert.throws(() => completePricePending(changed, store));
  assert.deepEqual(readPricePending(priceActor, priceVariant, store), original); completePricePending(original, store); assert.equal(readPricePending(priceActor, priceVariant, store), null);
});
test('actor and target scopes coexist and completion leaves foreign operations untouched', () => {
  const store = storage(), first = claim(store), other = claimPricePending(priceForeign, priceVariant, priceParent, signature, store, () => priceForeign);
  completePricePending(first, store); assert.deepEqual(readPricePending(priceForeign, priceVariant, store), other);
});
test('legacy mutation and receipt journals remain byte exact and no form fields are stored', () => {
  const store = storage(), legacy = ' { "legacy-hash": { "key": "opaque" } } ', receipts = '{"keep":"receipt-draft-unchanged"}'; store.values.set('zentra.console.operations.v1', legacy); store.values.set('zentra.console.receipts.v1', receipts);
  const value = claim(store); holdPricePending(value, 'review', store); completePricePending(value, store);
  assert.equal(store.getItem('zentra.console.operations.v1'), legacy); assert.equal(store.getItem('zentra.console.receipts.v1'), receipts);
  claim(store); const raw = store.getItem(PRICE_JOURNAL_KEY)!; assert.equal(raw.includes('priceCents'), false); assert.equal(raw.includes('versionBefore'), false); assert.equal(raw.includes('password'), false);
});
test('storage write/read failures and nonpersistent writes block a new dispatch', () => {
  const failedWrite = { getItem: () => null, setItem: () => { throw new Error('blocked'); } }, lostWrite = { getItem: () => null, setItem: () => {} }, failedRead = { getItem: () => { throw new Error('blocked'); }, setItem: () => {} };
  for (const store of [failedWrite, lostWrite, failedRead]) assert.throws(() => claimPricePending(priceActor, priceVariant, priceParent, signature, store, () => priceKey));
});
test('malformed/duplicate/oversized journal cannot be replaced with a fresh nonce', () => {
  const entry = { ...expectedPrice(signature), hold: 'pending' };
  for (const raw of ['{', 'null', JSON.stringify({ version: 1, entries: [entry, entry] }), JSON.stringify({ version: 1, entries: [{ ...entry, intent: {} }] }), ' '.repeat(65537), JSON.stringify({ version: 1, entries: Array(51).fill(entry) })]) {
    const store = storage(); store.values.set(PRICE_JOURNAL_KEY, raw); let created = 0; assert.throws(() => claim(store, () => { ++created; return priceKey; })); assert.equal(created, 0); assert.equal(store.getItem(PRICE_JOURNAL_KEY), raw);
  }
});
test('failed cleanup preserves original key for another strict confirmation', () => {
  const store = storage(), first = claim(store), saved = store.getItem(PRICE_JOURNAL_KEY); store.setItem = () => { throw new Error('write blocked'); };
  assert.throws(() => completePricePending(first, store)); assert.equal(store.getItem(PRICE_JOURNAL_KEY), saved); assert.equal(readPricePending(priceActor, priceVariant, store)?.key, first.key);
});
