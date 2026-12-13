import test from 'node:test';
import assert from 'node:assert/strict';
import { captureLegacyDialog, createLegacySessionLifetime, ownsLegacyDialog } from '../lib/legacy-session.ts';

const actorA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:admin';
const actorB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb:operator';

test('expiry invalidates the captured draft before any cleanup render', () => {
  const lifetime = createLegacySessionLifetime();
  assert.equal(captureLegacyDialog(lifetime, 'new'), null);
  lifetime.begin(actorA);
  const draft = captureLegacyDialog(lifetime, { productId: 'product-a', name: 'Unsaved draft' });
  assert.ok(ownsLegacyDialog(lifetime, draft, draft));
  lifetime.invalidate();
  assert.equal(ownsLegacyDialog(lifetime, draft, draft), false);
  assert.equal(lifetime.capture(), null);
});

test('A to B to A and same-actor reauthentication cannot revive an old callback', () => {
  const lifetime = createLegacySessionLifetime();
  const original = lifetime.begin(actorA);
  const draft = captureLegacyDialog(lifetime, 'new');
  lifetime.invalidate();
  const other = lifetime.begin(actorB);
  const returned = lifetime.begin(actorA);
  assert.ok(original.generation < other.generation && other.generation < returned.generation);
  assert.equal(lifetime.owns(original), false);
  assert.equal(ownsLegacyDialog(lifetime, draft, draft), false);
  const reauthenticated = lifetime.begin(actorA);
  assert.ok(reauthenticated.generation > returned.generation);
  assert.equal(lifetime.owns(returned), false);
  assert.equal(lifetime.owns(reauthenticated), true);
});

test('a changed role invalidates an otherwise identical actor and product', () => {
  const lifetime = createLegacySessionLifetime();
  lifetime.begin(actorA);
  const adminDraft = captureLegacyDialog(lifetime, { variantId: 'variant-a', mode: 'adjust' });
  lifetime.begin(actorA.replace(':admin', ':operator'));
  assert.equal(ownsLegacyDialog(lifetime, adminDraft, adminDraft), false);
});

test('same-session refresh preserves drafts but replacing or closing a dialog invalidates its callbacks', () => {
  const lifetime = createLegacySessionLifetime();
  const session = lifetime.begin(actorA);
  const first = captureLegacyDialog(lifetime, { productId: 'product-a', name: 'First draft' });
  assert.ok(ownsLegacyDialog(lifetime, first, first));
  assert.equal(lifetime.capture(), session);
  const replacement = captureLegacyDialog(lifetime, { productId: 'product-a', name: 'Second draft' });
  assert.equal(ownsLegacyDialog(lifetime, first, replacement), false);
  assert.equal(ownsLegacyDialog(lifetime, first, null), false);
  assert.ok(ownsLegacyDialog(lifetime, replacement, replacement));
  assert.equal(replacement?.value.name, 'Second draft');
});

test('a delayed pre-dispatch step cannot send under a replacement session', async () => {
  const lifetime = createLegacySessionLifetime();
  lifetime.begin(actorA);
  const draft = captureLegacyDialog(lifetime, { productId: 'product-a' });
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  let dispatched = 0;
  const operation = (async () => { await delayed; if (ownsLegacyDialog(lifetime, draft, draft)) ++dispatched; })();
  lifetime.invalidate(); lifetime.begin(actorB); release(); await operation;
  assert.equal(dispatched, 0);
});

test('a delayed completion cannot retire an uncertain key, close a newer draft or expire its session', async () => {
  const lifetime = createLegacySessionLifetime();
  lifetime.begin(actorA);
  const old = captureLegacyDialog(lifetime, { productId: 'product-a' });
  let current = old;
  const journal = new Map([['old-signature', 'original-opaque-key']]);
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  let notices = 0, refreshes = 0, expired = 0;
  const operation = (async () => {
    await delayed;
    if (!ownsLegacyDialog(lifetime, old, current)) return;
    journal.delete('old-signature'); current = null; ++notices; ++refreshes; ++expired;
  })();
  lifetime.invalidate(); lifetime.begin(actorB); lifetime.begin(actorA);
  current = captureLegacyDialog(lifetime, { productId: 'product-a' });
  const newer = current;
  release(); await operation;
  assert.equal(current, newer);
  assert.equal(journal.get('old-signature'), 'original-opaque-key');
  assert.deepEqual([notices, refreshes, expired], [0, 0, 0]);
});

test('copied stamps and separate Page lifetimes cannot acquire existing ownership', () => {
  const lifetime = createLegacySessionLifetime(), separate = createLegacySessionLifetime();
  const stamp = lifetime.begin(actorA), other = separate.begin(actorA);
  assert.equal(lifetime.owns({ ...stamp }), false);
  assert.equal(lifetime.owns(other), false);
  assert.ok(Object.isFrozen(stamp));
});
