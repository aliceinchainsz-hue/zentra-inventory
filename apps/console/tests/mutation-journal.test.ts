import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { completeOperation, isRecoverableMutation, operationKey, operationSignature } from '../lib/mutation-journal.ts';
let values: Map<string, string>;
beforeEach(() => {
  values = new Map();
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } } });
});
test('a lost stock response retains one key until confirmed, without storing form data', async () => {
  const body = { delta: 5, reason: 'A sensitive stock-count note' };
  const signature = await operationSignature('actor1', 'POST', '/inventory/id/adjust', body);
  const first = operationKey(signature, true);
  assert.equal(operationKey(signature, true), first);
  assert.ok(!JSON.stringify([...values.values()]).includes(body.reason));
  completeOperation(signature, true);
  assert.notEqual(operationKey(signature, true), first);
});
test('keys are scoped to the user and user creation credentials are never persisted', async () => {
  const body = { password: 'secret-test-password' };
  assert.equal(isRecoverableMutation('/users'), false);
  const signature = await operationSignature('actor1', 'POST', '/users', body);
  assert.notEqual(signature, await operationSignature('actor2', 'POST', '/users', body));
  operationKey(signature, false);
  assert.equal(values.size, 0);
});
test('unavailable or corrupted storage blocks a new stock write before dispatch', () => {
  values.set('zentra.console.operations.v1', '{');
  assert.throws(() => operationKey('a'.repeat(64), true));
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get() { throw new Error('Storage blocked'); } });
  assert.throws(() => operationKey('b'.repeat(64), true), /işlem gönderilmedi/);
});
test('new variant intent survives a refreshed parent version, UUID case and option object order without persisting form data', async () => {
  const actor = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', parent = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const body = { version: 2, sku: 'MiXeD-SKU', barcode: '000AbC', options: { size: 'S', color: 'Siyah' }, priceCents: 19900, listPriceCents: 19900, vatRate: 10, origin: 'TR' };
  const path = `/products/${parent}/variants`;
  assert.equal(isRecoverableMutation(path), true);
  const signature = await operationSignature(actor, 'POST', path, body), key = operationKey(signature, true);
  const refreshed = await operationSignature(actor.toUpperCase(), 'POST', `/products/${parent.toUpperCase()}/variants`, { ...body, version: 9, options: { color: 'Siyah', size: 'S' } });
  assert.equal(refreshed, signature); assert.equal(operationKey(refreshed, true), key);
  for (const changed of [{ ...body, sku: 'mixed-sku' }, { ...body, barcode: '000abc' }, { ...body, options: { ...body.options, size: 'M' } }, { ...body, priceCents: 20000 }]) assert.notEqual(await operationSignature(actor, 'POST', path, changed), signature);
  assert.notEqual(await operationSignature(parent, 'POST', path, body), signature);
  assert.notEqual(await operationSignature(actor, 'POST', `/products/${actor}/variants`, body), signature);
  assert.doesNotMatch(JSON.stringify([...values.values()]), /MiXeD|000AbC|Siyah/);
  completeOperation(signature, true); assert.notEqual(operationKey(signature, true), key);
});
test('existing endpoint signatures still include every supplied field, including version', async () => {
  const path = '/products/id/publish';
  assert.notEqual(await operationSignature('actor', 'POST', path, { version: 1 }), await operationSignature('actor', 'POST', path, { version: 2 }));
});
