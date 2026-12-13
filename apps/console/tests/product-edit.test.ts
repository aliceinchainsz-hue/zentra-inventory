import test from 'node:test';
import assert from 'node:assert/strict';
import { buildProductEditIntent, canonicalProductEditId, parseProductEditIntent, productEditBody, productEditPath, productEditScope, productEditSignature, readProductEditAttempt, readProductEditResult, readProductEditReview, type ProductEditExpected, type ProductEditIntent } from '../lib/product-edit-contract.ts';
import { claimProductEditPending, completeProductEditPending, holdProductEditPending, listProductEditPending, PRODUCT_EDIT_JOURNAL_KEY, readProductEditPending } from '../lib/product-edit-journal.ts';

const actor = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', target = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', key = 'CCCCCCCC-CCCC-4CCC-8CCC-CCCCCCCCCCCC';
const foreign = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const intent: ProductEditIntent = { name: 'İpek %_', description: '  原文  ', brand: ' ZN ', category: ' Elbise ', images: ['/images/kadife-1.jpg', 'https://example.invalid/opaque?x=%25&y=İ'] };
const expected = async (value = intent): Promise<ProductEditExpected> => ({ actorId: actor, productId: target, key, signature: await productEditSignature(actor, target, value) });
const result = (value = intent) => ({ ok: true, actorId: actor, productId: target, idempotencyKey: key, intent: value, beforeVersion: 3, afterVersion: 4, contentJobId: null });
const review = () => ({ id: target, name: 'İpek %_', description: '', brand: 'ZN', category: 'Elbise', images: ['/images/kadife-1.jpg'], modelCode: 'IMMUTABLE', version: 9, variants: [] });
class MemoryStorage {
  values = new Map<string, string>(); writes: string[] = []; failWrite = false; badRead = false;
  getItem(name: string) { const value = this.values.get(name) ?? null; return this.badRead && name === PRODUCT_EDIT_JOURNAL_KEY && value !== null ? value + ' ' : value; }
  setItem(name: string, value: string) { if (this.failWrite) throw Error('synthetic storage unavailable'); this.writes.push(name); this.values.set(name, value); }
}

test('parsed supplied intent normalizes name only and keeps omission, empty description and image order', async () => {
  assert.deepEqual(parseProductEditIntent({ name: '  İpek  ', description: '', brand: ' ZN ', category: ' Elbise ', images: [] }), { brand: ' ZN ', category: ' Elbise ', description: '', images: [], name: 'İpek' });
  assert.deepEqual(parseProductEditIntent({ description: undefined }), {});
  assert.notEqual(await productEditSignature(actor, target, {}), await productEditSignature(actor, target, { description: '' }));
  assert.notEqual(await productEditSignature(actor, target, intent), await productEditSignature(actor, target, { ...intent, images: [...intent.images!].reverse() }));
  assert.notEqual(await productEditSignature(actor, target, intent), await productEditSignature(actor, target, { ...intent, brand: 'ZN' }));
});
test('signature canonicalizes actor/target and field order but excludes only review version', async () => {
  assert.equal(await productEditSignature(actor.toUpperCase(), target.toUpperCase(), { name: ' İpek %_ ', ...intent }), await productEditSignature(actor, target, { images: intent.images, category: intent.category, brand: intent.brand, description: intent.description, name: intent.name }));
  assert.equal(productEditBody(intent, 3).version, 3); assert.equal(productEditBody(intent, 9).version, 9);
  assert.throws(() => parseProductEditIntent({ ...intent, version: 3 }));
  assert.equal(productEditPath(target.toUpperCase(), true), `/products/${target}/edit/attempt`);
  assert.equal(canonicalProductEditId(actor.toUpperCase()), actor); assert.equal(productEditScope(`${actor}:operator`), true); assert.equal(productEditScope(`${actor}:admin:extra`), false);
});
test('UI draft retains existing trim/ordered line splitting without broadening the wire parser', () => {
  assert.deepEqual(buildProductEditIntent({ name: ' İpek ', description: ' note ', brand: ' ZN ', category: ' Elbise ', images: ' /images/kadife-1.jpg\n\nhttps://example.invalid/a ' }), { brand: 'ZN', category: 'Elbise', description: 'note', images: ['/images/kadife-1.jpg', 'https://example.invalid/a'], name: 'İpek' });
  assert.equal(buildProductEditIntent({ name: 'İpek', description: 'x'.repeat(5001), brand: 'ZN', category: 'Elbise', images: '' }).description!.length, 5001);
  assert.throws(() => buildProductEditIntent({ name: 'İpek', description: 'x'.repeat(30001), brand: 'ZN', category: 'Elbise', images: '' }));
  assert.equal(parseProductEditIntent({ description: 'x'.repeat(30000) }).description!.length, 30000);
});
test('invalid supplied fields, credentials, unsafe schemes, sparse arrays and limits refuse authorization', () => {
  for (const value of [null, [], { sku: 'NEW' }, { name: 'a' }, { name: 'x'.repeat(101) }, { brand: '' }, { category: 'x'.repeat(201) }, { description: null }, { description: 'x'.repeat(30001) }, { images: ['/images/../private'] }, { images: ['javascript:alert(1)'] }, { images: ['https://user:pass@example.invalid/a'] }, { images: ['https://example.invalid\\a'] }, { images: ['https://example.invalid/a\u202e'] }, { images: Array(1) }, { images: Array(9).fill('/images/a.jpg') }]) assert.throws(() => parseProductEditIntent(value));
  for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER, NaN]) assert.throws(() => productEditBody({}, value));
});
test('original immutable ACK survives current revisions; empty and identical edits still increment once', async () => {
  const wanted = await expected(); assert.deepEqual(await readProductEditResult(result(), wanted), result());
  assert.equal(readProductEditReview(review(), target).version, 9); assert.equal((await readProductEditResult(result(), wanted)).afterVersion, 4);
  const empty = await expected({}); assert.equal((await readProductEditResult(result({}), empty)).afterVersion, 4);
  const withJob = { ...result(), contentJobId: foreign }; assert.deepEqual(await readProductEditResult(withJob, wanted), withJob);
  const mutable = result(structuredClone(intent)), captured = structuredClone(mutable), bound = { ...wanted };
  const pending = readProductEditResult(mutable, bound); mutable.actorId = foreign; mutable.afterVersion = 99; mutable.intent.images!.reverse(); bound.signature = 'b'.repeat(64);
  assert.deepEqual(await pending, captured);
});
test('ACK scope/key/intent projection is strict and never repairs malformed stored metadata', async () => {
  const wanted = await expected();
  for (const value of [null, [], {}, { ...result(), ok: false }, { ...result(), actorId: foreign }, { ...result(), productId: foreign }, { ...result(), actorId: actor.toUpperCase() }, { ...result(), idempotencyKey: key.toLowerCase() }, { ...result(), extra: true }, { ...result(), intent: { ...intent, name: ' İpek %_ ' } }, { ...result(), intent: { ...intent, brand: 'ZN' } }, { ...result(), intent: { ...intent, modelCode: 'WRONG' } }, { ...result(), intent: { ...intent, images: [...intent.images!].reverse() } }]) await assert.rejects(readProductEditResult(value, wanted));
  const missing = { ...result() } as Record<string, unknown>; delete missing.contentJobId; await assert.rejects(readProductEditResult(missing, wanted));
});
test('ACK revisions/job shape reject invalid ranges and exhaustion without inventing no-op semantics', async () => {
  const wanted = await expected();
  for (const patch of [{ beforeVersion: 0 }, { beforeVersion: 3.5 }, { afterVersion: 3 }, { afterVersion: 5 }, { beforeVersion: 2147483647, afterVersion: 2147483648 }, { afterVersion: '4' }, { contentJobId: '' }, { contentJobId: foreign.toUpperCase() }]) await assert.rejects(readProductEditResult({ ...result(), ...patch }, wanted));
  await assert.rejects(readProductEditResult({ ...result(), intent: { description: 'x'.repeat(30001) } }, wanted));
});
test('attempt envelope binds actor/product/exact key and validates nested result; unconfirmed is distinct', async () => {
  const wanted = await expected(), base = { actorId: actor, productId: target, idempotencyKey: key };
  assert.deepEqual(await readProductEditAttempt({ state: 'unconfirmed', ...base }, wanted), { state: 'unconfirmed', ...base });
  assert.deepEqual(await readProductEditAttempt({ state: 'committed', ...base, result: result() }, wanted), { state: 'committed', ...base, result: result() });
  for (const value of [{ state: 'unconfirmed' }, { state: 'unconfirmed', ...base, productId: foreign }, { state: 'unconfirmed', ...base, result: result() }, { state: 'committed', ...base, result: { ...result(), intent: {} } }, { state: 'paid', ...base }, { state: 'unconfirmed', ...base, idempotencyKey: key.toLowerCase() }]) await assert.rejects(readProductEditAttempt(value, wanted));
});
test('current review rejects foreign/missing/malformed original DTO and never returns a commit result', () => {
  const good = readProductEditReview(review(), target); assert.equal(good.productId, target); assert.equal(good.modelCode, 'IMMUTABLE'); assert.equal('ok' in good, false);
  for (const patch of [{ id: foreign }, { name: null }, { images: null }, { description: undefined }, { modelCode: null }, { version: 0 }, { version: '9' }]) assert.throws(() => readProductEditReview({ ...review(), ...patch }, target));
});
test('durable claim uses exact opaque key, lists only owner references and never stores form/other journals', async () => {
  const storage = new MemoryStorage(); for (const name of ['zentra.console.operations.v1', 'zentra.console.prices.v1', 'zentra.console.receipts.v1']) storage.values.set(name, 'EXISTING-BYTES');
  const wanted = await expected(); const claim = claimProductEditPending(actor.toUpperCase(), target.toUpperCase(), wanted.signature, storage, () => key); assert.equal(claim.key, key);
  const foreignClaim = claimProductEditPending(foreign, target, wanted.signature, storage, () => foreign); assert.equal(listProductEditPending(actor, storage).length, 1); assert.equal(listProductEditPending(foreign, storage)[0].key, foreignClaim.key);
  const raw = storage.values.get(PRODUCT_EDIT_JOURNAL_KEY)!; assert.equal(raw.includes('İpek'), false); assert.equal(raw.includes('intent'), false); assert.equal(raw.includes('csrf'), false);
  assert.deepEqual(storage.writes, [PRODUCT_EDIT_JOURNAL_KEY, PRODUCT_EDIT_JOURNAL_KEY]);
  for (const name of ['zentra.console.operations.v1', 'zentra.console.prices.v1', 'zentra.console.receipts.v1']) assert.equal(storage.values.get(name), 'EXISTING-BYTES');
});
test('same intent retains key across review; different intent/conflict never calls nonce factory', async () => {
  const storage = new MemoryStorage(), wanted = await expected(); claimProductEditPending(actor, target, wanted.signature, storage, () => key); let minted = 0;
  assert.equal(claimProductEditPending(actor, target, wanted.signature, storage, () => { ++minted; return foreign; }).key, key);
  assert.throws(() => claimProductEditPending(actor, target, 'b'.repeat(64), storage, () => { ++minted; return foreign; }));
  assert.equal(holdProductEditPending(wanted, 'review', storage).key, key); assert.equal(holdProductEditPending(wanted, 'conflict', storage).hold, 'conflict'); assert.equal(holdProductEditPending(wanted, 'pending', storage).hold, 'conflict');
  assert.throws(() => claimProductEditPending(actor, target, wanted.signature, storage, () => { ++minted; return foreign; })); assert.equal(minted, 0);
});
test('storage set/readback failures block claims including reuse, while pending reference remains', async () => {
  const storage = new MemoryStorage(), wanted = await expected(); storage.failWrite = true; assert.throws(() => claimProductEditPending(actor, target, wanted.signature, storage, () => key)); assert.equal(storage.values.has(PRODUCT_EDIT_JOURNAL_KEY), false);
  storage.failWrite = false; claimProductEditPending(actor, target, wanted.signature, storage, () => key); const before = storage.values.get(PRODUCT_EDIT_JOURNAL_KEY); storage.failWrite = true;
  assert.throws(() => claimProductEditPending(actor, target, wanted.signature, storage, () => foreign)); assert.equal(storage.values.get(PRODUCT_EDIT_JOURNAL_KEY), before);
  storage.failWrite = false; storage.badRead = true; assert.throws(() => claimProductEditPending(actor, target, wanted.signature, storage, () => foreign)); storage.badRead = false; assert.equal(readProductEditPending(actor, target, storage)?.key, key);
});
test('corrupt/full/oversize/duplicate journals refuse new nonce and preserve original bytes', () => {
  const valid = { actorId: actor, productId: target, key, signature: 'a'.repeat(64), hold: 'pending' };
  const entries = Array.from({ length: 50 }, (_, index) => ({ ...valid, productId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}` }));
  for (const raw of ['broken', '[]', JSON.stringify({ version: 2, entries: [] }), JSON.stringify({ version: 1, entries: [{ ...valid, body: {} }] }), JSON.stringify({ version: 1, entries: [valid, valid] }), JSON.stringify({ version: 1, entries }), ' '.repeat(65537)]) {
    const storage = new MemoryStorage(); storage.values.set(PRODUCT_EDIT_JOURNAL_KEY, raw); let minted = 0;
    assert.throws(() => claimProductEditPending(actor, target, 'a'.repeat(64), storage, () => { ++minted; return foreign; })); assert.equal(minted, 0); assert.equal(storage.values.get(PRODUCT_EDIT_JOURNAL_KEY), raw);
  }
});
test('completion removes only exact entry; cleanup failure and foreign stale tickets retain all evidence', async () => {
  const storage = new MemoryStorage(), wanted = await expected(); claimProductEditPending(actor, target, wanted.signature, storage, () => key); claimProductEditPending(foreign, target, wanted.signature, storage, () => foreign);
  const original = storage.values.get(PRODUCT_EDIT_JOURNAL_KEY); for (const patch of [{ key: key.toLowerCase() }, { signature: 'b'.repeat(64) }]) assert.throws(() => completeProductEditPending({ ...wanted, ...patch }, storage)); assert.equal(storage.values.get(PRODUCT_EDIT_JOURNAL_KEY), original);
  storage.failWrite = true; assert.throws(() => completeProductEditPending(wanted, storage)); assert.equal(storage.values.get(PRODUCT_EDIT_JOURNAL_KEY), original); storage.failWrite = false;
  completeProductEditPending(wanted, storage); assert.equal(readProductEditPending(actor, target, storage), null); assert.equal(listProductEditPending(foreign, storage).length, 1);
});
