import test from 'node:test';
import assert from 'node:assert/strict';
import { priceBody, pricePath, priceScope, priceSignature, readPriceAttempt, readPriceResult, readPriceReview, PRICE_MAX_VERSION } from '../lib/price-contract.ts';
import { expectedPrice, priceActor, priceForeign, priceIntent, priceKey, priceParent, priceProductFixture, priceResultFixture, priceVariant } from './price-fixture.ts';

const expected = async () => expectedPrice(await priceSignature(priceActor, priceVariant, priceIntent));
test('stable price intent canonicalizes entity IDs and excludes review versions', async () => {
  const original = await priceSignature(priceActor, priceVariant, priceBody(14990, 15990, 2));
  assert.equal(original, await priceSignature(priceActor.toUpperCase(), priceVariant.toUpperCase(), priceBody(14990, 15990, 900)));
  assert.notEqual(original, await priceSignature(priceActor, priceVariant, { priceCents: 14990, listPriceCents: 16000 }));
  assert.notEqual(original, await priceSignature(priceForeign, priceVariant, priceIntent));
  assert.notEqual(original, await priceSignature(priceActor, priceForeign, priceIntent));
});
test('price body bounds reject coercion, fractions, overflow and list below sale', () => {
  for (const value of [null, '100', 0, -1, 1.5, Infinity, 100000001]) assert.throws(() => priceBody(value as number, 100000000, 2));
  for (const version of [0, 1.5, '2', PRICE_MAX_VERSION + 1]) assert.throws(() => priceBody(1, 1, version as number));
  assert.throws(() => priceBody(100, 99, 2)); assert.deepEqual(priceBody(1, 100000000, PRICE_MAX_VERSION), { priceCents: 1, listPriceCents: 100000000, version: PRICE_MAX_VERSION });
});
test('paths and role scopes reject foreign schemes and unsafe target text', () => {
  assert.equal(pricePath(priceVariant.toUpperCase(), true), `/variants/${priceVariant}/price/attempt`);
  for (const id of ['javascript:alert(1)', '//example.invalid/x', `${priceVariant}/other`, '']) assert.throws(() => pricePath(id));
  assert.equal(priceScope(`${priceActor}:admin`), true); assert.equal(priceScope(`${priceActor}:operator`), true);
  for (const scope of [`${priceActor}:viewer`, `${priceActor.toUpperCase()}:admin`, `${priceActor}:admin:extra`, null]) assert.equal(priceScope(scope), false);
});
test('original changed acknowledgement remains valid after later catalog reviews', async () => {
  const result = priceResultFixture(), latest = priceProductFixture(); latest.version = 90; latest.variants[0].version = 70;
  assert.equal(readPriceReview(latest, { productId: priceParent, variantId: priceVariant }).version, 70);
  assert.deepEqual(await readPriceResult(result, await expected()), result);
});
test('no-op acknowledgement at maximum revisions has no job and no increments', async () => {
  const result = priceResultFixture(); result.changed = false; result.before = { ...result.intent, version: PRICE_MAX_VERSION, productVersion: PRICE_MAX_VERSION }; result.after = { ...result.before }; result.priceJobId = null;
  assert.deepEqual(await readPriceResult(result, await expected()), result);
});
test('acknowledgements are strictly tied to actor, target, parent, exact opaque key and intent', async () => {
  const scope = await expected();
  for (const field of ['actorId', 'variantId', 'productId', 'idempotencyKey'] as const) { const value = priceResultFixture(); value[field] = priceForeign; await assert.rejects(readPriceResult(value, scope)); }
  const normalized = priceResultFixture(); normalized.idempotencyKey = priceKey.toLowerCase(); await assert.rejects(readPriceResult(normalized, scope));
  const foreignIntent = priceResultFixture(); ++foreignIntent.intent.listPriceCents; ++foreignIntent.after.listPriceCents; await assert.rejects(readPriceResult(foreignIntent, scope));
});
test('missing/null/extra and malformed numeric successful responses fail closed', async () => {
  const scope = await expected();
  for (const value of [null, [], {}, { ...priceResultFixture(), privateAudit: 'secret' }, { ...priceResultFixture(), before: null }]) await assert.rejects(readPriceResult(value, scope));
  for (const number of [-1, 1.1, '2', null, PRICE_MAX_VERSION + 1]) { const value = priceResultFixture(); value.before.version = number as number; await assert.rejects(readPriceResult(value, scope)); }
});
test('changed/no-op flags, both original version transitions and job identity reconcile', async () => {
  const scope = await expected();
  for (const mutate of [(value: ReturnType<typeof priceResultFixture>) => { value.changed = false; }, (value: ReturnType<typeof priceResultFixture>) => { value.after.version++; }, (value: ReturnType<typeof priceResultFixture>) => { value.after.productVersion = value.before.productVersion; }, (value: ReturnType<typeof priceResultFixture>) => { value.priceJobId = null; }, (value: ReturnType<typeof priceResultFixture>) => { value.after.listPriceCents = 1; }]) { const value = priceResultFixture(); mutate(value); await assert.rejects(readPriceResult(value, scope)); }
});
test('attempt envelopes retain unconfirmed state and strictly validate committed original result', async () => {
  const scope = await expected(), unconfirmed = { state: 'unconfirmed', actorId: priceActor, variantId: priceVariant, idempotencyKey: priceKey };
  assert.equal((await readPriceAttempt(unconfirmed, scope)).state, 'unconfirmed');
  for (const value of [{ ...unconfirmed, result: priceResultFixture() }, { ...unconfirmed, actorId: priceForeign }, { ...unconfirmed, idempotencyKey: priceKey.toLowerCase() }, { ...unconfirmed, state: 'absent' }]) await assert.rejects(readPriceAttempt(value, scope));
  assert.equal((await readPriceAttempt({ ...unconfirmed, state: 'committed', result: priceResultFixture() }, scope)).state, 'committed');
  await assert.rejects(readPriceAttempt({ ...unconfirmed, state: 'committed', result: {} }, scope));
});
test('explicit review requires exact parent and exactly one target with valid current prices', () => {
  const target = { productId: priceParent, variantId: priceVariant }; assert.equal(readPriceReview(priceProductFixture(), target).productVersion, 4);
  const foreign = priceProductFixture(); foreign.id = priceForeign; assert.throws(() => readPriceReview(foreign, target));
  const duplicate = priceProductFixture(); duplicate.variants.push({ ...duplicate.variants[0] }); assert.throws(() => readPriceReview(duplicate, target));
  const missing = priceProductFixture(); missing.variants = []; assert.throws(() => readPriceReview(missing, target));
  const malformed = priceProductFixture(); malformed.variants[0].priceCents = 0; assert.throws(() => readPriceReview(malformed, target));
  const missingVersion = { ...priceProductFixture(), version: null }; assert.throws(() => readPriceReview(missingVersion, target));
  const nullList = priceProductFixture(); nullList.variants[0].listPriceCents = null as unknown as number; assert.throws(() => readPriceReview(nullList, target));
});
test('review does not impose a new variant-count policy on an existing valid product', () => {
  const product = priceProductFixture(), exact = { ...product.variants[0] };
  product.variants = Array.from({ length: 250 }, (_, index) => ({ ...exact, id: '00000000-0000-4000-8000-' + index.toString(16).padStart(12, '0') })); product.variants.push(exact);
  assert.equal(readPriceReview(product, { productId: priceParent, variantId: priceVariant }).version, exact.version);
});
test('initial review uses the original product DTO, never a normalized detached selection', () => {
  const original = priceProductFixture(), detachedSelection = { ...original.variants[0], listPriceCents: original.variants[0].priceCents };
  original.variants[0].listPriceCents = null as unknown as number;
  assert.throws(() => readPriceReview(original, { productId: original.id, variantId: detachedSelection.id }));
  const valid = priceProductFixture(); valid.variants[0].version = 9; valid.version = 12;
  assert.equal(readPriceReview(valid, { productId: valid.id, variantId: detachedSelection.id }).version, 9);
});
