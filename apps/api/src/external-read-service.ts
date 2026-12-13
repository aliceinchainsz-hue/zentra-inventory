import { ConflictException, Inject, Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import { z } from 'zod';
import { Db, hash } from './db.js';
import type { Actor } from './auth.js';
import { assertIntegration } from './company-integration.js';
import { ExternalProductsService } from './external-products.js';
import { readPageInput, type ApprovedReadPort } from './external-v2-adapter.js';
import { draftAdmin } from './external-draft-security.js';
import { settings } from './config.js';

export const APPROVED_READ_PORT='EXTERNAL_APPROVED_READ_PORT';

@Injectable()
export class ExternalReadService {
  constructor(@Inject(Db) private readonly db:Db,@Inject(ExternalProductsService) private readonly drafts:ExternalProductsService,
    @Optional() @Inject(APPROVED_READ_PORT) private readonly port?:ApprovedReadPort) {}
  async available() {if(settings.closedPreview||!this.port)return false;await assertIntegration(this.db,this.port.identity);return this.port.available ? this.port.available() : true;}
  async receipt(rawKey:string,actor:Actor) {
    const key=z.string().uuid().parse(rawKey).toLowerCase();
    return this.db.tx(async c=>{await draftAdmin(c,actor);const row=(await c.query('SELECT status,result FROM external_read_requests WHERE id=$1',[key])).rows[0];
      return row?.result??{requestId:key,status:row?.status??'not-found'};});
  }
  async read(raw:unknown,actor:Actor,rawKey:string|undefined,signal:AbortSignal) {
    if(settings.closedPreview)throw new ServiceUnavailableException('Kapalı önizlemede V2 okuma kapalı.');
    if(!this.port)throw new ServiceUnavailableException('V2 okuma adaptörü bu ortamda bağlı değil.');
    if(this.port.available && !await this.port.available())throw new ServiceUnavailableException('V2 okuması için açık dış erişim onayı gerekli.');
    const port=this.port,identity={...port.identity},rules=port.rules.map(v=>({...v})),query=readPageInput.parse(raw);
    const key=z.string().uuid().parse(rawKey).toLowerCase(),digest=hash(JSON.stringify(query));
    await assertIntegration(this.db,identity);signal.throwIfAborted();
    const request=await this.db.tx(async c=>{
      await draftAdmin(c,actor);await c.query("INSERT INTO external_read_state(provider) VALUES('trendyol') ON CONFLICT DO NOTHING");
      const state=(await c.query("SELECT generation,current_request FROM external_read_state WHERE provider='trendyol' FOR UPDATE")).rows[0];
      await c.query("UPDATE external_read_requests SET status='failed',completed_at=now() WHERE status='reading' AND expires_at<=now()");
      const old=(await c.query('SELECT * FROM external_read_requests WHERE id=$1',[key])).rows[0];
      if(old) {
        if(old.query_hash!==digest)throw new ConflictException({code:'IDEMPOTENCY_CONFLICT',message:'Okuma anahtarı başka isteğe bağlı.'});
        if(old.status==='reading')throw new ConflictException({code:'EXTERNAL_READ_PENDING',message:'Aynı okuma sürüyor; sonucunu kontrol edin.'});
        return {replay:old.result??{requestId:key,status:old.status},generation:String(old.generation)};
      }
      const generation=String(BigInt(state.generation)+1n);signal.throwIfAborted();
      if(state.current_request)await c.query("UPDATE external_read_requests SET status='superseded',completed_at=now() WHERE id=$1 AND status='reading'",[state.current_request]);
      await c.query("UPDATE external_read_state SET generation=$1,current_request=$2 WHERE provider='trendyol'",[generation,key]);
      await c.query(`INSERT INTO external_read_requests(id,company_id,environment,seller_id,query_hash,generation,status)
        VALUES($1,$2,$3,$4,$5,$6,'reading')`,[key,identity.companyId,identity.environment,identity.sellerId,digest,generation]);
      return {generation,replay:null};
    });
    if(request.replay)return request.replay;
    try {
      const rawPage=await port.read(query,signal);signal.throwIfAborted();await assertIntegration(this.db,identity);
      const page=z.object({nextPageToken:z.string().max(8192).nullish()}).parse(rawPage);
      return await this.drafts.stageApprovedPage(identity,rawPage,rules,{requestId:key,generation:request.generation,signal,nextPageToken:page.nextPageToken||null,actor});
    } catch(error) {
      const status=signal.aborted?'cancelled':error instanceof ConflictException&&error.getResponse()&&typeof error.getResponse()==='object'
        &&(error.getResponse() as {code?:string}).code==='EXTERNAL_READ_SUPERSEDED'?'superseded':'failed';
      await this.db.query('UPDATE external_read_requests SET status=$2,completed_at=now() WHERE id=$1 AND status=\'reading\'',[key,status]);
      throw error;
    }
  }
}
