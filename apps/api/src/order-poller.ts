import { z } from 'zod';
import { Db } from './db.js';
import { settings } from './config.js';
import { OrderService } from './orders.js';
import { TrendyolClient, TrendyolError } from './channels/index.js';
import { DatabaseTrendyolQuota } from './sync.js';
import { createHash } from 'node:crypto';
import type { OrderStreamPage, OrderStreamQuery, TrendyolEnvironment } from './channels/index.js';
import { assertIntegration, configuredIntegration, IntegrationOwnershipError } from './company-integration.js';
import type { ChannelRuntimePort } from './channel-runtime-port.js';

const DAY = 86400000;
const OVERLAP = 5000;
const PAGE_INTERVAL = 5000;
const time = z.number().int().nonnegative().max(8640000000000000);
const windowSchema = z.object({ start: time, end: time, cursor: z.string().max(20000).nullable(), cursorHashes: z.array(z.string().length(64)).max(10000), pages: z.number().int().min(0).max(10000) });
const stateSchema = z.object({ version: z.number().int().nonnegative(), baselineAt: time, completedThrough: time, window: windowSchema.nullable(), nextAttemptAt: time, failures: z.number().int().nonnegative(), lastError: z.string().max(500).nullable() });
export type OrderPollState = z.infer<typeof stateSchema>;
type ReadClient = { getOrdersStream(query: OrderStreamQuery): Promise<OrderStreamPage> };
export interface PollerOptions {
  managedOnly?:boolean;
  runtime?: ChannelRuntimePort;
  clientFactory?: (environment: TrendyolEnvironment, sellerId: string) => ReadClient;
  orders?: Pick<OrderService, 'ingestProvider'>;
  now?: () => number;
}
export interface PollTick { status: string; processed: number; quarantined: number; completedThrough?: number; reason?: string }

export function historyFloor(now: number) {
  const current = new Date(now);
  const first = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() - 3, 1, current.getUTCHours(), current.getUTCMinutes(), current.getUTCSeconds(), current.getUTCMilliseconds()));
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(current.getUTCDate(), lastDay));
  return first.getTime();
}

export function nextOrderWindow(completedThrough: number, cutoff: number, now: number) {
  const start = Math.max(cutoff, completedThrough - OVERLAP);
  if (start < historyFloor(now)) return { status: 'history_gap' as const, window: null };
  const end = Math.min(now - PAGE_INTERVAL, start + 14 * DAY);
  if (end <= start || end <= completedThrough) return { status: 'waiting' as const, window: null };
  return { status: 'ready' as const, window: { start, end, cursor: null, cursorHashes: [], pages: 0 } };
}

export function advanceOrderPage(state: OrderPollState, page: OrderStreamPage, now: number): OrderPollState {
  if (!state.window) throw new Error('Sipariş tarama aralığı yok.');
  if (!Array.isArray(page.content) || typeof page.hasMore !== 'boolean' || page.content.length > 200) throw new Error('Sipariş sayfa sözleşmesi geçersiz.');
  if (page.hasMore) {
    if (!page.nextCursor || page.nextCursor.length > 20000) throw new Error('Sipariş devam anahtarı eksik.');
    const fingerprint = createHash('sha256').update(page.nextCursor).digest('hex');
    if (state.window.cursorHashes.includes(fingerprint) || state.window.pages >= 9999) throw new Error('Sipariş akışı ilerlemiyor.');
    return { ...state, version: state.version + 1, failures: 0, lastError: null, nextAttemptAt: now + PAGE_INTERVAL, window: { ...state.window, cursor: page.nextCursor, cursorHashes: [...state.window.cursorHashes, fingerprint], pages: state.window.pages + 1 } };
  }
  return { version: state.version + 1, baselineAt: state.baselineAt, completedThrough: state.window.end, window: null, nextAttemptAt: now + PAGE_INTERVAL, failures: 0, lastError: null };
}

const gate = () => ({
  enabled: !settings.closedPreview && process.env.TRENDYOL_ORDER_INGEST_ENABLED === 'true',
  environment: process.env.TRENDYOL_ENVIRONMENT === 'production' ? 'production' as const : 'stage' as const,
  sellerId: process.env.TRENDYOL_SELLER_ID ?? '',
  configured: !settings.localProfileFile && Boolean(process.env.TRENDYOL_SELLER_ID && process.env.TRENDYOL_API_KEY && process.env.TRENDYOL_API_SECRET),
});

/** Read-only network integration. Applying confirmed order facts locally requires explicit enablement and a cutover. */
export class OrderPoller {
  private readonly orders: Pick<OrderService, 'ingestProvider'>;
  private readonly now: () => number;
  constructor(private readonly db: Db, private readonly options: PollerOptions = {}) {
    this.orders = options.orders ?? new OrderService(db);
    this.now = options.now ?? Date.now;
  }

  private async configuration() {
    if (!this.options.runtime) return gate();
    const state = await this.options.runtime.status();
    return { enabled: this.options.managedOnly?state.managedOrdersEnabled===true:state.ordersEnabled, configured: state.credentialsConfigured, environment: state.environment, sellerId: state.sellerId };
  }
  private async cutoff(db:Pick<Db,'query'>,sellerId:string){
    if(!this.options.managedOnly)return(await db.query('SELECT value FROM system_state WHERE key=$1',[`trendyol_order_cutover:${sellerId}`])).rows[0]?.value;
    const row=(await db.query('SELECT floor(extract(epoch FROM min(provider_created_at))*1000)::text AS value FROM managed_products WHERE seller_id=$1 AND provider_created_at IS NOT NULL',[sellerId])).rows[0];return row?.value===null||row?.value===undefined?null:Number(row.value);
  }

  async status() {
    const configuration = await this.configuration();
    const keys = [`trendyol_order_cutover:${configuration.sellerId}`, `${this.options.managedOnly?'trendyol_managed_order_poll':'trendyol_order_poll'}:${configuration.environment}:${configuration.sellerId}`, this.options.managedOnly?'trendyol_managed_order_account_lock':'trendyol_order_account_lock'];
    const rows = (await this.db.query('SELECT key,value FROM system_state WHERE key=ANY($1::text[])', [keys])).rows;
    const values = new Map(rows.map(row => [row.key, row.value]));
    const cutoff = this.options.managedOnly?await this.cutoff(this.db,configuration.sellerId):values.get(keys[0]!);
    const state = stateSchema.safeParse(values.get(keys[1]!));
    const account = values.get(keys[2]!);
    let bound = false;
    if (configuration.configured) {
      try { await assertIntegration(this.db,this.options.runtime?.identity ?? configuredIntegration(configuration.sellerId,configuration.environment)); bound=true; }
      catch (error) { if (!(error instanceof IntegrationOwnershipError)) throw error; }
    }
    return { enabled: configuration.enabled, credentialsConfigured: configuration.configured, environment: configuration.environment,
      baselineConfigured: time.safeParse(cutoff).success && cutoff <= this.now(), accountMatches: bound && (!account || account.environment === configuration.environment && account.sellerId === configuration.sellerId),
      completedThrough: state.success ? state.data.completedThrough : null, lastError: state.success ? state.data.lastError : values.has(keys[1]!) ? 'Kaydedilmiş sipariş ilerlemesi geçersiz; veri ve açılış kesimi uzlaştırılmalı.' : null,
      pendingWindow: state.success ? state.data.window !== null : false };
  }

  async tick(): Promise<PollTick> {
    const empty = { processed: 0, quarantined: 0 };
    if (settings.closedPreview) return { status: 'closed_preview', ...empty };
    const configuration = await this.configuration();
    if (!configuration.enabled) return { status: 'disabled', ...empty };
    if (!configuration.configured) return { status: 'not_configured', ...empty };
    if (process.env.NODE_ENV === 'production' && configuration.environment !== 'production') return { status: 'environment_mismatch', reason: 'Üretim kataloğuna test ortamı siparişleri uygulanamaz.', ...empty };
    try { await assertIntegration(this.db,this.options.runtime?.identity ?? configuredIntegration(configuration.sellerId,configuration.environment)); }
    catch (error) {
      if (error instanceof IntegrationOwnershipError) return {status:'environment_mismatch',reason:error.message,...empty};
      throw error;
    }
    const connection = await this.db.connect();
    let locked = false;
    let destroyed = false;
    const stateKey = `${this.options.managedOnly?'trendyol_managed_order_poll':'trendyol_order_poll'}:${configuration.environment}:${configuration.sellerId}`;
    let state: OrderPollState | null = null;
    let processed = 0;
    let quarantined = 0;
    try {
      locked = (await connection.query("SELECT pg_try_advisory_lock(hashtextextended('zentra-order-poller',0)) AS locked")).rows[0].locked;
      if (!locked) return { status: 'busy', ...empty };
      const recovery = (await connection.query("SELECT value FROM system_state WHERE key='recovery_mode'")).rows[0]?.value;
      if (recovery === true) return { status: 'recovery_mode', ...empty };
      const baseline = await this.cutoff(connection,configuration.sellerId);
      const cutoff = time.safeParse(baseline);
      if (!cutoff.success) return { status: 'baseline_required', ...empty };
      const now = this.now();
      if (cutoff.data > now) return { status: 'baseline_invalid', ...empty };
      const desiredAccount = { environment: configuration.environment, sellerId: configuration.sellerId };
      const accountKey=this.options.managedOnly?'trendyol_managed_order_account_lock':'trendyol_order_account_lock';
      await connection.query('INSERT INTO system_state(key,value) VALUES($1,$2) ON CONFLICT(key) DO NOTHING', [accountKey,JSON.stringify(desiredAccount)]);
      const account = (await connection.query('SELECT value FROM system_state WHERE key=$1',[accountKey])).rows[0].value;
      if (account.environment !== desiredAccount.environment || account.sellerId !== desiredAccount.sellerId) return { status: 'environment_mismatch', reason: 'Bu katalog başka Trendyol hesap veya ortamına bağlı. Ayrı veritabanı kullanın.', ...empty };
      const old = (await connection.query('SELECT value FROM system_state WHERE key=$1', [stateKey])).rows[0];
      state = old ? stateSchema.parse(old.value) : { version: 0, baselineAt: cutoff.data, completedThrough: cutoff.data, window: null, nextAttemptAt: 0, failures: 0, lastError: null };
      if (state.baselineAt !== cutoff.data) return { status: 'baseline_changed', reason: 'Açılış kesim zamanı değişmiş; kayıtlı ilerleme yeniden uzlaştırılmalı.', ...empty };
      if (state.nextAttemptAt > now) return { status: 'waiting', ...empty, completedThrough: state.completedThrough };
      if (!state.window) {
        const next = nextOrderWindow(state.completedThrough, cutoff.data, now);
        if (!next.window) {
          if (next.status === 'history_gap') {
            state = { ...state, version: state.version + 1, lastError: 'Son doğrulanmış sipariş zamanı erişilebilir üç aylık geçmişin dışında. Açılış bakiyesi ve eksik dönem uzlaştırılmalı.', nextAttemptAt: now + 300000 };
            await connection.query('INSERT INTO system_state(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value', [stateKey, JSON.stringify(state)]);
          }
          return { status: next.status, ...empty, completedThrough: state.completedThrough };
        }
        state = { ...state, version: state.version + 1, window: next.window };
        await connection.query('INSERT INTO system_state(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value', [stateKey, JSON.stringify(state)]);
      }
      if (state.window!.start < historyFloor(now) || state.window!.end - state.window!.start > 14 * DAY || state.window!.start < cutoff.data) {
        throw new Error('Kaydedilmiş tarama aralığı yeniden uzlaştırılmalı.');
      }
      const window = state.window!;
      const query = { lastModifiedStartDate: window.start, lastModifiedEndDate: window.end, size: 200, ...(window.cursor ? { nextCursor: window.cursor } : {}) };
      let page: OrderStreamPage;
      if (this.options.runtime&&this.options.managedOnly){if(!this.options.runtime.withManagedClient)return{status:'disabled',...empty};page=await this.options.runtime.withManagedClient('orders',{operations:[],barcodes:[]},client=>client.getOrdersStream(query));}
      else if (this.options.runtime) page = await this.options.runtime.withClient('orders', client => client.getOrdersStream(query));
      else {
        const factory = this.options.clientFactory ?? ((environment: TrendyolEnvironment, sellerId: string) => new TrendyolClient({ sellerId, environment,
          key: process.env.TRENDYOL_API_KEY!, secret: process.env.TRENDYOL_API_SECRET!, writesEnabled: false, timeoutMs: 15000, quotaGate: new DatabaseTrendyolQuota(this.db, environment) }));
        const client = factory(configuration.environment, configuration.sellerId);
        try { page = await client.getOrdersStream(query); } finally { if ('destroy' in client && typeof client.destroy === 'function') client.destroy(); }
      }
      // Validate progress before applying data, but persist progress only after every order is durable.
      const advanced = advanceOrderPage(state, page, this.now());
      for (const payload of page.content) {
        const result = await this.orders.ingestProvider(payload, configuration.sellerId);
        processed++;
        if (result.status === 'quarantined') quarantined++;
      }
      const saved = await connection.query('UPDATE system_state SET value=$2 WHERE key=$1 AND value=$3::jsonb', [stateKey, JSON.stringify(advanced), JSON.stringify(state)]);
      if (saved.rowCount !== 1) return { status: 'busy', processed, quarantined };
      return { status: advanced.window ? 'page_processed' : 'window_completed', processed, quarantined, completedThrough: advanced.completedThrough };
    } catch (error) {
      if (state) {
        const explicitDelay = error instanceof TrendyolError && Number.isFinite(error.retryAfterMs) ? Math.max(0, error.retryAfterMs!) : 0;
        const failed: OrderPollState = { ...state, version: state.version + 1, failures: state.failures + 1,
          nextAttemptAt: this.now() + Math.max(explicitDelay, Math.min(300000, 5000 * 2 ** Math.min(6, state.failures))),
          lastError: 'Sipariş sayfası tamamlanamadı. İlerleme işaretçisi korunuyor; bağlantı, yetki ve veri sözleşmesini kontrol edin.' };
        await connection.query('UPDATE system_state SET value=$2 WHERE key=$1 AND value=$3::jsonb', [stateKey, JSON.stringify(failed), JSON.stringify(state)]).catch(() => undefined);
      }
      return { status: 'failed', processed, quarantined, reason: 'Sipariş sayfası doğrulanamadı; tamamlanma işaretçisi ilerletilmedi.' };
    } finally {
      if (locked) {
        try { await connection.query("SELECT pg_advisory_unlock(hashtextextended('zentra-order-poller',0))"); }
        catch { destroyed = true; }
      }
      connection.release(destroyed);
    }
  }
}
