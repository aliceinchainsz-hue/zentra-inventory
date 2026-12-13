import { ConflictException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { z } from 'zod';
import { Db, audit, canonicalUuid, idempotent, type Tx } from './db.js';
import type { Actor } from './auth.js';
import { assertIntegration, type IntegrationIdentity } from './company-integration.js';
import type { DatabaseCredentialVault } from './database-credential-vault.js';
import { settings } from './config.js';
import { TrendyolClient, TrendyolError } from './channels/index.js';
import { DatabaseTrendyolQuota } from './channels/database-quota.js';
import type { TrendyolSettings } from './channels/index.js';
import type { ChannelRuntimePort, ChannelRuntimeState } from './channel-runtime-port.js';
import { readPageInput, type ApprovedReadPort, type ReadPageInput } from './external-v2-adapter.js';
import type { CategoryDimensions } from './external-product-input.js';
import {requireCapability,effectiveCapabilities} from './permissions.js';
import {managedChannelMode} from './managed-channel-policy.js';

const authorizationInput = z.object({
  version: z.number().int().min(0), readsEnabled: z.boolean(), writesEnabled: z.boolean(), ordersEnabled: z.boolean(),
  cutoverAt: z.number().int().nonnegative().max(8640000000000000).optional(),
  reviewedAccount: z.literal(true), reviewedExternalAccess: z.literal(true),
  reviewedLiveWrites: z.boolean().default(false), reviewedOrderStockEffects: z.boolean().default(false),
}).strict().refine(v => (!v.writesEnabled && !v.ordersEnabled) || v.readsEnabled, 'Yazma ve sipariş okuması için kanal okuması da açık olmalıdır.')
  .refine(v => !v.writesEnabled || v.reviewedLiveWrites, 'Dış ürün/stok yazma kapsamını açıkça onaylayın.')
  .refine(v => !v.ordersEnabled || v.reviewedOrderStockEffects, 'Siparişlerin yerel stok etkisini açıkça onaylayın.');

type RuntimeRow = { company_id: string; environment: 'stage' | 'production'; seller_id: string; version: number; reads_enabled: boolean; writes_enabled: boolean; orders_enabled: boolean; paused: boolean; authorized_by: string; actor_active: boolean; actor_role: string;actor_overrides:unknown };
type ClientFactory = (configuration: TrendyolSettings) => TrendyolClient;

/** An explicit grant and current active administrator are required on every use.
 * Provider secrets exist only inside the vault callback and private client fields;
 * they are never copied into process.env, payloads, logs or runtime metadata.
 */
export class VaultTrendyolRuntime implements ChannelRuntimePort {
  readonly identity: Readonly<IntegrationIdentity>;
  private closed = false;
  constructor(private readonly db: Db, private readonly vault: Pick<DatabaseCredentialVault, 'identity' | 'withCredentials'>,
    private readonly clientFactory: ClientFactory = configuration => new TrendyolClient(configuration),private readonly options:{activationAllowed?:()=>boolean}={}) { this.identity = Object.freeze({ ...vault.identity }); }
  private activationAllowed(){return this.options.activationAllowed?.()??!settings.localProfileFile;}

  private async row(): Promise<RuntimeRow | undefined> {
    await assertIntegration(this.db, this.identity);
    const row = (await this.db.query(`SELECT r.*,u.active AS actor_active,u.role AS actor_role,u.capability_overrides AS actor_overrides FROM integration_runtime_settings r
      JOIN users u ON u.id=r.authorized_by WHERE r.provider='trendyol'`)).rows[0] as RuntimeRow | undefined;
    if (row && (row.company_id !== this.identity.companyId || row.environment !== this.identity.environment || row.seller_id !== this.identity.sellerId)) throw new Error('CHANNEL_RUNTIME_BINDING_INVALID');
    return row;
  }
  async status(): Promise<ChannelRuntimeState> {
    const row = await this.row();
    // Select presence only, never envelope fields or secret values.
    const secret = (await this.db.query("SELECT key_id IS NOT NULL AS configured FROM integration_secret_vault WHERE provider='trendyol' AND company_id=$1 AND environment=$2 AND seller_id=$3", [this.identity.companyId, this.identity.environment, this.identity.sellerId])).rows[0];
    const authorized = Boolean(row?.actor_active && row.actor_role === 'admin');
    const capabilities=authorized?effectiveCapabilities(row!.actor_role,row!.actor_overrides):[];
    const paused = row?.paused ?? true;
    const recovery = (await this.db.query("SELECT value FROM system_state WHERE key='recovery_mode'")).rows[0]?.value === true;
    const activationAllowed=this.activationAllowed();
    const available = activationAllowed && !this.closed && authorized && !paused && Boolean(secret?.configured) && !settings.closedPreview && !recovery;
    const queuePaused = (await this.db.query("SELECT value FROM system_state WHERE key='trendyol_sync_paused'")).rows[0]?.value === true;
    const productionConfirmed = this.identity.environment !== 'production' || process.env.TRENDYOL_PROVIDER_CONFIRMED === 'true';
    const productionWrites = this.identity.environment !== 'production' || process.env.TRENDYOL_PRODUCTION_WRITES_ENABLED === 'true' && productionConfirmed;
    return { environment: this.identity.environment, sellerId: this.identity.sellerId, credentialsConfigured: Boolean(secret?.configured), authorized,
      readsEnabled: available && Boolean(row?.reads_enabled), writesEnabled: !managedChannelMode() && available && Boolean(row?.writes_enabled) && capabilities.includes('channel.publish') && productionWrites && !queuePaused,
      ordersEnabled: !managedChannelMode() && available && Boolean(row?.orders_enabled) && capabilities.includes('stock.adjust'),
      managedWritesEnabled:managedChannelMode()&&available&&Boolean(row?.reads_enabled&&row?.writes_enabled)&&capabilities.includes('channel.publish')&&productionWrites&&!queuePaused&&process.env.TRENDYOL_MANAGED_WRITES_ENABLED==='true',
      managedOrdersEnabled:managedChannelMode()&&available&&Boolean(row?.reads_enabled&&row?.orders_enabled)&&capabilities.includes('stock.adjust')&&productionConfirmed&&process.env.TRENDYOL_MANAGED_ORDER_INGEST_ENABLED==='true', paused, productionConfirmed, version: row?.version ?? 0,
      reason: this.closed ? 'runtime_shutdown' : recovery ? 'recovery_mode' : settings.closedPreview ? 'closed_preview' : !activationAllowed?'local_activation_required':!secret?.configured ? 'secure_credentials_required' : !authorized ? 'explicit_runtime_authorization_required' : paused ? 'paused' : null };
  }
  async withClient<T>(purpose: 'read' | 'write' | 'orders', use: (client: TrendyolClient, state: ChannelRuntimeState) => Promise<T>): Promise<T> {
    const row = await this.row(), state = await this.status();
    const enabled = purpose === 'write' ? state.writesEnabled : purpose === 'orders' ? state.ordersEnabled : state.readsEnabled;
    if (!row || !enabled) throw new ServiceUnavailableException('Kanal erişimi için güncel, açık yönetici onayı ve güvenli anahtar kaydı gerekir.');
    return this.vault.withCredentials(row.authorized_by, async secret => {
      // Recheck after asynchronous credential access so pause/revocation wins.
      const current = await this.status();
      if (current.version !== state.version || !(purpose === 'write' ? current.writesEnabled : purpose === 'orders' ? current.ordersEnabled : current.readsEnabled)) throw new ServiceUnavailableException('Kanal erişim onayı değişti.');
      const client = this.clientFactory({ sellerId: this.identity.sellerId, environment: this.identity.environment, key: secret.apiKey, secret: secret.apiSecret,
        writesEnabled: purpose==='write'&&current.writesEnabled, timeoutMs: 15000, quotaGate: new DatabaseTrendyolQuota(this.db, this.identity.environment, this.identity),
        beforeRequest: async () => { const check = await this.status(); if (check.version !== state.version || !(purpose === 'write' ? check.writesEnabled : purpose === 'orders' ? check.ordersEnabled : check.readsEnabled)) throw new TrendyolError('WRITES_DISABLED', 'Kanal erişim onayı durduruldu veya değişti.'); } });
      try { return await use(client, current); } finally { client.destroy?.(); }
    });
  }
  async withManagedClient<T>(purpose:'read'|'write'|'orders',scope:NonNullable<TrendyolSettings['writeScope']>,use:(client:TrendyolClient,state:ChannelRuntimeState)=>Promise<T>):Promise<T>{
    const row=await this.row(),state=await this.status(),enabled=(s:ChannelRuntimeState)=>purpose==='write'?s.managedWritesEnabled===true:purpose==='orders'?s.managedOrdersEnabled===true:s.readsEnabled;
    if(!managedChannelMode()||!row||!enabled(state))throw new ServiceUnavailableException('Yeni ürün kapsamının operasyon kapısı kapalı; kayıtlı izin yeniden istenmez.');
    return this.vault.withCredentials(row.authorized_by,async secret=>{
      const current=await this.status();if(current.version!==state.version||!enabled(current))throw new ServiceUnavailableException('Yeni ürün erişim kapsamı değişti.');
      const client=this.clientFactory({sellerId:this.identity.sellerId,environment:this.identity.environment,key:secret.apiKey,secret:secret.apiSecret,writesEnabled:purpose==='write',writeScope:scope,timeoutMs:15000,quotaGate:new DatabaseTrendyolQuota(this.db,this.identity.environment,this.identity),beforeRequest:async()=>{const latest=await this.status();if(latest.version!==state.version||!enabled(latest))throw new TrendyolError('WRITES_DISABLED','Yeni ürün erişim onayı değişti.');if(purpose==='write')await scope.beforeWrite?.();}});
      try{return await use(client,current);}finally{client.destroy?.();}
    });
  }
  private async admin(c: Tx, actor: Actor) {
    if (actor.role !== 'admin') throw new ForbiddenException('Yönetici yetkisi gerekli.');
    const current = (await c.query('SELECT role,active FROM users WHERE id=$1 FOR SHARE', [canonicalUuid(actor.id)])).rows[0];
    if (!current?.active || current.role !== 'admin') throw new ForbiddenException('Güncel yönetici yetkisi gerekli.');
  }
  async authorize(raw: unknown, actor: Actor, key: string | undefined) {
    const input = authorizationInput.parse(raw);
    if (settings.closedPreview||!this.activationAllowed()) throw new ForbiddenException('Bu yerel profil için ayrı Trendyol etkinleştirme onayı gerekli.');
    await assertIntegration(this.db, this.identity);
    return this.db.tx(async c => {
      await this.admin(c, actor);
      if(input.writesEnabled)await requireCapability(c,actor,'channel.publish',{lock:true});
      if(input.ordersEnabled)await requireCapability(c,actor,'stock.adjust',{lock:true});
      if ((await c.query("SELECT value FROM system_state WHERE key='recovery_mode' FOR SHARE")).rows[0]?.value === true) throw new ForbiddenException('Kurtarma kopyasında dış erişim etkinleştirilemez.');
      return idempotent(c, `channel-runtime-authorize:${canonicalUuid(actor.id)}`, key, input, async () => {
        await c.query("SELECT pg_advisory_xact_lock(hashtextextended('channel-runtime-policy',0))");
        const row = (await c.query("SELECT version FROM integration_runtime_settings WHERE provider='trendyol' FOR UPDATE")).rows[0];
        if ((row?.version ?? 0) !== input.version) throw new ConflictException('Kanal erişim ayarları değişti; yeniden gözden geçirin.');
        const secret = (await c.query("SELECT key_id IS NOT NULL AS configured FROM integration_secret_vault WHERE provider='trendyol' AND company_id=$1 AND environment=$2 AND seller_id=$3", [this.identity.companyId, this.identity.environment, this.identity.sellerId])).rows[0];
        if ((input.readsEnabled || input.writesEnabled || input.ordersEnabled) && !secret?.configured) throw new ConflictException('Önce güvenli ekranda gerçek kanal anahtarlarını kaydedin.');
        if (input.ordersEnabled) {
          if (input.cutoverAt === undefined || input.cutoverAt > Date.now()) throw new ConflictException('Doğrulanmış açılış stok kesim zamanı gerekli.');
          const cutoffKey = `trendyol_order_cutover:${this.identity.sellerId}`;
          const prior = (await c.query('SELECT value FROM system_state WHERE key=$1 FOR UPDATE', [cutoffKey])).rows[0];
          if (prior && prior.value !== input.cutoverAt) throw new ConflictException('Mevcut açılış kesimi değiştirilemez; geçmiş sipariş ve stok uzlaştırması gerekir.');
          if (!prior) await c.query('INSERT INTO system_state(key,value) VALUES($1,$2)', [cutoffKey, JSON.stringify(input.cutoverAt)]);
        }
        const version = input.version + 1;
        await c.query(`INSERT INTO integration_runtime_settings(provider,company_id,environment,seller_id,version,reads_enabled,writes_enabled,orders_enabled,paused,authorized_by)
          VALUES('trendyol',$1,$2,$3,$4,$5,$6,$7,false,$8) ON CONFLICT(provider) DO UPDATE SET version=EXCLUDED.version,reads_enabled=EXCLUDED.reads_enabled,
          writes_enabled=EXCLUDED.writes_enabled,orders_enabled=EXCLUDED.orders_enabled,paused=false,authorized_by=EXCLUDED.authorized_by,updated_at=now()`,
        [this.identity.companyId, this.identity.environment, this.identity.sellerId, version, input.readsEnabled, input.writesEnabled, input.ordersEnabled, actor.id]);
        await audit(c, actor.id, 'integration.runtime.authorize', this.identity.companyId, { environment: this.identity.environment, sellerId: this.identity.sellerId, version,
          readsEnabled: input.readsEnabled, writesEnabled: input.writesEnabled, ordersEnabled: input.ordersEnabled, cutoverAt: input.cutoverAt ?? null });
        return { version, authorized: true, paused: false, providerContacted: false };
      });
    });
  }
  async pause(paused: boolean, actor: Actor, key: string | undefined) {
    z.boolean().parse(paused); await assertIntegration(this.db, this.identity);
    return this.db.tx(async c => {
      await this.admin(c, actor);
      return idempotent(c, `channel-runtime-pause:${canonicalUuid(actor.id)}`, key, { paused }, async () => {
        if(!paused){const prior=(await c.query("SELECT writes_enabled,orders_enabled FROM integration_runtime_settings WHERE provider='trendyol' FOR UPDATE")).rows[0];if(prior?.writes_enabled)await requireCapability(c,actor,'channel.publish',{lock:true});if(prior?.orders_enabled)await requireCapability(c,actor,'stock.adjust',{lock:true});}
        const result = await c.query("UPDATE integration_runtime_settings SET paused=$1,version=version+1,updated_at=now() WHERE provider='trendyol' RETURNING version", [paused]);
        if (!result.rowCount) throw new ConflictException('Etkinleştirilmiş kanal erişimi yok.');
        await audit(c, actor.id, paused ? 'integration.runtime.pause' : 'integration.runtime.resume', this.identity.companyId, { version: result.rows[0].version });
        return { paused, version: result.rows[0].version, providerContacted: false, recordsDeleted: false };
      });
    });
  }
  close() { this.closed = true; }
}

/** Authenticated V2 reads reuse the scoped vault capability, never an unauthenticated default fetch. */
export class RuntimeApprovedV2Adapter implements ApprovedReadPort {
  readonly identity: Readonly<IntegrationIdentity>;
  readonly rules: CategoryDimensions[];
  constructor(private readonly runtime: ChannelRuntimePort, rules: CategoryDimensions[] = []) { this.identity = runtime.identity; this.rules = rules.map(v => ({ ...v })); }
  async available() { return (await this.runtime.status()).readsEnabled; }
  async read(raw: ReadPageInput, signal: AbortSignal) {
    const input = readPageInput.parse(raw); signal.throwIfAborted();
    const result = await this.runtime.withClient('read', client => client.getApprovedProducts({ size: input.size,
      ...(input.nextPageToken ? { nextPageToken: input.nextPageToken } : { page: input.page }) }));
    signal.throwIfAborted(); return result;
  }
}
