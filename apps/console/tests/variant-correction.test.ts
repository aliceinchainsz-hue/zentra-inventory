import test from 'node:test';
import assert from 'node:assert/strict';
import { buildVariantCorrectionIntent, canonicalVariantCorrectionId, parseVariantCorrectionIntent, variantCorrectionBody, variantCorrectionPath, variantCorrectionScope, variantCorrectionSignature, readVariantCorrectionAttempt, readVariantCorrectionResult, readVariantCorrectionReview, type VariantCorrectionExpected, type VariantCorrectionIntent } from '../lib/variant-correction-contract.ts';
import { claimVariantCorrectionPending, completeVariantCorrectionPending, holdVariantCorrectionPending, listVariantCorrectionPending, readVariantCorrectionPending, VARIANT_CORRECTION_JOURNAL_KEY } from '../lib/variant-correction-journal.ts';

const actor = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', variant = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', product = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', key = 'CCCCCCCC-CCCC-4CCC-8CCC-CCCCCCCCCCCC', foreign = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const intent: VariantCorrectionIntent = { sku: ' MiXeD-İpek%_ ', barcode: '000AbC-İ._', options: { size: ' M ', color: 'İpek', '': '' } };
const original: VariantCorrectionIntent = { sku: 'ORIGINAL', barcode: '000old', options: { size: 'S' } };
const expected = async (value = intent): Promise<VariantCorrectionExpected> => ({ actorId: actor, variantId: variant, productId: product, key, signature: await variantCorrectionSignature(actor, variant, value) });
const ack = (value = intent, before = original, changed = true) => ({ ok: true, actorId: actor, variantId: variant, productId: product, idempotencyKey: key, changed, intent: structuredClone(value), before: { ...structuredClone(before), version: 3, productVersion: 7 }, after: { ...structuredClone(value), version: changed ? 4 : 3, productVersion: changed ? 8 : 7 } });
const review = () => ({ id: product, version: 11, variants: [{ id: variant, ...structuredClone(original), version: 9, priceCents: 10000, vatRate: 10, origin: 'TR', balance: 0 }] });
class MemoryStorage {
  values = new Map<string, string>(); writes: string[] = []; failWrite = false; failRead = false; badReadback = false;
  getItem(name: string) { if (this.failRead) throw Error('read unavailable'); const raw = this.values.get(name) ?? null; return this.badReadback && raw !== null ? raw + ' ' : raw; }
  setItem(name: string, raw: string) { if (this.failWrite) throw Error('write unavailable'); this.writes.push(name); this.values.set(name, raw); }
}

test('exact SKU/barcode/options input, including empty option keys, retains all code points and spaces', () => {
  assert.deepEqual(parseVariantCorrectionIntent(intent), intent);
  assert.deepEqual(buildVariantCorrectionIntent({ sku: intent.sku, barcode: intent.barcode, options: Object.entries(intent.options).map(([key, value]) => ({ key, value })) }), intent);
  assert.deepEqual(parseVariantCorrectionIntent({ ...intent, options: { ' ': '', '': ' ' } }).options, { '': ' ', ' ': '' });
  assert.equal(parseVariantCorrectionIntent({ ...intent, options: Object.fromEntries(Array.from({ length: 80 }, (_, i) => [String(i), ''])) }).sku, intent.sku);
  assert.throws(() => buildVariantCorrectionIntent({ sku: 'valid', barcode: '0', options: [{ key: '', value: '' }, { key: '', value: 'duplicate' }] }));
});
test('strict field and length rules reject protected identity, numeric barcode and invalid revisions', () => {
  for (const value of [null, [], { ...intent, sku: '   ' }, { ...intent, sku: 'x'.repeat(101) }, { ...intent, barcode: 123 }, { ...intent, barcode: '' }, { ...intent, barcode: ' x ' }, { ...intent, barcode: 'x'.repeat(41) }, { ...intent, options: [] }, { ...intent, options: { ['x'.repeat(41)]: '' } }, { ...intent, options: { k: 'x'.repeat(101) } }, { ...intent, options: { k: null } }, { ...intent, priceCents: 1 }, { ...intent, productId: foreign }, { ...intent, version: 3 }]) assert.throws(() => parseVariantCorrectionIntent(value));
  for (const revision of [0, -1, 1.5, 2147483648, '3', NaN]) { assert.throws(() => variantCorrectionBody(intent, revision as number, 7)); assert.throws(() => variantCorrectionBody(intent, 3, revision as number)); }
  assert.deepEqual(variantCorrectionBody(intent, 3, 7), { ...intent, version: 3, productVersion: 7 });
});
test('signature binds canonical actor/target and exact intent, excluding both review revisions', async () => {
  const signature = await variantCorrectionSignature(actor, variant, intent);
  assert.equal(signature, await variantCorrectionSignature(actor.toUpperCase(), variant.toUpperCase(), { options: { '': '', color: 'İpek', size: ' M ' }, barcode: intent.barcode, sku: intent.sku }));
  assert.notEqual(signature, await variantCorrectionSignature(actor, variant, { ...intent, sku: intent.sku.trim() }));
  assert.notEqual(signature, await variantCorrectionSignature(actor, variant, { ...intent, barcode: intent.barcode.toUpperCase() }));
  assert.notEqual(signature, await variantCorrectionSignature(foreign, variant, intent));
  assert.notEqual(signature, await variantCorrectionSignature(actor, foreign, intent));
  assert.equal(variantCorrectionBody(intent, 100, 300).sku, intent.sku);
  assert.equal(variantCorrectionPath(variant.toUpperCase(), true), `/variants/${variant}/catalog-correction/attempt`);
  assert.equal(canonicalVariantCorrectionId(actor.toUpperCase()), actor); assert.equal(variantCorrectionScope(`${actor}:operator`), true); assert.equal(variantCorrectionScope(`${actor}:admin:extra`), false);
});
test('total option ordering treats NFC/NFD keys as distinct and safely round trips reordered operation JSON', async () => {
  const left = { ...intent, options: { 'é': 'NFC', 'e\u0301': 'NFD', '01': 'zero', '1': 'one', 'İ': 'upper', 'i': 'lower' } };
  const right = { ...intent, options: Object.fromEntries(Object.entries(left.options).reverse()) };
  assert.equal(await variantCorrectionSignature(actor, variant, left), await variantCorrectionSignature(actor, variant, right));
  const result = ack(right); assert.deepEqual((await readVariantCorrectionResult(JSON.parse(JSON.stringify(result)), await expected(left))).after.options, left.options);
  assert.notEqual(await variantCorrectionSignature(actor, variant, left), await variantCorrectionSignature(actor, variant, { ...left, options: { 'é': 'NFC', '01': 'zero', '1': 'one', 'İ': 'upper', 'i': 'lower' } }));
});
test('verified original ACK survives later catalog revisions and captures mutation before async digest', async () => {
  const wanted = await expected(), value = ack(); assert.deepEqual(await readVariantCorrectionResult(value, wanted), value);
  assert.equal(readVariantCorrectionReview(review(), wanted).version, 9); assert.equal((await readVariantCorrectionResult(value, wanted)).after.version, 4);
  const mutable = ack(), bound = { ...wanted }, captured = structuredClone(mutable), pending = readVariantCorrectionResult(mutable, bound);
  mutable.actorId = foreign; mutable.after.productVersion = 99; mutable.intent.options.color = 'MUTATED'; mutable.after.options.size = 'MUTATED'; bound.signature = 'b'.repeat(64);
  assert.deepEqual(await pending, captured);
});
test('changed bumps both revisions exactly once; no-op retains both at the maximum legal revision', async () => {
  const wanted = await expected(); assert.equal((await readVariantCorrectionResult(ack(), wanted)).changed, true);
  const noop = ack(intent, intent, false); noop.before.version = noop.after.version = 2147483647; noop.before.productVersion = noop.after.productVersion = 2147483647;
  assert.equal((await readVariantCorrectionResult(noop, wanted)).changed, false);
  for (const patch of [{ changed: false }, { before: { ...ack().before, version: 0 } }, { after: { ...ack().after, version: 5 } }, { after: { ...ack().after, productVersion: 7 } }, { after: { ...ack().after, sku: 'not-intent' } }, { before: { ...ack().before, stock: 0 } }, { after: { ...ack().after, productVersion: 2147483648 } }, { after: { ...ack().after, version: '4' } }]) await assert.rejects(readVariantCorrectionResult({ ...ack(), ...patch }, wanted));
  await assert.rejects(readVariantCorrectionResult({ ...noop, after: { ...noop.after, version: noop.after.version - 1 } }, wanted));
});
test('ACK rejects foreign actor/parent/variant, exact opaque key mismatch, extra fields and altered intent', async () => {
  const wanted = await expected();
  for (const value of [null, {}, { ...ack(), actorId: foreign }, { ...ack(), actorId: actor.toUpperCase() }, { ...ack(), variantId: foreign }, { ...ack(), productId: foreign }, { ...ack(), idempotencyKey: key.toLowerCase() }, { ...ack(), extra: true }, { ...ack(), ok: false }, { ...ack(), intent: { ...intent, sku: intent.sku.trim() } }, { ...ack(), intent: { ...intent, options: { ...intent.options, color: 'Different' } } }]) await assert.rejects(readVariantCorrectionResult(value, wanted));
  const missing = { ...ack() } as Record<string, unknown>; delete missing.changed; await assert.rejects(readVariantCorrectionResult(missing, wanted));
  const many = { ...intent, options: Object.fromEntries(Array.from({ length: 8000 }, (_, i) => [`k${i}`, '界'.repeat(100)])) };
  await assert.rejects(readVariantCorrectionResult(ack(many), await expected(many)));
});
test('attempt envelope binds actor/variant/exact key, nested parent and intent; unconfirmed remains distinct', async () => {
  const wanted = await expected(), base = { actorId: actor, variantId: variant, idempotencyKey: key };
  assert.deepEqual(await readVariantCorrectionAttempt({ state: 'unconfirmed', ...base }, wanted), { state: 'unconfirmed', ...base });
  assert.deepEqual(await readVariantCorrectionAttempt({ state: 'committed', ...base, result: ack() }, wanted), { state: 'committed', ...base, result: ack() });
  for (const value of [{ state: 'committed', ...base, result: { ...ack(), productId: foreign } }, { state: 'unconfirmed', ...base, result: ack() }, { state: 'unconfirmed', ...base, actorId: foreign }, { state: 'unconfirmed', ...base, variantId: foreign }, { state: 'unconfirmed', ...base, idempotencyKey: key.toLowerCase() }, { state: 'paid', ...base }]) await assert.rejects(readVariantCorrectionAttempt(value, wanted));
});
test('current review refuses duplicate, foreign, missing and malformed variants without authorizing a commit', async () => {
  const wanted = await expected(); assert.deepEqual(readVariantCorrectionReview(review(), wanted), { ...original, version: 9, productVersion: 11 });
  assert.equal('ok' in readVariantCorrectionReview(review(), wanted), false);
  for (const value of [{ ...review(), id: foreign }, { ...review(), version: 0 }, { ...review(), variants: [] }, { ...review(), variants: [...review().variants, ...review().variants] }, { ...review(), variants: [{ ...review().variants[0], id: foreign }] }, { ...review(), variants: [{ ...review().variants[0], options: null }] }]) assert.throws(() => readVariantCorrectionReview(value, wanted));
});
test('durable claim retains exact key across review and preserves all existing journal bytes and privacy', async () => {
  const storage = new MemoryStorage(), wanted = await expected(), old = ['zentra.console.operations.v1', 'zentra.console.prices.v1', 'zentra.console.receipts.v1', 'zentra.console.product-edits.v1'];
  for (const name of old) storage.values.set(name, 'ORIGINAL-BYTES');
  const saved = claimVariantCorrectionPending(actor.toUpperCase(), variant.toUpperCase(), product.toUpperCase(), wanted.signature, storage, () => key);
  assert.equal(saved.key, key); assert.equal(listVariantCorrectionPending(actor, storage).length, 1);
  assert.equal(holdVariantCorrectionPending(saved, 'review', storage).key, key);
  let minted = 0; assert.equal(claimVariantCorrectionPending(actor, variant, product, wanted.signature, storage, () => { ++minted; return foreign; }).key, key);
  for (const [parent, signature] of [[product, 'b'.repeat(64)], [foreign, wanted.signature]]) assert.throws(() => claimVariantCorrectionPending(actor, variant, parent, signature, storage, () => { ++minted; return foreign; }));
  holdVariantCorrectionPending(saved, 'conflict', storage); assert.equal(holdVariantCorrectionPending(saved, 'pending', storage).hold, 'conflict');
  assert.throws(() => claimVariantCorrectionPending(actor, variant, product, wanted.signature, storage, () => { ++minted; return foreign; })); assert.equal(minted, 0);
  const raw = storage.values.get(VARIANT_CORRECTION_JOURNAL_KEY)!; for (const text of ['MiXeD', 'barcode', 'options', 'intent', 'csrf']) assert.equal(raw.includes(text), false);
  for (const name of old) assert.equal(storage.values.get(name), 'ORIGINAL-BYTES'); assert(storage.writes.every(name => name === VARIANT_CORRECTION_JOURNAL_KEY));
});
test('storage claim and readback failures prevent dispatch authorization including reuse without minting another key', async () => {
  const storage = new MemoryStorage(), wanted = await expected(); storage.failRead = true; let minted = 0;
  assert.throws(() => claimVariantCorrectionPending(actor, variant, product, wanted.signature, storage, () => { ++minted; return key; })); assert.equal(minted, 0);
  storage.failRead = false; storage.failWrite = true; assert.throws(() => claimVariantCorrectionPending(actor, variant, product, wanted.signature, storage, () => key)); assert.equal(storage.values.size, 0);
  storage.failWrite = false; claimVariantCorrectionPending(actor, variant, product, wanted.signature, storage, () => key); const before = storage.values.get(VARIANT_CORRECTION_JOURNAL_KEY);
  storage.failWrite = true; assert.throws(() => claimVariantCorrectionPending(actor, variant, product, wanted.signature, storage, () => foreign)); assert.equal(storage.values.get(VARIANT_CORRECTION_JOURNAL_KEY), before);
  storage.failWrite = false; storage.badReadback = true; assert.throws(() => claimVariantCorrectionPending(actor, variant, product, wanted.signature, storage, () => foreign)); storage.badReadback = false;
  assert.equal(readVariantCorrectionPending(actor, variant, storage)?.key, key);
});
test('corrupt/full/duplicate/oversize storage preserves evidence and blocks allocation of fresh operation keys', () => {
  const valid = { actorId: actor, variantId: variant, productId: product, key, signature: 'a'.repeat(64), hold: 'pending' };
  const full = Array.from({ length: 50 }, (_, i) => ({ ...valid, variantId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}` }));
  for (const raw of ['broken', '[]', JSON.stringify({ version: 2, entries: [] }), JSON.stringify({ version: 1, entries: [{ ...valid, intent }] }), JSON.stringify({ version: 1, entries: [valid, valid] }), JSON.stringify({ version: 1, entries: full }), '界'.repeat(22000)]) {
    const storage = new MemoryStorage(); storage.values.set(VARIANT_CORRECTION_JOURNAL_KEY, raw); let minted = 0;
    assert.throws(() => claimVariantCorrectionPending(actor, variant, product, valid.signature, storage, () => { ++minted; return foreign; })); assert.equal(minted, 0); assert.equal(storage.values.get(VARIANT_CORRECTION_JOURNAL_KEY), raw);
  }
});
test('completion binds all immutable scope fields and removes only the verified owner record', async () => {
  const storage = new MemoryStorage(), wanted = await expected(); claimVariantCorrectionPending(actor, variant, product, wanted.signature, storage, () => key); claimVariantCorrectionPending(foreign, variant, product, wanted.signature, storage, () => foreign);
  const before = storage.values.get(VARIANT_CORRECTION_JOURNAL_KEY);
  for (const patch of [{ productId: foreign }, { key: key.toLowerCase() }, { signature: 'b'.repeat(64) }]) assert.throws(() => completeVariantCorrectionPending({ ...wanted, ...patch }, storage)); assert.equal(storage.values.get(VARIANT_CORRECTION_JOURNAL_KEY), before);
  storage.failWrite = true; assert.throws(() => completeVariantCorrectionPending(wanted, storage)); assert.equal(storage.values.get(VARIANT_CORRECTION_JOURNAL_KEY), before);
  storage.failWrite = false; completeVariantCorrectionPending(wanted, storage); assert.equal(readVariantCorrectionPending(actor, variant, storage), null); assert.equal(listVariantCorrectionPending(foreign, storage).length, 1);
});
