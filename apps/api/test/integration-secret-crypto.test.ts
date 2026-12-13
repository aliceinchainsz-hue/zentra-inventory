import test from 'node:test';
import assert from 'node:assert/strict';
import { IntegrationSecretCrypto } from '../src/integration-secret-crypto.js';
const context = { projectId: 'zentra-inventory' as const, companyId: 'a7cb1858-1e5d-4a1d-a682-9d3f5d9cd3dd', environment: 'stage' as const, sellerId: '123', version: 1 };
const secrets = { apiKey: 'synthetic-key', apiSecret: 'synthetic-secret' };
test('AES-GCM random nonce hides synthetic values and binds project/company/seller/environment/version', () => {
  const crypto = new IntegrationSecretCrypto('synthetic-v1', new Map([['synthetic-v1', Buffer.alloc(32, 7)]]));
  const a = crypto.encrypt(secrets, context), b = crypto.encrypt(secrets, context);
  assert.notDeepEqual(a.nonce, b.nonce); assert.equal(a.ciphertext.includes(Buffer.from(secrets.apiSecret)), false); assert.deepEqual(crypto.decrypt(a, context), secrets);
  for (const extra of [{ companyId: 'b87089dd-4fcb-4f22-9795-a1caf3f1447b' }, { sellerId: '456' }, { environment: 'production' as const }, { version: 2 }]) assert.throws(() => crypto.decrypt(a, { ...context, ...extra }), /VAULT_ENVELOPE_INVALID/);
  assert.throws(() => crypto.decrypt(a, { ...context, projectId: 'other' } as unknown as typeof context), /VAULT_ENVELOPE_INVALID/);
  a.ciphertext[0] ^= 1; assert.throws(() => crypto.decrypt(a, context), /VAULT_ENVELOPE_INVALID/); crypto.destroy();
});
test('keyring permits key replacement without accepting unknown/wrong/destroyed keys', () => {
  const key1 = Buffer.alloc(32, 7), key2 = Buffer.alloc(32, 8), old = new IntegrationSecretCrypto('k1', new Map([['k1', key1]])), envelope = old.encrypt(secrets, context);
  const current = new IntegrationSecretCrypto('k2', new Map([['k1', key1], ['k2', key2]])); assert.deepEqual(current.decrypt(envelope, context), secrets); assert.equal(current.encrypt(secrets, context).keyId, 'k2');
  assert.throws(() => new IntegrationSecretCrypto('k1', new Map([['k1', key2]])).decrypt(envelope, context), /VAULT_ENVELOPE_INVALID/);
  assert.throws(() => new IntegrationSecretCrypto('k1', new Map([['k1', Buffer.alloc(4)]])), /CONFIGURATION_INVALID/);
  current.destroy(); assert.throws(() => current.encrypt(secrets, context), /UNAVAILABLE/); old.destroy();
});
