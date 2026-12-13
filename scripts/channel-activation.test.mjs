import test from 'node:test';
import assert from 'node:assert/strict';
import { channelActivation, contactEnvironment } from './local/channel-activation.mjs';
import { startChannelLoop } from './local/channel-loop.mjs';
const https = { certFile: 'synthetic-certificate', tlsKeyFile: 'synthetic-key', vaultKeyFile: 'synthetic-vault' };
test('historical profiles remain closed; opening requires explicit HTTPS/account-bound activation', () => {
  assert.equal(channelActivation({ closedPreview: true }), null);
  for (const profile of [{ closedPreview: false }, { closedPreview: false, channelRuntimeActivation: { approved: true, environment: 'stage', sellerId: '123' } }, { closedPreview: true, https, channelRuntimeActivation: { approved: true, environment: 'stage', sellerId: '123' } }]) assert.throws(() => channelActivation(profile));
  assert.equal(channelActivation({ closedPreview: false, https, channelRuntimeActivation: { approved: true, environment: 'stage', sellerId: '123' } }).sellerId, '123');
});
test('production write confirmation is separate, typed and never inferred; live profiles reject test checkout', () => {
  const base = { closedPreview: false, https, channelRuntimeActivation: { approved: true, environment: 'production', sellerId: '123' } };
  assert.equal(channelActivation(base).productionWritesApproved, undefined);
  assert.throws(() => channelActivation({ ...base, channelRuntimeActivation: { ...base.channelRuntimeActivation, productionWritesApproved: true } }));
  assert.throws(() => channelActivation({ ...base, channelRuntimeActivation: { ...base.channelRuntimeActivation, productionProviderConfirmed: 'true' } }));
  assert.throws(() => channelActivation({ ...base, storeContact: { mode: 'test-checkout' } }));
  assert.equal(channelActivation({ ...base, channelRuntimeActivation: { ...base.channelRuntimeActivation, productionWritesApproved: true, productionProviderConfirmed: true } }).productionWritesApproved, true);
});
test('contact composition stays disabled by default, uses only supplied number and never invents public hosting', () => {
  assert.deepEqual(contactEnvironment(undefined), { ZENTRA_CONTACT_MODE: 'disabled' });
  assert.deepEqual(contactEnvironment({ mode: 'whatsapp', number: '+900000000000' }), { ZENTRA_CONTACT_MODE: 'whatsapp', ZENTRA_WHATSAPP_NUMBER: '900000000000' });
  for (const raw of [{ mode: 'whatsapp' }, { mode: 'test-checkout' }, { mode: 'whatsapp', number: 'bad' }, { mode: 'whatsapp', number: 900000000000 }]) assert.throws(() => contactEnvironment(raw));
});
test('default-off local loop performs no provider actions and its stop wakes the timer', async () => {
  let calls = 0;
  const loop = startChannelLoop({ runtime: { status: async () => ({ readsEnabled: false, ordersEnabled: false }) }, orders: { tick: async () => calls++ }, sync: { tick: async () => calls++ } });
  await new Promise(resolve => setImmediate(resolve)); await loop.stop(); assert.equal(calls, 0);
});
test('local loop serializes order ingestion before stock work and stop prevents the next unit', async () => {
  let release, entered, stocks = 0; const gate = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
  const loop = startChannelLoop({ runtime: { status: async () => ({ readsEnabled: true, ordersEnabled: true }) }, orders: { tick: async () => { entered(); await gate; } }, sync: { tick: async () => stocks++ } });
  await started; const closing = loop.stop(); release(); await closing; assert.equal(stocks, 0);
});
