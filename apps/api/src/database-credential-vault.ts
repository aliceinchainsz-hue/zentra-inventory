import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { z } from 'zod';
import { Db, audit, type Tx } from './db.js';
import { assertIntegration, type IntegrationIdentity } from './company-integration.js';
import type { CredentialEntryPort } from './credential-entry.js';
import { IntegrationSecretCrypto, type SecretEnvelope, type ProviderSecrets } from './integration-secret-crypto.js';
type Receipt = NonNullable<Awaited<ReturnType<CredentialEntryPort['receipt']>>>;
type Challenge = Awaited<ReturnType<CredentialEntryPort['prepare']>>;
type Stored = { version: number; key_id: string | null; nonce: Buffer; ciphertext: Buffer; auth_tag: Buffer };

// No environment lookup, filesystem key file, real account provisioning or
// outbound transport occurs here. Composition must supply an isolated keyring.
export class DatabaseCredentialVault implements CredentialEntryPort {
  readonly identity: Readonly<IntegrationIdentity>;
  private readonly crypto: IntegrationSecretCrypto;
  constructor(private readonly db: Db, options: { identity: IntegrationIdentity; activeKeyId: string; keys: ReadonlyMap<string, Uint8Array>; verifiedHttps?: (request: Request) => boolean }) {
    this.identity = Object.freeze({ ...options.identity });
    this.crypto = new IntegrationSecretCrypto(options.activeKeyId, options.keys);
    this.secureRequest = options.verifiedHttps ?? (request => (request.socket as typeof request.socket & { encrypted?: boolean }).encrypted === true);
  }
  readonly secureRequest: (request: Request) => boolean;
  private async tx<T>(actorId: string, fn: (c: Tx) => Promise<T>) {
    await assertIntegration(this.db, this.identity);
    return this.db.tx(async c => {
      const user = (await c.query('SELECT role FROM users WHERE id=$1 AND active=true FOR SHARE', [z.string().uuid().parse(actorId)])).rows[0];
      if (user?.role !== 'admin') throw new Error('VAULT_ACCESS_DENIED');
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['credential-vault:' + this.identity.companyId]);
      const bound = (await c.query('SELECT company_id::text,environment,seller_id FROM inventory_integrations WHERE provider=$1 FOR SHARE', ['trendyol'])).rows[0];
      if (!bound || bound.company_id !== this.identity.companyId || bound.environment !== this.identity.environment || bound.seller_id !== this.identity.sellerId) throw new Error('VAULT_BINDING_INVALID');
      return fn(c);
    });
  }
  private async state(c: Tx): Promise<Stored> {
    await c.query("INSERT INTO integration_secret_vault(provider,company_id,environment,seller_id,project_id) VALUES('trendyol',$1,$2,$3,'zentra-inventory') ON CONFLICT(provider) DO NOTHING", [this.identity.companyId, this.identity.environment, this.identity.sellerId]);
    const row = (await c.query<Stored & { company_id: string; environment: string; seller_id: string; project_id: string }>('SELECT * FROM integration_secret_vault WHERE provider=$1 FOR UPDATE', ['trendyol'])).rows[0];
    if (row.company_id !== this.identity.companyId || row.environment !== this.identity.environment || row.seller_id !== this.identity.sellerId || row.project_id !== 'zentra-inventory') throw new Error('VAULT_BINDING_INVALID');
    return row;
  }
  async status(actorId: string) { return this.tx(actorId, async c => { const row = await this.state(c); return { configured: row.key_id !== null, version: row.version, pending: false }; }); }
  async prepare(actorId: string, version: number, action: 'store' | 'revoke' = 'store'): Promise<Challenge> {
    return this.tx(actorId, async c => {
      const row = await this.state(c); if (version !== row.version || !['store','revoke'].includes(action)) throw new Error('VAULT_VERSION_CHANGED');
      await c.query("UPDATE integration_secret_challenges SET state='superseded' WHERE provider='trendyol' AND actor_id=$1 AND state='prepared'", [actorId]);
      const challengeId = randomUUID(), expiresAt = new Date(Date.now() + 120_000).toISOString();
      await c.query("INSERT INTO integration_secret_challenges(id,provider,company_id,environment,seller_id,actor_id,base_version,action,expires_at) VALUES($1,'trendyol',$2,$3,$4,$5,$6,$7,$8)", [challengeId, this.identity.companyId, this.identity.environment, this.identity.sellerId, actorId, version, action, expiresAt]);
      return { challengeId, version, expiresAt, action };
    });
  }
  private async claim(c: Tx, input: { actorId: string; challengeId: string; version: number; action: 'store' | 'revoke' }) {
    const row = (await c.query('SELECT * FROM integration_secret_challenges WHERE id=$1 FOR UPDATE', [input.challengeId])).rows[0];
    if (!row || row.actor_id !== input.actorId || row.company_id !== this.identity.companyId || row.environment !== this.identity.environment || row.seller_id !== this.identity.sellerId || row.base_version !== input.version || row.action !== input.action) throw new Error('VAULT_CHALLENGE_INVALID');
    if (row.receipt) return row;
    if (row.state !== 'prepared' || new Date(row.expires_at).getTime() <= Date.now()) throw new Error('VAULT_CHALLENGE_EXPIRED');
    return row;
  }
  async submit(input: Parameters<CredentialEntryPort['submit']>[0]): Promise<Receipt> {
    this.binding(input);
    return this.tx(input.actorId, async c => {
      const challenge = await this.claim(c, { ...input, action: 'store' }), mac = this.crypto.intent(input, input.challengeId,challenge.intent_key_id??this.crypto.activeKeyId);
      if (challenge.receipt) { if (!challenge.intent_mac || !timingSafeEqual(challenge.intent_mac, mac)) throw new Error('VAULT_INTENT_CONFLICT'); return challenge.receipt as Receipt; }
      const row = await this.state(c); if (row.version !== input.version) throw new Error('VAULT_VERSION_CHANGED');
      const version = row.version + 1, envelope = this.crypto.encrypt({ apiKey: input.apiKey, apiSecret: input.apiSecret }, { ...this.identity, projectId: 'zentra-inventory', version });
      await c.query("UPDATE integration_secret_vault SET version=$1,key_id=$2,nonce=$3,ciphertext=$4,auth_tag=$5,updated_at=now() WHERE provider='trendyol'", [version, envelope.keyId, envelope.nonce, envelope.ciphertext, envelope.authTag]);
      const receipt: Receipt = { ...this.identity, challengeId: input.challengeId, version, action: 'store', configured: true, writesEnabled: false, providerContacted: false };
      await c.query("UPDATE integration_secret_challenges SET state='stored',receipt=$1,intent_mac=$2,intent_key_id=$3 WHERE id=$4", [JSON.stringify(receipt), mac,this.crypto.activeKeyId, input.challengeId]);
      await audit(c, input.actorId, 'integration.credentials.stored', input.challengeId, { provider: 'trendyol', environment: this.identity.environment, version }); return receipt;
    });
  }
  async revoke(input: Parameters<CredentialEntryPort['revoke']>[0]): Promise<Receipt> {
    this.binding(input);
    return this.tx(input.actorId, async c => {
      const challenge = await this.claim(c, { ...input, action: 'revoke' }); if (challenge.receipt) return challenge.receipt as Receipt;
      const row = await this.state(c); if (row.version !== input.version) throw new Error('VAULT_VERSION_CHANGED');
      const version = row.version + 1; await c.query("UPDATE integration_secret_vault SET version=$1,key_id=NULL,nonce=NULL,ciphertext=NULL,auth_tag=NULL,updated_at=now() WHERE provider='trendyol'", [version]);
      const receipt: Receipt = { ...this.identity, challengeId: input.challengeId, version, action: 'revoke', configured: false, writesEnabled: false, providerContacted: false };
      await c.query("UPDATE integration_secret_challenges SET state='revoked',receipt=$1 WHERE id=$2", [JSON.stringify(receipt), input.challengeId]);
      await audit(c, input.actorId, 'integration.credentials.revoked', input.challengeId, { provider: 'trendyol', environment: this.identity.environment, version }); return receipt;
    });
  }
  async cancel(actorId: string, challengeId: string) { return this.tx(actorId, async c => { const row=(await c.query('SELECT state FROM integration_secret_challenges WHERE id=$1 AND actor_id=$2 FOR UPDATE',[challengeId,actorId])).rows[0];if(!row)return {state:'missing' as const,challengeId};if(row.state==='prepared'||row.state==='cancelled'){await c.query("UPDATE integration_secret_challenges SET state='cancelled' WHERE id=$1 AND actor_id=$2 AND state='prepared'", [challengeId, actorId]);return {state:'cancelled' as const,challengeId};}return { state: 'settled' as const, challengeId }; }); }
  async receipt(actorId: string, challengeId: string): Promise<Receipt | null> { return this.tx(actorId, async c => { const row = (await c.query("SELECT receipt FROM integration_secret_challenges WHERE id=$1 AND actor_id=$2 AND company_id=$3 AND environment=$4 AND seller_id=$5", [challengeId, actorId, this.identity.companyId, this.identity.environment, this.identity.sellerId])).rows[0]; return row?.receipt ?? null; }); }
  async withCredentials<T>(actorId: string, use: (value: ProviderSecrets) => Promise<T>): Promise<T> {
    const value = await this.tx(actorId, async c => { const row = await this.state(c); if (!row.key_id) throw new Error('VAULT_NOT_CONFIGURED'); return this.crypto.decrypt({ keyId: row.key_id, nonce: row.nonce, ciphertext: row.ciphertext, authTag: row.auth_tag } satisfies SecretEnvelope, { ...this.identity, projectId: 'zentra-inventory', version: row.version }); });
    try { return await use(value); } finally { Reflect.deleteProperty(value, 'apiKey'); Reflect.deleteProperty(value, 'apiSecret'); }
  }
  private binding(value:IntegrationIdentity){if(value.companyId!==this.identity.companyId||value.sellerId!==this.identity.sellerId||value.environment!==this.identity.environment)throw new Error('VAULT_BINDING_INVALID');}
  async rewrap(actorId:string){return this.tx(actorId,async c=>{const row=await this.state(c);if(!row.key_id)throw new Error('VAULT_NOT_CONFIGURED');const value=this.crypto.decrypt({keyId:row.key_id,nonce:row.nonce,ciphertext:row.ciphertext,authTag:row.auth_tag},{...this.identity,projectId:'zentra-inventory',version:row.version});try{const e=this.crypto.encrypt(value,{...this.identity,projectId:'zentra-inventory',version:row.version});await c.query("UPDATE integration_secret_vault SET key_id=$1,nonce=$2,ciphertext=$3,auth_tag=$4,updated_at=now() WHERE provider='trendyol'",[e.keyId,e.nonce,e.ciphertext,e.authTag]);await audit(c,actorId,'integration.credentials.rewrapped',randomUUID(),{provider:'trendyol',version:row.version});return {version:row.version,keyId:e.keyId};}finally{Reflect.deleteProperty(value,'apiKey');Reflect.deleteProperty(value,'apiSecret');}});}
  destroy() { this.crypto.destroy(); }
}
