import { BadRequestException, ForbiddenException, Inject, Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { Db, canonicalUuid } from './db.js';
import type { Actor } from './auth.js';
import { assertIntegration, type IntegrationIdentity } from './company-integration.js';
import { settings } from './config.js';

export const CREDENTIAL_ENTRY_PORT = 'INVENTORY_CREDENTIAL_ENTRY_PORT';
const uuid = z.string().uuid().transform(canonicalUuid);
const identity = z.object({ companyId: uuid, sellerId: z.string().regex(/^[1-9][0-9]{0,18}$/), environment: z.enum(['stage', 'production']) }).strict();
const prepareInput = identity.extend({ version: z.number().int().nonnegative(), action:z.enum(['store','revoke']).default('store') }).strict();
const revokeInput = prepareInput.extend({action:z.literal('revoke'),challengeId:uuid}).strict();
const submitInput = prepareInput.extend({ action:z.literal('store').default('store'),challengeId: uuid, apiKey: z.string().min(1).max(512).regex(/^\S+$/), apiSecret: z.string().min(1).max(512).regex(/^\S+$/) }).strict();
const statusInput = z.object({ configured: z.boolean(), version: z.number().int().nonnegative(), pending: z.boolean() }).strict();
const challengeInput = z.object({ challengeId: uuid, expiresAt: z.string().datetime(), version: z.number().int().nonnegative(),action:z.enum(['store','revoke']) }).strict();
const receiptInput = identity.extend({ challengeId: uuid, version: z.number().int().positive(),action:z.enum(['store','revoke']), configured: z.boolean(), writesEnabled: z.literal(false), providerContacted: z.literal(false) }).strict().refine(v=>v.configured===(v.action==='store'));

// Trusted deployment boundary. No implementation, vault configuration or provider
// request is supplied by this change. The gateway must durably bind challenges to
// actor + identity + version, expire them, and atomically claim/replay each intent.
// A lost response is reconciled through receipt(), never by retaining the secrets.
export interface CredentialEntryPort {
  readonly identity: Readonly<IntegrationIdentity>;
  secureRequest(request: Request): boolean;
  status(actorId: string): Promise<z.infer<typeof statusInput>>;
  prepare(actorId: string, version: number,action:'store'|'revoke'): Promise<z.infer<typeof challengeInput>>;
  submit(input: z.infer<typeof submitInput> & { actorId: string }): Promise<z.infer<typeof receiptInput>>;
  revoke(input:z.infer<typeof revokeInput>&{actorId:string}):Promise<z.infer<typeof receiptInput>>;
  cancel(actorId:string,challengeId:string):Promise<{state:'cancelled'|'settled'|'missing';challengeId:string}>;
  receipt(actorId: string, challengeId: string): Promise<z.infer<typeof receiptInput> | null>;
}

const unavailable = () => new ServiceUnavailableException('Güvenli anahtar girişi bu ortamda hazır değil.');
@Injectable()
export class CredentialEntryService {
  constructor(@Inject(Db) private readonly db: Db, @Optional() @Inject(CREDENTIAL_ENTRY_PORT) private readonly port?: CredentialEntryPort) {}

  private async guarded<T>(request: Request, actor: Actor, fn: (port: CredentialEntryPort) => Promise<T>): Promise<T> {
    const port = this.port;
    if (!port) throw unavailable();
    try {
      // Forwarded headers alone are never accepted. Only the explicitly composed
      // HTTPS ingress/vault gateway may attest the transport.
      if (!settings.secureCookies || !port.secureRequest(request)) throw new ForbiddenException('Güvenli HTTPS bağlantısı gerekli.');
      identity.parse(port.identity); await assertIntegration(this.db, port.identity);
      return await this.db.tx(async c => {
        const user = (await c.query('SELECT role FROM users WHERE id=$1 AND active=true FOR SHARE', [uuid.parse(actor.id)])).rows[0];
        if (user?.role !== 'admin') throw new ForbiddenException('Bu işlem için güncel yönetici yetkisi gerekli.');
        return fn(port);
      });
    } catch (error) {
      if (error instanceof ForbiddenException) throw new ForbiddenException('Güvenli bağlantı veya güncel yönetici doğrulaması başarısız.');
      // Do not expose gateway exceptions, schema issues, request fields or secret
      // fingerprints through the shared error filter or logs.
      throw unavailable();
    }
  }

  async status(request: Request, actor: Actor) {
    const profile = await this.db.companyProfile();
    if (!this.port) return { available: false as const, companyId: profile.id, reason: 'SECURE_ENTRY_NOT_CONFIGURED' };
    return this.guarded(request, actor, async port => ({ available: true as const, ...port.identity, ...statusInput.parse(await port.status(actor.id)), writesEnabled: false as const, providerContacted: false as const }));
  }

  async prepare(raw: unknown, request: Request, actor: Actor) {
    const parsed = prepareInput.safeParse(raw); if (!parsed.success) throw new BadRequestException('Firma, satıcı ve ortam seçimi doğrulanamadı.');
    return this.guarded(request, actor, async port => {
      this.binding(parsed.data, port);
      const challenge = challengeInput.parse(await port.prepare(actor.id, parsed.data.version,parsed.data.action));
      const remaining = Date.parse(challenge.expiresAt) - Date.now();
      if (challenge.version !== parsed.data.version || challenge.action!==parsed.data.action || remaining <= 0 || remaining > 300_000) throw unavailable();
      return { ...port.identity, ...challenge };
    });
  }

  async submit(raw: unknown, request: Request, actor: Actor) {
    try {
      const parsed = submitInput.safeParse(raw); if (!parsed.success) throw new BadRequestException('Giriş alanları doğrulanamadı. Bilgileri yeniden girin.');
      return await this.guarded(request, actor, async port => {
        this.binding(parsed.data, port);
        const receipt = receiptInput.parse(await port.submit({ ...parsed.data, actorId: actor.id }));
        this.binding(receipt, port);
        if (receipt.challengeId !== parsed.data.challengeId || receipt.version !== parsed.data.version + 1 || receipt.action!=='store') throw unavailable();
        return receipt;
      });
    } finally {
      // This shortens retention; JavaScript strings cannot be reliably zeroed.
      if (raw && typeof raw === 'object') { Reflect.deleteProperty(raw, 'apiKey'); Reflect.deleteProperty(raw, 'apiSecret'); }
    }
  }

  async revoke(raw:unknown,request:Request,actor:Actor){
    const parsed=revokeInput.safeParse(raw);if(!parsed.success)throw new BadRequestException('İptal işlemi doğrulanamadı.');
    return this.guarded(request,actor,async port=>{this.binding(parsed.data,port);const receipt=receiptInput.parse(await port.revoke({...parsed.data,actorId:actor.id}));this.binding(receipt,port);if(receipt.challengeId!==parsed.data.challengeId||receipt.version!==parsed.data.version+1||receipt.action!=='revoke')throw unavailable();return receipt;});
  }
  async cancel(raw:unknown,request:Request,actor:Actor){
    const parsed=z.object({challengeId:uuid}).strict().safeParse(raw);if(!parsed.success)throw new BadRequestException('İşlem kimliği doğrulanamadı.');
    return this.guarded(request,actor,async port=>{const result=await port.cancel(actor.id,parsed.data.challengeId);if(!['cancelled','settled','missing'].includes(result.state)||result.challengeId!==parsed.data.challengeId)throw unavailable();return {state:result.state,challengeId:result.challengeId};});
  }

  async receipt(key: string, request: Request, actor: Actor) {
    const parsed = uuid.safeParse(key); if (!parsed.success) throw new BadRequestException('İşlem kimliği doğrulanamadı.');
    return this.guarded(request, actor, async port => {
      const raw = await port.receipt(actor.id, parsed.data); if (raw === null) return { state: 'unconfirmed' as const, challengeId: parsed.data };
      const receipt = receiptInput.parse(raw); this.binding(receipt, port);
      if (receipt.challengeId !== parsed.data) throw unavailable();
      return receipt;
    });
  }

  private binding(value: IntegrationIdentity, port: CredentialEntryPort) {
    if (value.companyId !== port.identity.companyId || value.sellerId !== port.identity.sellerId || value.environment !== port.identity.environment)
      throw new ForbiddenException('Firma, satıcı ve ortam bağı doğrulanamadı.');
  }
}
