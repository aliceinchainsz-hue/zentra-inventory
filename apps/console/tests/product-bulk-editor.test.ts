import test from 'node:test';
import assert from 'node:assert/strict';
import { bulkIntentSignature, bulkProductIds, buildBulkChanges, emptyBulkDraft, readBulkAttempt, readBulkResult, readBulkReview, type BulkChanges } from '../lib/product-bulk-contract.ts';
import { claimProductBulkPending, completeProductBulkPending, holdProductBulkPending, productBulkJournalKey, readProductBulkPending } from '../lib/product-bulk-journal.ts';

const companyId = '11111111-1111-4111-8111-111111111111', actorId = '22222222-2222-4222-8222-222222222222', productA = '33333333-3333-4333-8333-333333333333', productB = '44444444-4444-4444-8444-444444444444', variantA = '55555555-5555-4555-8555-555555555555', variantB = '66666666-6666-4666-8666-666666666666', token = '77777777-7777-4777-8777-777777777777', key = '88888888-8888-4888-8888-888888888888';
const before = { webPriceCents: 10000, webListPriceCents: 11000, trendyolPriceCents: 20000, trendyolListPriceCents: 21000 };
const changes: BulkChanges = { category: 'Yeni Abiye', trendyolPriceCents: 17990 };
function preview() { return { reviewToken: token, expiresAt: new Date(Date.now() + 600000).toISOString(), count: 2, changes, items: [productA, productB].map((id, i) => ({ id, name: `Sentetik ürün ${i}`, modelCode: `SYNTHETIC-${i}`, version: 2, beforeCategory: 'Abiye', category: 'Yeni Abiye', variants: [{ id: i === 0 ? variantA : variantB, sku: `SYNTHETIC-${i}`, barcode: `SYNTHETIC-${i}`, version: 3, before: { ...before }, after: { ...before, trendyolPriceCents: 17990 } }] })) }; }
const expected = { actorId, companyId, key, reviewToken: token, productCount: 2, variantCount: 2 };
const receipt = () => ({ operationId: '99999999-9999-4999-8999-999999999999', actorId, companyId, idempotencyKey: key, reviewToken: token, updatedProducts: 2, updatedVariants: 2, channelJobsQueued: 2 });
function store() { const values = new Map<string, string>(); return { values, getItem: (name: string) => values.get(name) ?? null, setItem: (name: string, value: string) => { values.set(name, value); }, removeItem: (name: string) => { values.delete(name); } }; }
const pendingInput = () => ({ actorId, companyId, reviewToken: token, signature: 'a'.repeat(64), expiresAt: new Date(Date.now() + 600000).toISOString(), productIds: [productA, productB], productCount: 2, variantCount: 2, changeFields: ['category', 'trendyolPriceCents'] as const });

test('bulk selection is explicit, canonical, unique and bounded; empty is recovery-only', () => {
  const supplied = [productB, productA]; assert.deepEqual(bulkProductIds(supplied), [productA, productB]); assert.deepEqual(supplied, [productB, productA]); assert.deepEqual(bulkProductIds([], true), []);
  for (const ids of [[], [productA, productA], ['all'], ['AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA'], Array.from({ length: 501 }, () => productA)]) assert.throws(() => bulkProductIds(ids));
});
test('only checked category and channel-price fields become an intent', () => {
  const draft = emptyBulkDraft(); draft.enabled.category = true; draft.category = '  Yeni Abiye  '; draft.enabled.trendyolPriceCents = true; draft.trendyolPriceCents = '179,90'; draft.webPriceCents = 'unselected garbage';
  assert.deepEqual(buildBulkChanges(draft, { canEditCatalog: true, canEditPrice: true }), changes);
  assert.throws(() => buildBulkChanges(emptyBulkDraft(), { canEditCatalog: true, canEditPrice: true }));
});
test('catalog and price permissions are separate and applied to the selected field set', () => {
  const draft = emptyBulkDraft(); draft.enabled.category = true; draft.category = 'Abiye';
  assert.throws(() => buildBulkChanges(draft, { canEditCatalog: false, canEditPrice: true }));
  assert.deepEqual(buildBulkChanges(draft, { canEditCatalog: true, canEditPrice: false }), { category: 'Abiye' });
  draft.enabled.trendyolPriceCents = true; draft.trendyolPriceCents = '150'; assert.throws(() => buildBulkChanges(draft, { canEditCatalog: true, canEditPrice: false }));
});
test('money validation rejects invalid precision, exponent notation, zero and invalid list prices', () => {
  for (const value of ['0', '-1', '1e2', '1.234', '1,234', '1000000,01']) { const draft = emptyBulkDraft(); draft.enabled.webPriceCents = true; draft.webPriceCents = value; assert.throws(() => buildBulkChanges(draft, { canEditCatalog: true, canEditPrice: true })); }
  const draft = emptyBulkDraft(); draft.enabled.webPriceCents = draft.enabled.webListPriceCents = true; draft.webPriceCents = '150'; draft.webListPriceCents = '100'; assert.throws(() => buildBulkChanges(draft, { canEditCatalog: true, canEditPrice: true }));
});
test('preview binds exact selected products and changes while preserving untouched channel values', () => {
  const review = readBulkReview(preview(), [productB, productA], changes); assert.equal(review.count, 2); assert.equal(review.items[0].variants[0].after.webPriceCents, before.webPriceCents); assert.equal(review.items[0].variants[0].after.trendyolPriceCents, 17990);
  const wrong = preview(); wrong.items[0].variants[0].after.webPriceCents = 1; assert.throws(() => readBulkReview(wrong, [productA, productB], changes));
});
test('preview rejects a missing/foreign product, duplicate variant, stale-shape version and changed intent', () => {
  const a = preview(); a.items.pop(); assert.throws(() => readBulkReview(a, [productA, productB], changes));
  const b = preview(); b.items[1].id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; assert.throws(() => readBulkReview(b, [productA, productB], changes));
  const c = preview(); c.items[1].variants[0].id = variantA; assert.throws(() => readBulkReview(c, [productA, productB], changes));
  const d = preview(); d.items[0].version = 0; assert.throws(() => readBulkReview(d, [productA, productB], changes));
  assert.throws(() => readBulkReview(preview(), [productA, productB], { category: 'Another' }));
});
test('accepted preview is copied so later caller mutation cannot rewrite frozen prices', () => {
  const raw = preview(), parsed = readBulkReview(raw, [productA, productB], changes); raw.items[0].variants[0].after.trendyolPriceCents = 1;
  assert.equal(parsed.items[0].variants[0].after.trendyolPriceCents, 17990);
});
test('receipt must bind actor, company, idempotency key, review token and bounded effect counts', () => {
  assert.deepEqual(readBulkResult(receipt(), expected), receipt());
  for (const patch of [{ actorId: productA }, { companyId: productA }, { idempotencyKey: productA }, { reviewToken: productA }, { operationId: 'not-an-id' }, { updatedProducts: 3 }, { updatedVariants: -1 }, { channelJobsQueued: 5 }]) assert.throws(() => readBulkResult({ ...receipt(), ...patch }, expected));
});
test('attempt is read-only outcome evidence and does not accept an unrelated result on unconfirmed state', () => {
  assert.equal(readBulkAttempt({ state: 'committed', actorId, companyId, idempotencyKey: key, result: receipt() }, expected).state, 'committed');
  assert.equal(readBulkAttempt({ state: 'unconfirmed', actorId, companyId, idempotencyKey: key }, expected).state, 'unconfirmed');
  assert.throws(() => readBulkAttempt({ state: 'unconfirmed', actorId, companyId, idempotencyKey: key, result: receipt() }, expected));
  assert.throws(() => readBulkAttempt({ state: 'committed', actorId: productA, companyId, idempotencyKey: key, result: receipt() }, expected));
});
test('intent digest is independent of selection/key ordering and changes with either owner or channel', async () => {
  const first = await bulkIntentSignature(companyId, actorId, [productB, productA], changes);
  assert.equal(first, await bulkIntentSignature(companyId, actorId, [productA, productB], { trendyolPriceCents: 17990, category: 'Yeni Abiye' }));
  assert.notEqual(first, await bulkIntentSignature(companyId, productA, [productA, productB], changes));
  assert.notEqual(first, await bulkIntentSignature(companyId, actorId, [productA, productB], { ...changes, webPriceCents: 17990 }));
});
test('journal persists operation metadata and does not store category or price values', () => {
  const memory = store(), input = pendingInput(), saved = claimProductBulkPending({ ...input, changeFields: [...input.changeFields] }, memory);
  assert.deepEqual(readProductBulkPending(companyId, actorId, memory), saved);
  const raw = JSON.parse(memory.values.get(productBulkJournalKey(companyId, actorId))!); assert.equal(Object.hasOwn(raw, 'changes'), false); assert.equal(Object.hasOwn(raw, 'category'), false); assert.equal(Object.hasOwn(raw, 'trendyolPriceCents'), false); assert.deepEqual(raw.changeFields, ['category', 'trendyolPriceCents']);
  assert.throws(() => claimProductBulkPending({ ...input, signature: 'b'.repeat(64), changeFields: [...input.changeFields] }, memory));
});
test('metadata mismatch cannot clear or rewrite another pending operation', () => {
  const memory = store(), input = pendingInput(), saved = claimProductBulkPending({ ...input, changeFields: [...input.changeFields] }, memory), beforeRaw = memory.getItem(productBulkJournalKey(companyId, actorId));
  for (const patch of [{ key }, { reviewToken: productA }, { signature: 'b'.repeat(64) }, { expiresAt: new Date(0).toISOString() }, { variantCount: 3 }, { productIds: [productB] }]) assert.throws(() => completeProductBulkPending({ ...saved, ...patch }, memory));
  assert.equal(memory.getItem(productBulkJournalKey(companyId, actorId)), beforeRaw);
  const retained = holdProductBulkPending(saved, 'conflict', memory); assert.equal(retained.key, saved.key); assert.equal(retained.reviewToken, token);
});
test('broken or unknown journal bytes are preserved and fail closed', () => {
  const memory = store(), name = productBulkJournalKey(companyId, actorId); memory.values.set(name, '{broken'); assert.throws(() => readProductBulkPending(companyId, actorId, memory)); assert.equal(memory.getItem(name), '{broken');
  memory.values.set(name, JSON.stringify({ ...pendingInput(), format: 'zentra-product-bulk-edit-pending-v1', key, hold: 'pending', extra: true })); assert.throws(() => readProductBulkPending(companyId, actorId, memory));
});
test('storage failures block before claim and never count as successful cleanup', () => {
  const input = pendingInput(), denied = { getItem: () => null, setItem: () => { throw new Error('Quota'); }, removeItem: () => {} }; assert.throws(() => claimProductBulkPending({ ...input, changeFields: [...input.changeFields] }, denied));
  const memory = store(), saved = claimProductBulkPending({ ...input, changeFields: [...input.changeFields] }, memory); assert.throws(() => completeProductBulkPending(saved, { ...memory, removeItem: () => {} })); assert.equal(readProductBulkPending(companyId, actorId, memory)?.key, saved.key);
});
