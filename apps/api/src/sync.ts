import {assertCreateIdentitiesAbsent} from './channels/create-absence.js';
import {confirmCurrentBrand,selectedBrand} from './channels/brand-identity.js';
import { trendyolWirePrices } from './channel-prices.js';
import { Injectable, Inject, Optional, NotFoundException, ConflictException, ForbiddenException } from '@nestjs/common';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { Db, audit, hash, idempotent, canonicalUuid, type Tx } from './db.js';
import { settings } from './config.js';
import type { Actor } from './auth.js';
import { summarizeJobBatch } from './sync-job-summary.js';
import { TrendyolClient, TrendyolError, AmbiguousWriteError, TrendyolValidationError, asObject, mapCreateProduct, validateCreateProducts } from './channels/index.js';
import type { BatchResult, CreateProductInput, CreateReferenceData, TrendyolSettings, ApprovedContentUpdate, ApprovedContentObservation } from './channels/index.js';
import {approvedContents,contentMatches,validateContentUpdates} from './channels/content.js';
import {readFreshTaxonomyReferences} from './trendyol-product-fields.js';
import { assertIntegration, configuredIntegration, IntegrationOwnershipError } from './company-integration.js';
import { DatabaseTrendyolQuota } from './channels/database-quota.js';
export { DatabaseTrendyolQuota } from './channels/database-quota.js';
import { CHANNEL_RUNTIME_PORT, type ChannelRuntimePort } from './channel-runtime-port.js';
import { issue, movement, type Balance } from './inventory.js';
import { expectedStockAfterSales, intendedChannelStock, remoteStock, stockSnapshotSchema } from './channel-stock-plan.js';
import { requireCapability } from './permissions.js';
import {WEBSITE_PUBLICATION_PORT,type WebsitePublicationPort} from './website-publication-worker.js';
import {resolvePublishedChannelImages} from './channel-public-media.js';
import {managedChannelMode} from './managed-channel-policy.js';

type Job = {
  id: string; channel:string; kind: string; product_id: string | null; variant_id: string | null;
  target_version: number; status: string; phase: string; lease_token: string;
  payload: Record<string, unknown>; dispatch_payload: { operation: string; items: Record<string, unknown>[]; stock?: StockSnapshot } | null;
  dispatch_token: string | null; batch_id: string | null; batch_received_at: Date | null;
  dispatched_at: Date | null; result: BatchResult | null; attempts: number;
};
type StockSnapshot = { heldAllocation: number; targetAllocation: number; awaiting: number; balanceVersion: number; zeroSafety?: boolean };
type Plan = { operation: 'price' | 'archive' | 'create' | 'stock' | 'content'; items: Record<string, unknown>[]; references?: CreateReferenceData; stock?: StockSnapshot; version: number };
type ClientFactory = (configuration: TrendyolSettings) => TrendyolClient;

const gate = () => {
  const environment = process.env.TRENDYOL_ENVIRONMENT === 'production' ? 'production' as const : 'stage' as const;
  const credentialsConfigured = !settings.localProfileFile && Boolean(process.env.TRENDYOL_SELLER_ID && process.env.TRENDYOL_API_KEY && process.env.TRENDYOL_API_SECRET);
  const productionConfirmed = process.env.TRENDYOL_PROVIDER_CONFIRMED === 'true';
  const writesEnabled = !settings.closedPreview && process.env.TRENDYOL_WRITES_ENABLED === 'true' && (environment === 'stage' || (
    process.env.TRENDYOL_PRODUCTION_WRITES_ENABLED === 'true' && productionConfirmed
  ));
  return { environment, sellerId: process.env.TRENDYOL_SELLER_ID ?? '', credentialsConfigured, productionConfirmed, writesEnabled };
};

@Injectable()
export class SyncService {
  private readonly makeClient: ClientFactory;
  constructor(@Inject(Db) private readonly db: Db, @Optional() @Inject('TRENDYOL_CLIENT_FACTORY') factory?: ClientFactory,
    @Optional() @Inject(CHANNEL_RUNTIME_PORT) private readonly runtime?: ChannelRuntimePort,
    @Optional() @Inject(WEBSITE_PUBLICATION_PORT) private readonly website?:WebsitePublicationPort) {
    this.makeClient = factory ?? (configuration => new TrendyolClient(configuration));
  }

  private async configuration() { return this.runtime ? this.runtime.status() : gate(); }

  async jobs() {
    const rows = (await this.db.query('SELECT id,channel,kind,product_id,variant_id,status,phase,attempts,target_version,batch_id,last_error,next_attempt_at,created_at,updated_at,result,dispatch_token FROM sync_jobs ORDER BY created_at DESC LIMIT 300')).rows;
    return { items: rows.map((r) => { const summary = summarizeJobBatch(r.result, r.batch_id, r.status); return { id: r.id, kind: r.kind, channel: r.channel, productId: r.product_id, variantId: r.variant_id, status: r.status,
      phase: r.phase, attempts: r.attempts, targetVersion: r.target_version, batchId: r.batch_id, lastError: r.last_error,
      nextAttemptAt: r.next_attempt_at, createdAt: r.created_at, updatedAt: r.updated_at,
      canRetry: r.channel==='trendyol'&&(['blocked','failed','partial_failed','safety_stopped'].includes(r.status) || r.status === 'manual_review' && ['allocation_increase','allocation_reduce','stock_reconcile'].includes(r.kind) && !r.dispatch_token && !r.batch_id),
      canCancel: r.channel==='trendyol'&&!r.dispatch_token && !r.batch_id && ['pending','retrying','blocked','failed','manual_review'].includes(r.status),
      ...(summary ? { batchSummary: summary } : {}) }; }) };
  }

  async status() {
    const state = await this.configuration();
    let accountBound=false;
    if(state.credentialsConfigured) {
      try {await assertIntegration(this.db,this.runtime?.identity ?? configuredIntegration(state.sellerId,state.environment));accountBound=true;}
      catch(error){if(!(error instanceof IntegrationOwnershipError))throw error;}
    }
    const counts = (await this.db.query('SELECT status,count(*)::int AS count FROM sync_jobs GROUP BY status')).rows;
    const heartbeat = (await this.db.query("SELECT value FROM system_state WHERE key='worker_heartbeat'")).rows[0]?.value ?? null;
    const paused = (await this.db.query("SELECT value FROM system_state WHERE key='trendyol_sync_paused'")).rows[0]?.value === true || Boolean('paused' in state && state.paused);
    const lastSuccess = (await this.db.query("SELECT max(finished_at) AS at FROM sync_jobs WHERE channel='trendyol' AND status='succeeded'")).rows[0]?.at ?? null;
    return { ...state, paused, lastSuccess, accountBound, writesEnabled:accountBound && state.writesEnabled && !paused,
      mode: !state.credentialsConfigured ? 'not_connected' : !accountBound ? 'blocked' : state.writesEnabled && !paused ? 'enabled' : 'read_only',
      heartbeat, counts: Object.fromEntries(counts.map((r) => [r.status, r.count])) };
  }

  async retry(id: string, actor: Actor) {
    return this.db.tx(c => this.retryUsing(c, id, actor));
  }

  private async retryUsing(c: Tx, id: string, actor: Actor) {
      await this.activeAdmin(c,actor);
      const job = (await c.query('SELECT * FROM sync_jobs WHERE id=$1 FOR UPDATE', [id])).rows[0] as Job | undefined;
      if (!job) throw new NotFoundException('İş bulunamadı.');
      if(job.channel!=='trendyol')throw new ConflictException('Site yayın işi kendi sabit içerik uzlaştırmasıyla yönetilir; genel kanal tekrarı yapılamaz.');
      if(job.status==='safety_stopped'&&job.dispatch_payload?.stock?.zeroSafety===true){await c.query("UPDATE sync_jobs SET status='verifying',phase='verify',lease_token=NULL,lease_until=NULL,next_attempt_at=now(),updated_at=now() WHERE id=$1",[id]);await audit(c,actor.id,'sync.safety_readback',id);return{ok:true,state:'verifying'};}
      const unsentAllocation = job.status === 'manual_review' && ['allocation_increase','allocation_reduce','stock_reconcile'].includes(job.kind) && !job.dispatch_token && !job.batch_id;
      if (['unknown', 'processing', 'dispatching', 'polling', 'verifying'].includes(job.status) || job.status === 'manual_review' && !unsentAllocation) {
        throw new ConflictException('Belirsiz veya sürmekte olan işlem körlemesine tekrarlanamaz; uzlaştırma gerekir.');
      }
      if (!['blocked', 'failed', 'partial_failed'].includes(job.status) && !unsentAllocation) throw new ConflictException('Bu iş tekrar denenebilir durumda değil.');
      if (job.batch_id && (job.phase === 'verify' || (job.phase === 'poll' && !job.result?.terminal))) {
        const state = job.phase === 'poll' ? 'polling' : 'verifying';
        await c.query('UPDATE sync_jobs SET status=$2,lease_token=NULL,lease_until=NULL,next_attempt_at=now(),finished_at=NULL,last_error=NULL,updated_at=now() WHERE id=$1', [id, state]);
        await audit(c, actor.id, 'sync.resume_read', id);
        return { ok: true, state };
      }
      if (job.dispatch_token && (!job.result?.terminal || !['FAILED', 'PARTIALLY_FAILED'].includes(job.result.state))) {
        const dispatch = (await c.query('SELECT status FROM sync_dispatches WHERE id=$1', [job.dispatch_token])).rows[0];
        if (dispatch?.status !== 'rejected') throw new ConflictException('Dış isteğin sonucu kesinleşmeden yeniden gönderilemez.');
      }
      await c.query(`UPDATE sync_jobs SET status='pending',phase='prepare',lease_token=NULL,lease_until=NULL,batch_id=NULL,batch_received_at=NULL,
        dispatch_token=NULL,dispatch_payload=NULL,dispatched_at=NULL,result=NULL,finished_at=NULL,last_error=NULL,next_attempt_at=now(),updated_at=now() WHERE id=$1`, [id]);
      await audit(c, actor.id, 'sync.retry', id);
      return { ok: true, state: 'pending' };
  }

  private async activeAdmin(c: Tx, actor: Actor) {
    if (actor.role !== 'admin') throw new ForbiddenException('Yönetici yetkisi gerekli.');
    const current = (await c.query('SELECT role,active FROM users WHERE id=$1 FOR SHARE', [actor.id])).rows[0];
    if (!current?.active || current.role !== 'admin') throw new ForbiddenException('Güncel yönetici yetkisi gerekli.');
    await requireCapability(c,actor,'channel.publish',{lock:true});
  }

  async batch(raw: unknown, action: 'retry' | 'cancel', actor: Actor, key: string | undefined) {
    const input = z.object({ ids: z.array(z.string().uuid().transform(canonicalUuid)).min(1).max(500).refine(ids => new Set(ids).size === ids.length) }).strict().parse(raw);
    return this.db.tx(async c => {
      await this.activeAdmin(c, actor);
      return idempotent(c, `sync-batch-${action}:${canonicalUuid(actor.id)}`, key, input, async () => {
        const items: { id: string; status: string; allocationHeld?: boolean }[] = [];
        for (const id of [...input.ids].sort()) {
          if (action === 'retry') {
            try { const result = await this.retryUsing(c, id, actor); items.push({ id, status: result.state }); }
            catch (error) { if (!(error instanceof ConflictException) && !(error instanceof NotFoundException)) throw error; items.push({ id, status: 'not_retryable' }); }
          } else {
            const row = (await c.query('SELECT channel,kind,status,dispatch_token,batch_id FROM sync_jobs WHERE id=$1 FOR UPDATE', [id])).rows[0];
            if (!row || row.channel!=='trendyol' || row.dispatch_token || row.batch_id || !['pending','retrying','blocked','failed','manual_review'].includes(row.status)) { items.push({ id, status: 'not_cancellable' }); continue; }
            await c.query("UPDATE sync_jobs SET status='cancelled',lease_token=NULL,lease_until=NULL,finished_at=now(),last_error='Henüz gönderilmemiş işlem kullanıcı tarafından durduruldu; kayıtlar silinmedi.',updated_at=now() WHERE id=$1", [id]);
            const allocationHeld = row.kind === 'allocation_increase';
            await audit(c, actor.id, 'sync.cancel', id, { allocationHeld });
            items.push({ id, status: 'cancelled', ...(allocationHeld ? { allocationHeld: true } : {}) });
          }
        }
        return { action, requested: input.ids.length, accepted: items.filter(v => !v.status.startsWith('not_')).length, rejected: items.filter(v => v.status.startsWith('not_')).length, items, providerContacted: false, recordsDeleted: false };
      });
    });
  }

  async pause(paused: boolean, actor: Actor, key: string | undefined) {
    z.boolean().parse(paused);
    return this.db.tx(async c => {
      await this.activeAdmin(c, actor);
      return idempotent(c, `sync-pause:${canonicalUuid(actor.id)}`, key, { paused }, async () => {
        await c.query("INSERT INTO system_state(key,value) VALUES('trendyol_sync_paused',$1) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [JSON.stringify(paused)]);
        await audit(c, actor.id, paused ? 'sync.pause' : 'sync.resume', (await this.db.companyProfile()).id, { paused });
        return { paused, acceptedRequestsMayStillComplete: true, retainedReadbackContinues: true, recordsDeleted: false, providerContacted: false };
      });
    });
  }

  async tick(): Promise<{ processed: number }> {
    // The new-product cohort has a separate outbox. Enabling it must not drain
    // historical publish, price, stock or archive jobs.
    const managedOnly=managedChannelMode();
    if (settings.closedPreview) return { processed: 0 };
    const initial = await this.configuration();
    if (this.runtime && (!('readsEnabled' in initial) || !initial.readsEnabled)) return { processed: 0 };
    const paused = (await this.db.query("SELECT value FROM system_state WHERE key='trendyol_sync_paused'")).rows[0]?.value === true;
    await this.db.query("INSERT INTO system_state(key,value) VALUES('worker_heartbeat',to_jsonb(now())) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value");
    if ((await this.db.query("SELECT value FROM system_state WHERE key='recovery_mode'")).rows[0]?.value === true) return { processed: 0 };
    const job = managedOnly?await this.claimManagedTaxonomy():await this.claim(paused);
    if (!job) return { processed: 0 };
    try {
      const state = await this.configuration();
      if (!state.credentialsConfigured) { await this.finish(job, 'blocked', 'Trendyol API bilgileri yapılandırılmadı.'); return { processed: 1 }; }
      // Capture the entire legacy configuration before any asynchronous account
      // guard. A later environment change must never substitute another key.
      const legacyConfiguration: TrendyolSettings | undefined = this.runtime ? undefined : { sellerId:state.sellerId,key:process.env.TRENDYOL_API_KEY ?? '',secret:process.env.TRENDYOL_API_SECRET ?? '',environment:state.environment,writesEnabled:state.writesEnabled,timeoutMs:15000,quotaGate:new DatabaseTrendyolQuota(this.db,state.environment) };
      const identity=this.runtime?.identity ?? configuredIntegration(state.sellerId,state.environment);
      await assertIntegration(this.db,identity);
      const readOnly = job.phase === 'poll' || job.phase === 'verify' || job.kind === 'taxonomy_refresh';
      if (!readOnly && !state.writesEnabled) { await this.finish(job, 'blocked', 'Bu ortamda dış kanal yazmaları kapalı.'); return { processed: 1 }; }
      const run = async (client: TrendyolClient) => {
        if (job.phase === 'poll') await this.poll(job, client);
        else if (job.phase === 'verify') await this.verify(job, client);
        else if (job.kind === 'taxonomy_refresh') await this.taxonomy(job, client);
        else { const plan = await this.prepare(job, client); if (plan) await this.dispatch(job, plan, client); }
      };
      if (this.runtime) await this.runtime.withClient(readOnly ? 'read' : 'write', run);
      else { const client = this.makeClient(legacyConfiguration!); try { await run(client); } finally { client.destroy?.(); } }
    } catch (error) { await this.handleError(job, error); }
    return { processed: 1 };
  }

  private async claim(readsOnly = false): Promise<Job | null> {
    return this.db.tx(async (c) => {
      // A crashed dispatcher may already have sent its request. Never turn that into an automatic retry.
      await c.query(`UPDATE sync_jobs SET status=CASE WHEN phase='verify' THEN 'verifying' WHEN batch_id IS NOT NULL THEN 'polling' WHEN dispatch_token IS NOT NULL THEN 'unknown' ELSE 'retrying' END,
        phase=CASE WHEN phase='verify' THEN 'verify' WHEN batch_id IS NOT NULL THEN 'poll' ELSE phase END,lease_token=NULL,lease_until=NULL,updated_at=now(),
        last_error=CASE WHEN batch_id IS NULL AND dispatch_token IS NOT NULL THEN 'İstek sırasında çalışan durdu; dış sonuç belirsiz, manuel uzlaştırma gerekli.' ELSE last_error END
        WHERE channel='trendyol' AND status IN ('processing','dispatching') AND lease_until<now()`);
      await c.query(`UPDATE sync_jobs old SET status='superseded',finished_at=now(),updated_at=now(),last_error='Daha güncel yerel istek bu işi değiştirdi.'
        WHERE old.channel='trendyol' AND old.status IN ('pending','retrying','blocked') AND old.dispatch_token IS NULL AND old.payload->>'safetyStop' IS DISTINCT FROM 'true' AND EXISTS (
          SELECT 1 FROM sync_jobs newer WHERE newer.channel=old.channel AND (newer.kind=old.kind OR newer.kind IN ('allocation_increase','allocation_reduce') AND old.kind IN ('allocation_increase','allocation_reduce')) AND newer.product_id IS NOT DISTINCT FROM old.product_id
          AND newer.variant_id IS NOT DISTINCT FROM old.variant_id AND newer.target_version>=old.target_version
          AND (old.kind<>'taxonomy_refresh' OR newer.payload=old.payload)
          AND (newer.created_at,newer.id)>(old.created_at,old.id) AND newer.status NOT IN ('superseded','failed'))`);
      const token = randomUUID();
      const result = await c.query(`WITH candidate AS (
        SELECT j.id FROM sync_jobs j WHERE j.channel='trendyol' AND j.status IN ('pending','retrying','polling','verifying') AND j.next_attempt_at<=now()
        AND ($2::boolean=false OR j.status IN ('polling','verifying'))
        AND (j.lease_until IS NULL OR j.lease_until<now()) AND NOT EXISTS (
          SELECT 1 FROM sync_jobs busy WHERE busy.channel=j.channel AND busy.id<>j.id AND busy.product_id=j.product_id
          AND (busy.status IN ('processing','dispatching','polling','verifying','unknown')
            OR (busy.status='manual_review' AND busy.dispatch_token IS NOT NULL)
            OR (busy.status='blocked' AND busy.dispatch_token IS NOT NULL AND NOT EXISTS (
              SELECT 1 FROM sync_dispatches evidence WHERE evidence.id=busy.dispatch_token AND evidence.status='rejected'))))
        ORDER BY CASE WHEN j.payload->>'safetyStop'='true' THEN 0 WHEN j.kind='archive' THEN 1 WHEN j.kind='allocation_reduce' THEN 2 ELSE 3 END,j.created_at,j.id LIMIT 1 FOR UPDATE SKIP LOCKED)
        UPDATE sync_jobs j SET status='processing',lease_token=$1,lease_until=now()+interval '90 seconds',attempts=attempts+1,updated_at=now()
        FROM candidate WHERE j.id=candidate.id RETURNING j.*`, [token, readsOnly]);
      return result.rows[0] as Job | undefined ?? null;
    });
  }
  private async claimManagedTaxonomy():Promise<Job|null>{return this.db.tx(async c=>{
    await c.query("UPDATE sync_jobs SET status='retrying',lease_token=NULL,lease_until=NULL WHERE channel='trendyol' AND kind='taxonomy_refresh' AND payload->>'managedTaxonomy'='true' AND status='processing' AND lease_until<now() AND dispatch_token IS NULL");
    return(await c.query("WITH candidate AS (SELECT id FROM sync_jobs WHERE channel='trendyol' AND kind='taxonomy_refresh' AND payload->>'managedTaxonomy'='true' AND status IN ('pending','retrying') AND next_attempt_at<=now() AND dispatch_token IS NULL ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED) UPDATE sync_jobs j SET status='processing',lease_token=$1,lease_until=now()+interval '90 seconds',attempts=attempts+1,updated_at=now() FROM candidate WHERE j.id=candidate.id RETURNING j.*",[randomUUID()])).rows[0] as Job|undefined??null;
  });}

  private async fenced(c: Tx, job: Job): Promise<boolean> {
    return Boolean((await c.query('SELECT 1 FROM sync_jobs WHERE id=$1 AND lease_token=$2 AND lease_until>now() FOR UPDATE', [job.id, job.lease_token])).rowCount);
  }

  private async finish(job: Job, status: string, message: string | null, result?: unknown, delaySeconds = 0) {
    await this.db.tx(async (c) => {
      if (!await this.fenced(c, job)) return;
      const terminal = !['polling', 'verifying', 'retrying'].includes(status);
      await c.query(`UPDATE sync_jobs SET status=$3,last_error=$4,result=coalesce($5::jsonb,result),lease_token=NULL,lease_until=NULL,
        next_attempt_at=now()+$6*interval '1 second',finished_at=CASE WHEN $7 THEN now() ELSE NULL END,updated_at=now() WHERE id=$1 AND lease_token=$2`,
      [job.id, job.lease_token, status, message, result === undefined ? null : JSON.stringify(result), delaySeconds, terminal]);
      await c.query('INSERT INTO sync_attempts(id,job_id,status,detail) VALUES($1,$2,$3,$4)', [randomUUID(), job.id, status, JSON.stringify({ message })]);
    });
  }

  private async prepare(job: Job, client: TrendyolClient): Promise<Plan | null> {
    if (['allocation_increase', 'allocation_reduce', 'stock_reconcile'].includes(job.kind)) {
      return this.prepareStock(job, client);
    }
    const product = (await this.db.query('SELECT * FROM products WHERE id=$1', [job.product_id])).rows[0];
    if (!product) { await this.finish(job, 'blocked', 'İşin bağlı olduğu ürün bulunamadı.'); return null; }
    const variants = (await this.db.query(`SELECT v.*,b.allocated,b.suspended,l.mapping,l.observed_state FROM variants v
      JOIN inventory_balances b ON b.variant_id=v.id JOIN channel_listings l ON l.variant_id=v.id
      WHERE v.product_id=$1 AND ($2::uuid IS NULL OR v.id=$2) ORDER BY v.id`, [product.id, job.variant_id])).rows;
    if (variants.length === 0) { await this.finish(job, 'blocked', 'İş için varyant bulunamadı.'); return null; }
    if (job.kind !== 'archive' && (!product.trendyol_desired || product.status === 'archived')) {
      await this.finish(job, 'superseded', 'Ürünün güncel yayın tercihi bu isteği geçersiz kıldı.'); return null;
    }
    if (job.kind === 'archive' && product.trendyol_desired && product.status !== 'archived') {
      await this.finish(job, 'superseded', 'Daha yeni yayın tercihi arşiv isteğini geçersiz kıldı.'); return null;
    }
    if (job.kind === 'price') {
      const variant = variants[0]!;
      const remote = await client.getProduct(variant.barcode);
      if (remote.approved !== true) { await this.finish(job, 'blocked', 'Fiyat için onaylanmış dış ürün gerekli.'); return null; }
      return { operation: 'price', items: [{ barcode: variant.barcode, ...trendyolWirePrices(variant) }], version: variant.version };
    }
    if(job.kind==='content'){
      if(product.version!==job.target_version){await this.finish(job,'superseded','İçerik sürümü açık yayın incelemesinden sonra değişti. Güncel içeriği yeniden gözden geçirin; yeni içerik otomatik gönderilmedi.');return null;}
      const fields=job.payload.contentFields===undefined?['title','description','images']as const:z.array(z.enum(['title','description','images'])).min(1).max(3).refine(values=>new Set(values).size===values.length).parse(job.payload.contentFields);
      const owned=new Set(variants.map(v=>String(v.barcode))),observations=await this.readContents(job,client,variants.map(v=>({id:String(v.id),barcode:String(v.barcode)})));
      if(observations.length===0||variants.some(v=>!observations.some(row=>row.barcodes.includes(v.barcode)))){await this.finish(job,'blocked','İçerik güncellemesi için tüm varyantların onaylı dış içerik bağı doğrulanmalı; yeni ürün oluşturulmadı.');return null;}
      if(observations.some(row=>row.barcodes.some(barcode=>!owned.has(barcode)))){await this.finish(job,'manual_review','Dış içerik bu yerel ürün dışında varyantlar içeriyor. Başka ürünün içeriğini değiştirmemek için aktarım durduruldu.');return null;}
      const override=asObject(product.trendyol_override),resolvedImages=fields.includes('images')?await resolvePublishedChannelImages(this.db,Array.isArray(override.images)?override.images:product.images,this.website):null;
      const desired={...(fields.includes('title')?{title:typeof override.title==='string'?override.title:product.name}:{}),...(fields.includes('description')?{description:typeof override.description==='string'?override.description:product.description}:{}),...(resolvedImages?{images:resolvedImages.map(url=>({url}))}:{})};
      const items=observations.map(row=>({contentId:row.content.contentId,...desired}));validateContentUpdates(items);
      const changed=items.filter(item=>!contentMatches(observations.find(row=>row.content.contentId===item.contentId)!.content,item));
      if(!changed.length){await this.finish(job,'succeeded','İçerik güncel dış okumada zaten eşleşiyor; tekrar yazılmadı.');return null;}
      return{operation:'content',items:changed as unknown as Record<string,unknown>[],version:product.version};
    }
    if (job.kind === 'archive') {
      const items: Record<string, unknown>[] = [];
      for (const variant of variants) {
        const remote = await client.getProduct(variant.barcode);
        if (remote.archived !== true) items.push({ barcode: variant.barcode, archived: true });
      }
      if (items.length === 0) { await this.recordVerifiedArchive(job, variants.map((v) => v.id)); return null; }
      return { operation: 'archive', items, version: product.version };
    }
    if (job.kind === 'publish') {
      if (variants.some((v) => !Number.isSafeInteger(v.mapping?.categoryId) || !Number.isSafeInteger(v.mapping?.brandId) || !Array.isArray(v.mapping?.attributes))) {
        await this.finish(job, 'blocked', 'Trendyol kategori, marka ve varyant özellik eşlemeleri eksik.'); return null;
      }
      const references = await this.references(variants.map((v) => v.mapping));
      if (!references) { await this.finish(job, 'blocked', 'Güncel Trendyol kategori/marka/özellik önbelleği eksik; sözlükleri yenileyin.'); return null; }
      const brand=selectedBrand(product.brand,variants.map(v=>v.mapping.brandId),references.brands);
      await confirmCurrentBrand(client,brand);
      const items: CreateProductInput[] = [];
      const override = asObject(product.trendyol_override);
      let resolvedImages:string[]|undefined;
      for (const variant of variants) {
        try {
          const remote = await client.getProduct(variant.barcode);
          await this.observe(job, variant.id, remote.state.toLowerCase(), { contentId: remote.contentId, listingId: remote.listingId });
          if (remote.approved === true) continue;
          await this.finish(job, 'manual_review', 'Dış ürün zaten mevcut ve onay/arşiv kontrolü gerektiriyor; yeniden oluşturulmadı.'); return null;
        } catch (error) { if (!(error instanceof TrendyolError) || error.code !== 'NOT_FOUND') throw error; }
        resolvedImages??=await resolvePublishedChannelImages(this.db,Array.isArray(override.images)?override.images:product.images,this.website);
        items.push({ barcode: variant.barcode, productMainId: product.model_code, stockCode: variant.sku,
          title: typeof override.title === 'string' ? override.title : product.name, description: typeof override.description === 'string' ? override.description : product.description, brandId: variant.mapping.brandId, categoryId: variant.mapping.categoryId,
          origin: variant.origin, vatRate: variant.vat_rate, ...trendyolWirePrices(variant),
          images: resolvedImages.map(url=>({url})), attributes: variant.mapping.attributes,
          dimensionalWeight: variant.mapping.dimensionalWeight });
      }
      if (items.length === 0) { if(typeof client.getApprovedProducts==='function')await this.readContents(job,client,variants.map(v=>({id:String(v.id),barcode:String(v.barcode)})));await this.finish(job, 'manual_review', 'Ürün dış kanalda onaylı; satış ve kanal tahsisi ayrıca doğrulanmalı. Yayında kabul edilmedi.'); return null; }
      const issues = validateCreateProducts(items, references);
      if (issues.length) throw new TrendyolValidationError(issues);
      await assertCreateIdentitiesAbsent(client,product.model_code,items.map(item=>item.barcode));
      return { operation: 'create', items: items.map(mapCreateProduct), references, version: product.version };
    }
    await this.finish(job, 'blocked', 'Bu iş türü için güvenli kanal işlemi henüz tanımlanmadı.'); return null;
  }

  private async dispatch(job: Job, plan: Plan, client: TrendyolClient) {
    const dispatchToken = randomUUID();
    const payload = { operation: plan.operation, items: plan.items, ...(plan.stock ? { stock: plan.stock } : {}) };
    const ready = await this.db.tx(async (c) => {
      if ((await c.query("SELECT value FROM system_state WHERE key='recovery_mode' FOR SHARE")).rows[0]?.value === true) return false;
      const current = (await c.query('SELECT trendyol_desired,status,version FROM products WHERE id=$1 FOR SHARE', [job.product_id])).rows[0];
      if (!await this.fenced(c, job)) return false;
      if (!current || (!plan.stock?.zeroSafety && (plan.operation === 'archive' ? current.trendyol_desired && current.status !== 'archived' : !current.trendyol_desired || current.status === 'archived'))) return false;
      if (plan.operation === 'stock') {
        const balance = (await c.query('SELECT version,allocated,suspended FROM inventory_balances WHERE variant_id=$1 FOR UPDATE', [job.variant_id])).rows[0];
        const waiting = (await c.query('SELECT coalesce(sum(awaiting_quantity),0)::int AS quantity,coalesce(bool_or(needs_review),false) AS review FROM external_order_lines WHERE variant_id=$1', [job.variant_id])).rows[0];
        if (!plan.stock || !balance || !plan.stock.zeroSafety && (balance.version !== plan.version || balance.allocated !== plan.stock.heldAllocation || balance.suspended || waiting.review || waiting.quantity !== plan.stock.awaiting)) return false;
        if(plan.stock.zeroSafety&&plan.items.some(item=>item.quantity!==0))return false;
      } else if (plan.operation === 'price') {
        const variant = (await c.query('SELECT version FROM variants WHERE id=$1 FOR SHARE', [job.variant_id])).rows[0];
        if (!variant || variant.version !== plan.version) return false;
      } else if (current.version !== plan.version) return false;
      await c.query('INSERT INTO sync_dispatches(id,job_id,lease_token,operation,request_hash,payload) VALUES($1,$2,$3,$4,$5,$6)',
        [dispatchToken, job.id, job.lease_token, plan.operation, hash(JSON.stringify(payload)), JSON.stringify(payload)]);
      await c.query(`UPDATE sync_jobs SET status='dispatching',phase='dispatch',dispatch_token=$3,dispatch_payload=$4,dispatched_at=now(),target_version=$5,updated_at=now()
        WHERE id=$1 AND lease_token=$2`, [job.id, job.lease_token, dispatchToken, JSON.stringify(payload), plan.version]);
      return true;
    });
    if (!ready) { await this.finish(job, 'retrying', 'Gönderim öncesinde yerel veri değişti; güncel sürüm hazırlanacak.', undefined, 2); return; }
    job.dispatch_token = dispatchToken; job.dispatch_payload = payload;
    let accepted: { batchRequestId: string };
    if (plan.operation === 'price') accepted = await client.updatePrices(plan.items as never);
    else if (plan.operation === 'stock') accepted = await client.updateInventory(plan.items as never);
    else if (plan.operation === 'archive') accepted = await client.archiveProducts(plan.items as never);
    else if(plan.operation==='content') accepted=await client.updateApprovedContent(plan.items as unknown as ApprovedContentUpdate[]);
    else accepted = await client.createProducts(plan.items as unknown as CreateProductInput[], plan.references!);
    await this.db.tx(async (c) => {
      // Preserve late provider evidence even if this worker lost its lease; it cannot advance the job or stock.
      await c.query("UPDATE sync_dispatches SET status='accepted',batch_id=$2,updated_at=now() WHERE id=$1", [dispatchToken, accepted.batchRequestId]);
      if (!await this.fenced(c, job)) return;
      await c.query(`UPDATE sync_jobs SET batch_id=$3,batch_received_at=now(),status='polling',phase='poll',lease_token=NULL,lease_until=NULL,
        next_attempt_at=now()+interval '5 seconds',last_error=NULL,updated_at=now() WHERE id=$1 AND lease_token=$2 AND dispatch_token=$4`,
      [job.id, job.lease_token, accepted.batchRequestId, dispatchToken]);
    });
  }

  private async orderBoundary(variantId: string, after = 0): Promise<'ready' | 'waiting' | 'required' | 'review'> {
    const state = await this.configuration();
    const enabled = this.runtime ? 'ordersEnabled' in state && state.ordersEnabled : process.env.TRENDYOL_ORDER_INGEST_ENABLED === 'true';
    if (!enabled) return 'required';
    const progress = (await this.db.query('SELECT value FROM system_state WHERE key=$1', [`trendyol_order_poll:${state.environment}:${state.sellerId}`])).rows[0]?.value;
    const cutoff = (await this.db.query('SELECT value FROM system_state WHERE key=$1', [`trendyol_order_cutover:${state.sellerId}`])).rows[0]?.value;
    if (!Number.isSafeInteger(cutoff) || !progress || progress.baselineAt !== cutoff) return 'required';
    if (!Number.isSafeInteger(progress.completedThrough) || progress.completedThrough < Math.max(after, Date.now() - 60000) || progress.lastError || progress.failures > 0) return 'waiting';
    const pending = (await this.db.query("SELECT 1 FROM integration_inbox WHERE source=$1 AND status='pending' LIMIT 1", [`trendyol-order:${state.sellerId}`])).rowCount;
    if (pending) return 'waiting';
    const issues = (await this.db.query('SELECT 1 FROM stock_issues WHERE resolved_at IS NULL AND (variant_id=$1 OR variant_id IS NULL) LIMIT 1', [variantId])).rowCount;
    const lines = (await this.db.query('SELECT 1 FROM external_order_lines WHERE variant_id=$1 AND needs_review=true LIMIT 1', [variantId])).rowCount;
    return issues || lines ? 'review' : 'ready';
  }

  private async prepareStock(job: Job, client: TrendyolClient): Promise<Plan | null> {
    if (!job.variant_id) { await this.finish(job, 'blocked', 'Kanal stok işlemi varyanta bağlı olmalıdır.'); return null; }
    const row = (await this.db.query(`SELECT b.*,v.barcode,p.trendyol_desired,p.status FROM inventory_balances b JOIN variants v ON v.id=b.variant_id JOIN products p ON p.id=v.product_id WHERE b.variant_id=$1`, [job.variant_id])).rows[0];
    if(!row){await this.finish(job,'blocked','Kanal stok varyantı bulunamadı.');return null;}
    const zeroSafety=job.payload.safetyStop===true||row.suspended||row.balance<row.reserved+row.allocated+row.safety;
    const boundary = await this.orderBoundary(job.variant_id);
    if (!zeroSafety && boundary !== 'ready') {
      await this.finish(job, boundary === 'waiting' ? 'retrying' : 'manual_review', boundary === 'waiting'
        ? 'Güncel sipariş okuması bekleniyor; ayrılmış kapasite korunuyor.' : 'Kanal stok işlemi için açılış kesimi, sipariş okuma onayı ve açık stok incelemeleri tamamlanmalı.', undefined, boundary === 'waiting' ? 10 : 0);
      return null;
    }
    if (!zeroSafety && (!row.trendyol_desired || row.status === 'archived')) { await this.finish(job, 'superseded', 'Güncel yayın tercihi bu stok işini geçersiz kıldı; kapasite serbest bırakılmadı.'); return null; }
    const waiting = (await this.db.query('SELECT coalesce(sum(awaiting_quantity),0)::int AS quantity FROM external_order_lines WHERE variant_id=$1', [job.variant_id])).rows[0].quantity;
    const target = !zeroSafety && job.kind === 'allocation_reduce' ? Number(job.payload.quantity) : row.allocated;
    const parsed = stockSnapshotSchema.safeParse({ heldAllocation: row.allocated, targetAllocation: target, awaiting: waiting, balanceVersion: row.version,...(zeroSafety?{zeroSafety:true}:{}) });
    if (!parsed.success || !zeroSafety&&(target > row.allocated || target < waiting)) { await this.finish(job, 'manual_review', 'Stok hedefi mevcut tahsis ve bekleyen siparişlerle uyuşmuyor; kapasite korundu.'); return null; }
    const remote = await client.getProduct(row.barcode);
    if (!remote.approved || !zeroSafety&&remote.archived) { await this.finish(job, 'blocked', 'Kanal stoku için onaylı ürün gerekir.'); return null; }
    const quantity = intendedChannelStock(parsed.data);
    const observed = remoteStock(await client.getInventoryAndPrice({ barcodes: [row.barcode] }), row.barcode);
    const plan: Plan = { operation: 'stock', items: [{ barcode: row.barcode, quantity }], stock: parsed.data, version: row.version };
    if (observed === quantity) {
      // No duplicate write: retain real read evidence and wait for order catch-up.
      await this.db.tx(async c => {
        if (!await this.fenced(c, job)) return;
        await c.query(`UPDATE sync_jobs SET status='verifying',phase='verify',dispatch_payload=$3,dispatched_at=now(),lease_token=NULL,lease_until=NULL,next_attempt_at=now()+interval '5 seconds',last_error='Kanal miktarı zaten hedefte; tekrar yazılmadı, sipariş uzlaştırması bekleniyor.',updated_at=now() WHERE id=$1 AND lease_token=$2`, [job.id, job.lease_token, JSON.stringify({ operation: 'stock-observation', items: plan.items, stock: plan.stock })]);
      });
      return null;
    }
    return plan;
  }

  private async verifyStock(job: Job, client: TrendyolClient) {
    const parsed = stockSnapshotSchema.safeParse(job.dispatch_payload?.stock);
    const item = job.dispatch_payload?.items[0];
    if (!job.variant_id || !job.dispatched_at || !parsed.success || !item || typeof item.barcode !== 'string' || !Number.isSafeInteger(item.quantity)) { await this.finish(job, 'manual_review', 'Stok niyeti veya doğrulama bağı eksik; tekrar gönderilmedi.'); return; }
    if(parsed.data.zeroSafety){const quantity=remoteStock(await client.getInventoryAndPrice({barcodes:[item.barcode]}),item.barcode);if(quantity!==0){await this.finish(job,'manual_review','Güvenli sıfırlamanın dış sonucu sıfır değil; dış değişiklik incelenmeli. Aynı sıfır isteği körlemesine tekrarlanmadı.');return;}const remote=await client.getProduct(item.barcode);await this.db.tx(async c=>{if(!await this.fenced(c,job))return;await c.query('UPDATE channel_listings SET observed_quantity=0,observed_state=$2,verified_at=now() WHERE variant_id=$1',[job.variant_id,remote.state.toLowerCase()]);await c.query("UPDATE sync_jobs SET status='safety_stopped',phase='verified',lease_token=NULL,lease_until=NULL,last_error='Kanal miktarı güvenlik için sıfırlandı. Asıl stok hedefi tamamlanmadı; ayrılmış kapasite ve inceleme kaydı korunuyor.',finished_at=now(),updated_at=now() WHERE id=$1 AND lease_token=$2",[job.id,job.lease_token]);await c.query("INSERT INTO sync_attempts(id,job_id,status,detail) VALUES($1,$2,'safety_stopped',$3)",[randomUUID(),job.id,JSON.stringify({observedQuantity:0,allocationHeld:true,originalIntentNotFulfilled:true})]);});return;}
    const boundary = await this.orderBoundary(job.variant_id, new Date(job.dispatched_at).getTime());
    if (boundary !== 'ready') {
      await this.finish(job, boundary === 'waiting' ? 'verifying' : 'manual_review', 'Gönderim sonrasındaki sipariş ve stok incelemeleri tamamlanmadan tahsis serbest bırakılmadı.', undefined, boundary === 'waiting' ? 10 : 0); return;
    }
    const quantity = remoteStock(await client.getInventoryAndPrice({ barcodes: [item.barcode] }), item.barcode);
    const consumed = Number((await this.db.query("SELECT coalesce(sum(-allocated_delta),0)::int AS quantity FROM inventory_movements WHERE variant_id=$1 AND kind='trendyol_sale' AND allocated_delta<0 AND created_at>=$2", [job.variant_id, job.dispatched_at])).rows[0].quantity);
    if (quantity !== expectedStockAfterSales(Number(item.quantity), consumed)) { await this.queueSafeZero(job,quantity,expectedStockAfterSales(Number(item.quantity),consumed));return; }
    const remote = await client.getProduct(item.barcode);
    const released = parsed.data.heldAllocation - parsed.data.targetAllocation;
    const result = await this.db.tx(async c => {
      if (!await this.fenced(c, job)) return 'lost';
      const balance = (await c.query('SELECT b.*,v.product_id FROM inventory_balances b JOIN variants v ON v.id=b.variant_id WHERE b.variant_id=$1 FOR UPDATE OF b', [job.variant_id])).rows[0] as Balance | undefined;
      const waiting = (await c.query('SELECT coalesce(sum(awaiting_quantity),0)::int AS quantity,coalesce(bool_or(needs_review),false) AS review FROM external_order_lines WHERE variant_id=$1', [job.variant_id])).rows[0];
      if (!balance || balance.suspended || waiting.review || balance.allocated - released < waiting.quantity || balance.allocated < released) return 'review';
      if (released > 0) await movement(c, balance, 'allocation_release', 0, job.id, 'Kanal miktarı ve gönderim sonrası sipariş okuması doğrulandı; yalnız doğrulanan tahsis farkı serbest bırakıldı.', null, 0, -released);
      await c.query('UPDATE channel_listings SET observed_quantity=$2,observed_state=$3,verified_at=now() WHERE variant_id=$1', [job.variant_id, quantity, remote.state.toLowerCase()]);
      await c.query("UPDATE sync_jobs SET status='succeeded',phase='verified',lease_token=NULL,lease_until=NULL,last_error=NULL,finished_at=now(),updated_at=now() WHERE id=$1 AND lease_token=$2", [job.id, job.lease_token]);
      await c.query("INSERT INTO sync_attempts(id,job_id,status,detail) VALUES($1,$2,'succeeded',$3)", [randomUUID(), job.id, JSON.stringify({ observedQuantity: quantity, releasedAllocation: released, orderBoundaryVerified: true })]);
      return 'verified';
    });
    if (result === 'review') await this.finish(job, 'manual_review', 'Doğrulama sırasında yerel tahsis değişti; stok korundu, yeni inceleme gerekli.');
  }

  private async queueSafeZero(job:Job,observed:number,expected:number){
    const knownComplete=!job.dispatch_token||job.result?.terminal===true&&job.result.state==='SUCCEEDED';
    if(!knownComplete||!job.variant_id){await this.finish(job,'manual_review','Önceki dış yazmanın sonucu kesin değil; yeni yazma veya kör sıfır tekrarı yapılmadı.');return;}
    await this.db.tx(async c=>{if(!await this.fenced(c,job))return;await c.query('SELECT variant_id FROM inventory_balances WHERE variant_id=$1 FOR UPDATE',[job.variant_id]);
      await issue(c,job.variant_id,job.id,'channel_stock_conflict','Kanal miktarı doğrulanmış siparişlerle uyuşmuyor. Yeni satışları durdurmak için ayrı sıfır niyeti hazırlanıyor; fiziksel tahsis korunur.',false);
      await c.query("INSERT INTO sync_attempts(id,job_id,status,detail) VALUES($1,$2,'safety_zero_queued',$3)",[randomUUID(),job.id,JSON.stringify({priorDispatchToken:job.dispatch_token,priorBatchId:job.batch_id,priorResult:job.result,observedQuantity:observed,expectedQuantity:expected,distinctCompensationQuantity:0})]);
      await c.query(`UPDATE sync_jobs SET status='pending',phase='prepare',payload=payload||$3::jsonb,dispatch_token=NULL,dispatch_payload=NULL,dispatched_at=NULL,batch_id=NULL,batch_received_at=NULL,result=NULL,lease_token=NULL,lease_until=NULL,next_attempt_at=now(),last_error='Kanal stok çakışması: önceki tamamlanan yazmanın ayrı sıfır güvenlik niyeti sıraya alındı.',finished_at=NULL,updated_at=now() WHERE id=$1 AND lease_token=$2`,[job.id,job.lease_token,JSON.stringify({safetyStop:true,safetyReason:'channel_stock_conflict'})]);
    });
  }

  private async poll(job: Job, client: TrendyolClient) {
    if (!job.batch_id || !job.dispatch_payload) { await this.finish(job, 'unknown', 'Toplu işlem bağı eksik; yeniden gönderilmedi.'); return; }
    if (job.batch_received_at && Date.now() - new Date(job.batch_received_at).getTime() > 4 * 3600000) {
      await this.finish(job, 'manual_review', 'Toplu işlem sonucunun dört saatlik saklama süresi doldu; dış durum uzlaştırılmalı.'); return;
    }
    const content=job.dispatch_payload.operation==='content';
    const expected = content?undefined:job.dispatch_payload.items.map((item) => String(item.barcode));
    const result = await client.getBatch(job.batch_id, expected,content?job.dispatch_payload.items.map(item=>Number(item.contentId)):undefined);
    // ProductCreate V2 requires an explicit batch status; price/stock responses do not.
    if (job.dispatch_payload.operation==='create'&&(result.status===null||(result.status==='COMPLETED'&&!result.terminal))) {
      await this.finish(job,'manual_review','Ürün oluşturma toplu sonucunun durumu veya öğe kapsamı doğrulanamadı; yeniden gönderilmedi.',{...result,state:'UNKNOWN',terminal:false}); return;
    }
    if (!result.terminal) { await this.finish(job, 'polling', 'Dış işlem sonucu henüz kesinleşmedi.', result, 10); return; }
    if (result.state !== 'SUCCEEDED') { await this.finish(job, result.state === 'PARTIALLY_FAILED' ? 'partial_failed' : 'failed', 'Toplu işlemde başarısız öğeler var; otomatik yeniden gönderilmedi.', result); return; }
    await this.db.tx(async (c) => {
      if (!await this.fenced(c, job)) return;
      await c.query(`UPDATE sync_jobs SET result=$3,status='verifying',phase='verify',lease_token=NULL,lease_until=NULL,next_attempt_at=now(),updated_at=now()
        WHERE id=$1 AND lease_token=$2`, [job.id, job.lease_token, JSON.stringify(result)]);
    });
  }

  private async verify(job: Job, client: TrendyolClient) {
    if (['allocation_increase', 'allocation_reduce', 'stock_reconcile'].includes(job.kind)) { await this.verifyStock(job, client); return; }
    if (job.kind === 'publish') {
      const desired = (await this.db.query('SELECT trendyol_desired,status FROM products WHERE id=$1', [job.product_id])).rows[0];
      if (!desired?.trendyol_desired || desired.status === 'archived') {
        await this.finish(job, 'superseded', 'Yayın tercihi değişti; sıfır stoklu dış ürün için sonraki arşiv işi çalışacak.'); return;
      }
    }
    const variants = (await this.db.query('SELECT v.id,v.barcode FROM variants v WHERE product_id=$1 AND ($2::uuid IS NULL OR id=$2) ORDER BY id', [job.product_id, job.variant_id])).rows;
    if(job.kind==='content'){
      const intended=job.dispatch_payload?.items as unknown as ApprovedContentUpdate[]|undefined;
      if(!intended?.length){await this.finish(job,'manual_review','Gönderilen içerik niyeti yok; yeniden yazılmadı.');return;}
      const observations=await this.readContents(job,client,variants.map(v=>({id:String(v.id),barcode:String(v.barcode)}))),matches=intended.every(item=>{const row=observations.find(v=>v.content.contentId===item.contentId);return row&&contentMatches(row.content,item);});
      if(matches)await this.finish(job,'succeeded',null);
      else if(job.dispatched_at&&Date.now()-new Date(job.dispatched_at).getTime()>24*3600000)await this.finish(job,'manual_review','İçerik isteğinin kabulü dış içerikle doğrulanamadı. İşlenmiş görsel adresleri veya reddedilen alanlar yetkili panelden incelenmeli; otomatik tekrar yok.');
      else await this.finish(job,'verifying','İstek sonucu işlendi; başlık, açıklama ve görsellerin onaylı dış içerikte görünmesi bekleniyor. Dönüştürülmüş görseller eşleşmiş kabul edilmez.',undefined,60);
      return;
    }
    if (job.kind === 'archive') {
      for (const variant of variants) {
        if ((await client.getProduct(variant.barcode)).archived !== true) {
          await this.finish(job, 'verifying', 'Arşiv isteği işlendi; dış arşiv durumunun görünmesi bekleniyor.', undefined, 20); return;
        }
      }
      await this.recordVerifiedArchive(job, variants.map((v) => v.id)); return;
    }
    if (job.kind === 'price') {
      const expected = job.dispatch_payload?.items[0];
      const page = await client.getInventoryAndPrice({ barcodes: variants.map((v) => v.barcode) });
      const remote = page.content.flatMap((content) => Array.isArray(content.variants) ? content.variants : []).map(asObject)
        .find((item) => item.barcode === expected?.barcode);
      if (!remote || Math.round(Number(remote.salePrice) * 100) !== Math.round(Number(expected?.salePrice) * 100)
        || Math.round(Number(remote.listPrice) * 100) !== Math.round(Number(expected?.listPrice) * 100)) {
        await this.finish(job, 'manual_review', 'İşlenen fiyat dış okuma ile eşleşmedi; daha yeni dış değişiklik olabilir. Otomatik tekrar yok.'); return;
      }
      await this.db.tx(async (c) => {
        if (!await this.fenced(c, job)) return;
        await c.query('UPDATE channel_listings SET observed_price_cents=$2,verified_at=now() WHERE variant_id=$1', [job.variant_id, Math.round(Number(remote.salePrice) * 100)]);
      });
      await this.finish(job, 'succeeded', null); return;
    }
    if (job.kind === 'publish') {
      let pending = false;
      for (const variant of variants) {
        const remote = await client.getProduct(variant.barcode);
        await this.observe(job, variant.id, remote.state.toLowerCase(), { contentId: remote.contentId, listingId: remote.listingId });
        if (remote.approved !== true) pending = true;
      }
      if (pending && job.dispatched_at && Date.now() - new Date(job.dispatched_at).getTime() > 24 * 3600000) {
        await this.finish(job, 'manual_review', 'Otomatik onay kontrol süresi doldu; dış ürün durumu panelden kontrol edilmeli.');
      } else if (pending) await this.finish(job, 'verifying', 'Ürün dış onay sürecinde; stok sıfır, satışta kabul edilmedi.', undefined, 60);
      else await this.finish(job, 'manual_review', 'Ürün dış kanalda onaylandı. Satış için tahsis/sipariş uzlaştırması ayrıca gerekli; stok otomatik açılmadı.');
      return;
    }
    await this.finish(job, 'manual_review', 'Dış sonucu doğrulayacak iş türü bulunamadı.');
  }

  private async recordVerifiedArchive(job: Job, variantIds: string[]) {
    let hasAllocation = false;
    await this.db.tx(async (c) => {
      if (!await this.fenced(c, job)) return;
      await c.query("UPDATE channel_listings SET observed_state='archived',verified_at=now() WHERE variant_id=ANY($1::uuid[])", [variantIds]);
      hasAllocation = Boolean((await c.query('SELECT 1 FROM inventory_balances WHERE variant_id=ANY($1::uuid[]) AND allocated>0 LIMIT 1', [variantIds])).rowCount);
    });
    await this.finish(job, hasAllocation ? 'manual_review' : 'succeeded', hasAllocation
      ? 'Dış arşiv doğrulandı; açık/geciken siparişler uzlaştırılmadan tahsis web stoğuna eklenmedi.' : null);
  }

  private async observe(job: Job, variantId: string, state: string, externalIds: unknown) {
    await this.db.tx(async (c) => {
      if (!await this.fenced(c, job)) return;
      await c.query('UPDATE channel_listings SET observed_state=$2,external_ids=$3,verified_at=now() WHERE variant_id=$1', [variantId, state, JSON.stringify(externalIds)]);
    });
  }

  private async readContents(job:Job,client:TrendyolClient,variants:Array<{id:string;barcode:string}>){
    const sellerId=(await this.configuration()).sellerId,result:Array<{content:ApprovedContentObservation;barcodes:string[]}>=[],seen=new Set<number>();
    for(let offset=0;offset<variants.length;offset+=50){const chunk=variants.slice(offset,offset+50),rows=approvedContents(await client.getApprovedProducts({barcodes:chunk.map(v=>v.barcode),size:100}),chunk.map(v=>v.barcode),sellerId);
      for(const row of rows){if(!seen.has(row.content.contentId)){result.push(row);seen.add(row.content.contentId);}else{const prior=result.find(v=>v.content.contentId===row.content.contentId)!;if(JSON.stringify(prior.content)!==JSON.stringify(row.content))throw new TrendyolError('INVALID_RESPONSE','Sayfalar arasında dış içerik değişti; yeni yazma hazırlanmadı.');prior.barcodes=[...new Set([...prior.barcodes,...row.barcodes])];}for(const variant of chunk.filter(v=>row.barcodes.includes(v.barcode)))await this.db.tx(async c=>{if(!await this.fenced(c,job))return;await c.query('UPDATE channel_listings SET observed_content=$2,observed_content_at=now() WHERE variant_id=$1',[variant.id,JSON.stringify(row.content)]);});}
    }return result;
  }

  private async cachePrefix() {
    const state = await this.configuration();
    const identity=this.runtime?.identity ?? configuredIntegration(state.sellerId,state.environment);
    await assertIntegration(this.db,identity);
    return `trendyol:${identity.environment}:${identity.sellerId}:`;
  }
  async cachedTaxonomy() {
    // Cached public dictionaries remain useful for local drafts when credentials
    // are missing. Read only this database's immutable account binding.
    if(this.runtime||(await this.configuration()).credentialsConfigured)await this.cachePrefix();
    const identity=(await this.db.query("SELECT environment,seller_id FROM inventory_integrations WHERE provider='trendyol'")).rows[0];
    if(!identity)return{items:[],staleCount:0,completeness:'not_assessed'};
    const prefix=`trendyol:${identity.environment}:${identity.seller_id}:`;
    const rows=(await this.db.query('SELECT cache_key,payload,refreshed_at FROM channel_taxonomy_cache WHERE cache_key LIKE $1 ORDER BY cache_key',[prefix+'%'])).rows;
    const cutoff=Date.now()-7*86400000;
    return {items:rows.filter(row=>new Date(row.refreshed_at).getTime()>cutoff).map(row=>({key:String(row.cache_key).slice(prefix.length),payload:row.payload,refreshedAt:row.refreshed_at})),staleCount:rows.filter(row=>new Date(row.refreshed_at).getTime()<=cutoff).length,completeness:'not_assessed',warning:'Kategori, marka ve seçilen kategori değerleri bütün sayfalarıyla güncel olmalıdır. Bir önbellek kaydı tam sözlük anlamına gelmez.'};
  }

  private async taxonomy(job: Job, client: TrendyolClient) {
    const prefix=await this.cachePrefix();
    const part = String(job.payload.part ?? 'categories');
    const categoryId = Number(job.payload.categoryId), attributeId = Number(job.payload.attributeId), page = Number(job.payload.page ?? 0);
    let key: string, payload: unknown;
    if (part === 'categories') { key = 'categories'; payload = await client.getCategories(); }
    else if (part === 'brands') { key = `brands:${page}`; payload = await client.getBrands(page); }
    else if(part==='brandName'){const name=String(job.payload.name??'');const brand=await client.getBrandByName(name);key='brand-name:'+encodeURIComponent(name);payload={brands:[brand]};}
    else if (part === 'attributes') { key = `attributes:${categoryId}`; payload = await client.getAttributes(categoryId); }
    else if (part === 'values') { key = `values:${categoryId}:${attributeId}:${page}`; payload = await client.getAttributeValues(categoryId, attributeId, page); }
    else { await this.finish(job, 'blocked', 'Sözlük yenileme türü geçersiz.'); return; }
    await this.db.tx(async (c) => {
      if (!await this.fenced(c, job)) return;
      await c.query('INSERT INTO channel_taxonomy_cache(cache_key,payload) VALUES($1,$2) ON CONFLICT(cache_key) DO UPDATE SET payload=EXCLUDED.payload,refreshed_at=now()', [prefix + key, JSON.stringify(payload)]);
    });
    await this.finish(job, 'succeeded', null);
  }

  async references(mappings: Record<string, unknown>[]): Promise<CreateReferenceData | null> {
    if (!(await this.configuration()).credentialsConfigured) return null;
    return readFreshTaxonomyReferences(this.db,await this.cachePrefix(),mappings);
  }

  private async handleError(job: Job, error: unknown) {
    if (error instanceof IntegrationOwnershipError) {
      // A local ownership failure proves nothing about an older dispatch outcome.
      await this.finish(job,job.dispatch_token?'manual_review':'blocked','Entegrasyon firma/hesap bağı doğrulanamadı; dış çağrı yapılmadı.');return;
    }
    if (error instanceof AmbiguousWriteError || (job.dispatch_token && !(error instanceof TrendyolError))) {
      await this.finish(job, 'unknown', 'Dış yazmanın sonucu belirsiz; kör yeniden deneme kapalı. Ayrılmış stok korunuyor.'); return;
    }
    if (error instanceof TrendyolError) {
      if(!job.dispatch_token&&this.website?.configurationApproved===true&&error instanceof TrendyolValidationError&&error.issues.some(issue=>issue.code==='PUBLISHED_MEDIA_PROOF_REQUIRED')){
        await this.finish(job,'retrying','Kamuya açık fotoğraf yayınının kesin makbuzu bekleniyor; Trendyol isteği henüz gönderilmedi.',undefined,10);return;
      }
      if (job.dispatch_token && ['VALIDATION', 'WRITES_DISABLED', 'RATE_LIMITED', 'AUTHENTICATION', 'FORBIDDEN', 'UPSTREAM_REJECTED', 'NOT_FOUND', 'CONFIGURATION'].includes(error.code)) {
        await this.db.query("UPDATE sync_dispatches SET status='rejected',updated_at=now() WHERE id=$1 AND batch_id IS NULL", [job.dispatch_token]);
      }
      if (['RATE_LIMITED', 'NETWORK_ERROR', 'READ_TIMEOUT', 'UPSTREAM_UNAVAILABLE'].includes(error.code)) {
        // Rate limiting can happen before dispatch, including a local quota gate; clear only a proven unsent intent.
        if (job.dispatch_token && !job.batch_id) {
          await this.finish(job, 'failed', 'İstek kabul edilmedi; geçici sınır giderildikten sonra kontrollü tekrar gerekli.'); return;
        }
        await this.finish(job, job.phase === 'poll' ? 'polling' : job.phase === 'verify' ? 'verifying' : 'retrying', 'Geçici dış erişim sorunu; okuma daha sonra tekrar denenecek.', undefined,
          Math.max(5, Math.min(3600, Math.ceil((error.retryAfterMs ?? Math.min(300000, 1000 * 2 ** Math.min(job.attempts, 8))) / 1000)))); return;
      }
      if (job.phase === 'poll' || job.phase === 'verify') {
        await this.finish(job, 'manual_review', 'Gönderilen işin dış sonucu okunamadı; yeniden yazma yapılmadı.'); return;
      }
      await this.finish(job, 'blocked', error instanceof TrendyolValidationError
        ? 'Kanal eşlemesi doğrulanamadı; zorunlu alan ve sözlükleri kontrol edin.'
        : 'Kanal bağlantısı, yetki, eşleme veya dış ürün bilgisi kontrol edilmeli.'); return;
    }
    await this.finish(job, 'blocked', 'İş güvenle tamamlanamadı; sistem kayıtları yetkili tarafından incelenmeli.');
  }
}
