import { Body, ConflictException, Controller, ForbiddenException, Get, Inject, Optional, Param, Post, Req, ServiceUnavailableException } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { AuthService } from './auth.js';
import { Db, audit, idempotent } from './db.js';
import { SyncService } from './sync.js';
import { CHANNEL_RUNTIME_PORT, type ChannelRuntimePort } from './channel-runtime-port.js';
import { OrderPoller } from './order-poller.js';
import { settings } from './config.js';

@Controller('api')
export class ChannelRuntimeController {
  constructor(@Inject(Db) private readonly db: Db, @Inject(AuthService) private readonly auth: AuthService,
    @Inject(SyncService) private readonly sync: SyncService, @Optional() @Inject(CHANNEL_RUNTIME_PORT) private readonly runtime?: ChannelRuntimePort) {}
  private configurationAllowed(request: Request) { return process.env.INVENTORY_CONFIGURATION_ACTIONS_ALLOWED === 'true' && (request.socket as typeof request.socket & { encrypted?: boolean }).encrypted === true && !settings.production && ['127.0.0.1','localhost','::1'].includes(settings.host); }
  private requireConfigurationApproval(request: Request) { if (!this.configurationAllowed(request)) throw new ForbiddenException('Bu yerel oturumda yapılandırma işlemleri için ayrı onay açılmadı. Ekran yalnız inceleme yapabilir.'); }
  @Get('settings/trendyol/runtime')
  async status(@Req() request: Request) {
    await this.auth.require(request, true);
    const identity = (await this.db.query("SELECT company_id::text AS company_id,environment,seller_id FROM inventory_integrations WHERE provider='trendyol'")).rows[0];
    return { available: Boolean(this.runtime), bindingRequired: !identity, configurationActionsAllowed: this.configurationAllowed(request),
      identity: identity ? { companyId: identity.company_id, environment: identity.environment, sellerId: identity.seller_id } : null,
      state: this.runtime ? await this.runtime.status() : null,
      orders: this.runtime ? await new OrderPoller(this.db, { runtime: this.runtime }).status() : null,
      queue: await this.sync.status(),
      configurationDoesNotAuthorizeExternalCalls: true };
  }
  @Get('settings/trendyol/operations/:operation/:key')
  async operation(@Param('operation') rawOperation: string, @Param('key') rawKey: string, @Req() request: Request) {
    const actor = await this.auth.require(request, true), key = z.string().uuid().parse(rawKey).toLowerCase();
    const operation = z.enum(['binding','runtime-authorize','runtime-pause','queue-pause','queue-retry','queue-cancel']).parse(rawOperation);
    const scopes = { binding: 'trendyol-first-binding', 'runtime-authorize': 'channel-runtime-authorize', 'runtime-pause': 'channel-runtime-pause', 'queue-pause': 'sync-pause', 'queue-retry': 'sync-batch-retry', 'queue-cancel': 'sync-batch-cancel' };
    const row = (await this.db.query('SELECT request_hash,response FROM idempotency_records WHERE scope=$1 AND key=$2', [`${scopes[operation]}:${actor.id}`, key])).rows[0];
    return { operation, key, companyId: (await this.db.companyProfile()).id, state: row ? 'committed' : 'unconfirmed', ...(row ? { requestHash: row.request_hash, result: row.response } : {}) };
  }
  @Post('settings/trendyol/binding')
  async bind(@Body() raw: unknown, @Req() request: Request) {
    const actor = await this.auth.require(request, true);
    this.requireConfigurationApproval(request);
    if ((request.socket as typeof request.socket & { encrypted?: boolean }).encrypted !== true) throw new ForbiddenException('Kalıcı hesap bağı için doğrulanmış yerel HTTPS ekranını kullanın.');
    const input = z.object({ version: z.literal(0), environment: z.enum(['stage','production']), sellerId: z.string().regex(/^[1-9][0-9]{0,18}$/), reviewedPermanentBinding: z.literal(true) }).strict().parse(raw);
    const company = await this.db.companyProfile();
    return this.db.tx(async c => {
      const current = (await c.query('SELECT role,active FROM users WHERE id=$1 FOR SHARE', [actor.id])).rows[0];
      if (!current?.active || current.role !== 'admin') throw new ForbiddenException('Güncel yönetici yetkisi gerekli.');
      if ((await c.query("SELECT value FROM system_state WHERE key='recovery_mode' FOR SHARE")).rows[0]?.value === true) throw new ForbiddenException('Kurtarma kopyasında yeni dış hesap bağı kurulamaz.');
      return idempotent(c, `trendyol-first-binding:${actor.id}`, request.get('Idempotency-Key'), input, async () => {
        await c.query("SELECT pg_advisory_xact_lock(hashtextextended('trendyol-first-account-binding',0))");
        const old = (await c.query("SELECT company_id::text,environment,seller_id FROM inventory_integrations WHERE provider='trendyol' FOR SHARE")).rows[0];
        if (old && (old.company_id !== company.id || old.environment !== input.environment || old.seller_id !== input.sellerId)) throw new ConflictException('Bu firma veritabanı başka hesap veya ortama kalıcı olarak bağlı. Bağ değiştirilemez; ayrı firma veritabanı gerekir.');
        if (!old) {
          await c.query("INSERT INTO inventory_integrations(provider,company_id,environment,seller_id) VALUES('trendyol',$1,$2,$3)", [company.id, input.environment, input.sellerId]);
          await audit(c, actor.id, 'integration.first_binding', company.id, { environment: input.environment, sellerId: input.sellerId });
        }
        return { version: 1, companyId: company.id, environment: input.environment, sellerId: input.sellerId, created: !old,
          restartRequired: !this.runtime, credentialsConfigured: false, providerContacted: false, writesEnabled: false };
      });
    });
  }
  @Post('settings/trendyol/runtime/authorize')
  async authorize(@Body() body: unknown, @Req() request: Request) {
    const actor = await this.auth.require(request, true);
    this.requireConfigurationApproval(request);
    if (!this.runtime) throw new ServiceUnavailableException('Önce onaylı firma/satıcı bağı ve güvenli HTTPS anahtar kasası hazırlanmalı.');
    return this.runtime.authorize(body, actor, request.get('Idempotency-Key'));
  }
  @Post('settings/trendyol/runtime/pause')
  async pauseRuntime(@Body() raw: unknown, @Req() request: Request) {
    const actor = await this.auth.require(request, true), input = z.object({ paused: z.boolean() }).strict().parse(raw);
    this.requireConfigurationApproval(request);
    if (!this.runtime) throw new ServiceUnavailableException('Etkinleştirilebilir kanal erişimi bağlı değil.');
    return this.runtime.pause(input.paused, actor, request.get('Idempotency-Key'));
  }
  @Post('sync/pause')
  async pauseQueue(@Body() raw: unknown, @Req() request: Request) {
    const actor = await this.auth.require(request, true), input = z.object({ paused: z.boolean() }).strict().parse(raw);
    this.requireConfigurationApproval(request);
    return this.sync.pause(input.paused, actor, request.get('Idempotency-Key'));
  }
  @Post('sync/jobs/batch-retry')
  async retry(@Body() raw: unknown, @Req() request: Request) { const actor=await this.auth.require(request,true);this.requireConfigurationApproval(request);return this.sync.batch(raw, 'retry', actor, request.get('Idempotency-Key')); }
  @Post('sync/jobs/batch-cancel')
  async cancel(@Body() raw: unknown, @Req() request: Request) { const actor=await this.auth.require(request,true);this.requireConfigurationApproval(request);return this.sync.batch(raw, 'cancel', actor, request.get('Idempotency-Key')); }
}
