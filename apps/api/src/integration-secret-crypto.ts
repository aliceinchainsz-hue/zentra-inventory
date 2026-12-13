import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import type { IntegrationIdentity } from './company-integration.js';
export type SecretEnvelope = { keyId: string; nonce: Buffer; ciphertext: Buffer; authTag: Buffer };
export type SecretContext = IntegrationIdentity & { projectId: 'zentra-inventory'; version: number };
export type ProviderSecrets = { apiKey: string; apiSecret: string };
const aad = (c: SecretContext) => Buffer.from(JSON.stringify(['integration-secret-v1', c.projectId, 'trendyol', c.companyId, c.environment, c.sellerId, c.version]));
export class IntegrationSecretCrypto {
  private readonly keys = new Map<string, Buffer>();
  constructor(readonly activeKeyId: string, keys: ReadonlyMap<string, Uint8Array>) {
    for (const [id, key] of keys) { if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id) || key.byteLength !== 32) throw new Error('VAULT_KEY_CONFIGURATION_INVALID'); this.keys.set(id, Buffer.from(key)); }
    if (!this.keys.has(activeKeyId)) throw new Error('VAULT_KEY_CONFIGURATION_INVALID');
  }
  private key(id: string, purpose: string) {
    const key = this.keys.get(id); if (!key) throw new Error('VAULT_KEY_UNAVAILABLE');
    return Buffer.from(hkdfSync('sha256', key, 'zentra-inventory-secret-v1', purpose, 32));
  }
  encrypt(value: ProviderSecrets, context: SecretContext): SecretEnvelope {
    const key = this.key(this.activeKeyId, 'aes-256-gcm'), nonce = randomBytes(12), plain = Buffer.from(JSON.stringify(value));
    try { const cipher = createCipheriv('aes-256-gcm', key, nonce); cipher.setAAD(aad(context)); return { keyId: this.activeKeyId, nonce, ciphertext: Buffer.concat([cipher.update(plain), cipher.final()]), authTag: cipher.getAuthTag() }; }
    finally { key.fill(0); plain.fill(0); }
  }
  decrypt(value: SecretEnvelope, context: SecretContext): ProviderSecrets {
    const key = this.key(value.keyId, 'aes-256-gcm'); let plain: Buffer | undefined;
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, value.nonce); decipher.setAAD(aad(context)); decipher.setAuthTag(value.authTag);
      plain = Buffer.concat([decipher.update(value.ciphertext), decipher.final()]); const parsed = JSON.parse(plain.toString('utf8')) as ProviderSecrets;
      if (typeof parsed.apiKey !== 'string' || typeof parsed.apiSecret !== 'string' || !/^\S{1,512}$/.test(parsed.apiKey) || !/^\S{1,512}$/.test(parsed.apiSecret)) throw new Error('VAULT_ENVELOPE_INVALID');
      return { apiKey: parsed.apiKey, apiSecret: parsed.apiSecret };
    } catch { throw new Error('VAULT_ENVELOPE_INVALID'); } finally { key.fill(0); plain?.fill(0); }
  }
  intent(value: ProviderSecrets, challengeId: string, keyId=this.activeKeyId): Buffer {
    const key = this.key(keyId, 'intent-hmac');
    try { return createHmac('sha256', key).update(JSON.stringify([challengeId, value.apiKey, value.apiSecret])).digest(); } finally { key.fill(0); }
  }
  destroy() { for (const key of this.keys.values()) key.fill(0); this.keys.clear(); }
}
