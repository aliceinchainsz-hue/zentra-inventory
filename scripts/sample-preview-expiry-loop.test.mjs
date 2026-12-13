import test from 'node:test';
import assert from 'node:assert/strict';
import { createExpirationLoop } from './sample-preview-expiry-loop.mjs';

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

test('shutdown wakes an idle expiration loop and awaits its database close', async () => {
  const expired = deferred(), closing = deferred(), closed = deferred(); let inspections = 0, calls = 0, stopsResolved = 0;
  const loop = createExpirationLoop({ inspect: async () => { inspections++; }, expire: async () => { calls++; expired.resolve(); return 1; }, close: async () => { closing.resolve(); await closed.promise; }, intervalMs: 60000 });
  await expired.promise; await Promise.resolve();
  const stop = loop.shutdown().then(() => { stopsResolved++; });
  await closing.promise; assert.equal(stopsResolved, 0);
  closed.resolve(); await stop; await loop.shutdown();
  assert.equal(stopsResolved, 1); assert.equal(inspections, 1); assert.equal(calls, 1);
});

test('shutdown waits for an in-flight expiration before closing owned connections', async () => {
  const entered = deferred(), release = deferred(); const events = [];
  const loop = createExpirationLoop({ inspect: async () => {}, expire: async () => { events.push('expire'); entered.resolve(); await release.promise; events.push('expired'); return 0; }, close: async () => { events.push('close'); } });
  await entered.promise; const stop = loop.shutdown(); await Promise.resolve();
  assert.deepEqual(events, ['expire']); release.resolve(); await stop;
  assert.deepEqual(events, ['expire', 'expired', 'close']);
});

test('shutdown during identity inspection prevents an expiration write', async () => {
  const entered = deferred(), release = deferred(); let calls = 0, closes = 0;
  const loop = createExpirationLoop({ inspect: async () => { entered.resolve(); await release.promise; }, expire: async () => { calls++; }, close: async () => { closes++; } });
  await entered.promise; const stop = loop.shutdown(); release.resolve(); await stop;
  assert.equal(calls, 0); assert.equal(closes, 1);
});

test('an identity failure closes connections and remains a shutdown failure', async () => {
  const failure = new Error('owned identity changed'); let calls = 0, closes = 0;
  const loop = createExpirationLoop({ inspect: async () => { throw failure; }, expire: async () => { calls++; }, close: async () => { closes++; } });
  await assert.rejects(loop.completion, error => error === failure);
  await assert.rejects(loop.shutdown(), error => error === failure);
  assert.equal(calls, 0); assert.equal(closes, 1);
});
