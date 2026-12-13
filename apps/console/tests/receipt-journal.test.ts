import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claimReceiptPending, completeReceiptPending, readReceiptPending, requireReceiptReview, RECEIPT_JOURNAL_KEY } from '../lib/receipt-journal.ts';
const actor = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', anotherActor = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', key = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const signature = 'a'.repeat(64), changed = 'b'.repeat(64);
function storage() { const data = new Map<string, string>(); return { data, getItem: (name: string) => data.get(name) ?? null, setItem: (name: string, value: string) => { data.set(name, value); } }; }

test('pending actor/signature/key survives reload without storing draft bodies', () => {
  const store = storage(), saved = claimReceiptPending(actor.toUpperCase(), signature, store, () => key);
  const restored = readReceiptPending(actor, store);
  assert.deepEqual(restored, saved); assert.equal(restored?.actorId, actor);
  assert.deepEqual(Object.keys(JSON.parse(store.data.get(RECEIPT_JOURNAL_KEY)!).entries[0]).sort(), ['actorId', 'key', 'reviewRequired', 'signature']);
});

test('opaque operation-key case is preserved and cannot be merged during completion', () => {
  const store = storage(), upperKey = key.toUpperCase();
  const saved = claimReceiptPending(actor, signature, store, () => upperKey);
  assert.equal(readReceiptPending(actor, store)?.key, upperKey);
  assert.throws(() => completeReceiptPending({ ...saved, key }, store));
  assert.equal(readReceiptPending(actor, store)?.key, upperKey);
  completeReceiptPending(saved, store); assert.equal(readReceiptPending(actor, store), null);
});

test('changed intent after F5 is blocked before creating any new operation key', () => {
  const store = storage(); claimReceiptPending(actor, signature, store, () => key);
  let keys = 0;
  assert.throws(() => claimReceiptPending(actor, changed, store, () => { ++keys; return anotherActor; }), /farklı/);
  assert.equal(keys, 0); assert.equal(readReceiptPending(actor, store)?.key, key);
  assert.equal(claimReceiptPending(actor, signature, store, () => { throw new Error('No new key'); }).key, key);
});

test('network/5xx/malformed responses and an unconfirmed read retain the same pending entry until validated completion', () => {
  const store = storage(), saved = claimReceiptPending(actor, signature, store, () => key);
  const before = store.data.get(RECEIPT_JOURNAL_KEY);
  // Read-only recovery is deliberately incapable of retiring an intent.
  for (let read = 0; read < 4; ++read) assert.deepEqual(readReceiptPending(actor, store), saved);
  assert.equal(store.data.get(RECEIPT_JOURNAL_KEY), before);
  completeReceiptPending(saved, store); assert.equal(readReceiptPending(actor, store), null);
});

test('idempotency conflict hold survives F5 and blocks even same-intent redispatch', () => {
  const store = storage(), saved = claimReceiptPending(actor, signature, store, () => key);
  requireReceiptReview(saved, store);
  assert.equal(readReceiptPending(actor, store)?.reviewRequired, true);
  assert.throws(() => claimReceiptPending(actor, signature, store, () => anotherActor), /inceleme/);
  assert.equal(readReceiptPending(actor, store)?.key, key);
});

test('journal is actor scoped and stale completion cannot clear another receipt or actor', () => {
  const store = storage(), saved = claimReceiptPending(actor, signature, store, () => key);
  const other = claimReceiptPending(anotherActor, changed, store, () => anotherActor);
  assert.throws(() => completeReceiptPending({ ...saved, key: anotherActor }, store));
  completeReceiptPending(saved, store); assert.deepEqual(readReceiptPending(anotherActor, store), other);
});

test('blocked or silently dropped persistence fails before a request could be dispatched', () => {
  let writes = 0;
  const blocked = { getItem: () => null, setItem: () => { ++writes; throw new Error('Blocked'); } };
  assert.throws(() => claimReceiptPending(actor, signature, blocked, () => key), /gönderilmedi/); assert.equal(writes, 1);
  const dropped = { getItem: () => null, setItem: () => {} };
  assert.throws(() => claimReceiptPending(actor, signature, dropped, () => key), /gönderilmedi/);
});

test('corrupted/ambiguous journals fail closed without overwriting retained evidence', () => {
  for (const raw of ['not-json', JSON.stringify({ version: 1, entries: [{ actorId: actor, signature, key, reviewRequired: false, body: 'forbidden' }] }), JSON.stringify({ version: 1, entries: [{ actorId: actor, signature, key, reviewRequired: false }, { actorId: actor, signature: changed, key: anotherActor, reviewRequired: false }] })]) {
    const store = storage(); store.data.set(RECEIPT_JOURNAL_KEY, raw);
    assert.throws(() => claimReceiptPending(actor, signature, store, () => key));
    assert.equal(store.data.get(RECEIPT_JOURNAL_KEY), raw);
  }
});
