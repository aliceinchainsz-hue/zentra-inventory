import test from 'node:test';
import assert from 'node:assert/strict';
import { entryChallenge, entryReceipt, entryStatus, secureEntryOrigin } from '../lib/credential-entry.ts';
const binding = { companyId: 'a7cb1858-1e5d-4a1d-a682-9d3f5d9cd3dd', sellerId: '123', environment: 'stage' as const };
const status = { ...binding, available: true, configured: false, version: 0, pending: false, writesEnabled: false, providerContacted: false };
const challenge = { ...binding, version: 0, action:'store' as const, challengeId: '73d6281c-355b-4f2c-8016-c63f4d796dc8', expiresAt: new Date(Date.now() + 60_000).toISOString() };
const receipt = { ...binding, challengeId: challenge.challengeId, version: 1, action:'store' as const, configured: true, writesEnabled: false, providerContacted: false };
test('credential replies require exact company, seller, environment, challenge and version', () => {
  assert.equal(entryStatus(status, binding.companyId).available, true); assert.deepEqual(entryChallenge(challenge, { ...binding, version: 0 }), challenge); assert.deepEqual(entryReceipt(receipt, challenge), receipt);
  for (const extra of [{ companyId: 'b87089dd-4fcb-4f22-9795-a1caf3f1447b' }, { sellerId: '456' }, { environment: 'production' }, { challengeId: 'cc7a7d1f-cd08-48a1-87f4-90dd9c077cbe' }, { version: 2 }, { writesEnabled: true }, { providerContacted: true }]) assert.throws(() => entryReceipt({ ...receipt, ...extra }, challenge));
  assert.throws(() => entryChallenge({ ...challenge, expiresAt: new Date(0).toISOString() }, { ...binding, version: 0 }));
  assert.throws(() => entryStatus({ ...status, available: false }, binding.companyId));
});
test('secret entry requires same origin HTTPS; HTTP, cross origin, credentials and forwarded hints do not qualify', () => {
  assert.equal(secureEntryOrigin('https://inventory.synthetic.invalid/api', 'https://inventory.synthetic.invalid', true), true);
  for (const base of ['http://inventory.synthetic.invalid/api', 'https://other.synthetic.invalid/api', 'https://user:pass@inventory.synthetic.invalid/api', 'https://inventory.synthetic.invalid/api?target=x', 'https://inventory.synthetic.invalid/api#fragment']) assert.equal(secureEntryOrigin(base, 'https://inventory.synthetic.invalid', true), false);
  assert.equal(secureEntryOrigin('/api', 'http://127.0.0.1:3000', true), false); assert.equal(secureEntryOrigin('/api', 'https://inventory.synthetic.invalid', false), false);
});
