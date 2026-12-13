import {Body,Controller,ForbiddenException,Get,Inject,Injectable,Optional,Param,Post,Req} from '@nestjs/common';
import type {Request} from 'express';
import {z} from 'zod';
import {AuthService,type Actor} from './auth.js';
import {Db,audit,canonicalUuid,idempotent,type Tx} from './db.js';
import {requireCapability} from './permissions.js';
import {settings} from './config.js';
import {CHANNEL_RUNTIME_PORT,type ChannelRuntimePort} from './channel-runtime-port.js';
import {WEBSITE_PUBLICATION_PORT,type WebsitePublicationPort} from './website-publication-worker.js';
import {managedChannelMode} from './managed-channel-policy.js';
import {ManagedChannelWorker} from './managed-channel-worker.js';
import {ManagedOrderService} from './managed-orders.js';
import {OrderPoller} from './order-poller.js';
import {SyncService} from './sync.js';

type ControlJob={id:string;product_id:string;revision:string|number;status:string;phase:string;dispatch_token:unknown;dispatch_kind:unknown;dispatch_payload:unknown;batch_id:unknown;lease_token:unknown;lease_until:unknown;result:unknown;has_dispatch:boolean;other_active:boolean};
const batchInput=z.object({ids:z.array(z.string().uuid().transform(canonicalUuid)).min(1).max(500).refine(ids=>new Set(ids).size===ids.length,'Aynı iş iki kez seçilemez.')}).strict().transform(value=>({ids:[...value.ids].sort()}));
const actionInput=z.enum(['retry','cancel']);
const sentMessage='Gönderilmiş veya sonucu belirsiz işlem körlemesine tekrarlanamaz/durdurulamaz. Önce dış sonuç incelenmeli; gerekli ürün bilgisi düzeltilip kaydedildiğinde yeni niyet oluşturulur.';
export function managedJobControls(job:ControlJob|null,currentRevision:string|number){
 if(!job)return{canRetry:false,canCancel:false,reason:'Güncel gönderim işi yok.'};
 if(String(job.revision)!==String(currentRevision))return{canRetry:false,canCancel:false,reason:'Ürün daha yeni bir kayda geçti; güncel işi yeniden inceleyin.'};
 if(job.dispatch_token!==null||job.dispatch_kind!==null||job.dispatch_payload!==null||job.batch_id!==null||job.result!==null||job.has_dispatch||['unknown','manual_review','polling','verifying','dispatching'].includes(job.status))return{canRetry:false,canCancel:false,reason:sentMessage};
 if(job.lease_token!==null||job.lease_until!==null||job.status==='processing')return{canRetry:false,canCancel:false,reason:'İş hazırlanıyor; devam eden işlem kesilmedi. Durumu yeniden okuyun.'};
 const canCancel=['pending','blocked','failed'].includes(job.status),canRetry=['blocked','failed','cancelled'].includes(job.status)&&!job.other_active;
 return{canRetry,canCancel,reason:job.other_active&&!canRetry?'Bu ürüne ait önceki gönderimin sonucu kesinleşmedi; yeni yazma başlatılmadı.':canRetry||canCancel?null:job.status==='pending'?'İş zaten sırada; ikinci iş oluşturulmaz.':'Bu iş için yeni bir kuyruk eylemi uygun değil.'};
}
const dispatchProjection=`EXISTS(SELECT 1 FROM managed_channel_dispatches d WHERE d.job_id=j.id AND d.status<>'not_sent_order_fence') AS has_dispatch,EXISTS(SELECT 1 FROM managed_channel_jobs busy WHERE busy.product_id=j.product_id AND busy.id<>j.id AND busy.status IN ('processing','dispatching','polling','verifying','unknown','manual_review')) AS other_active`;

@Injectable()
export class ManagedChannelsService{
 constructor(@Inject(Db)private readonly db:Db,@Optional()@Inject(CHANNEL_RUNTIME_PORT)private readonly runtime?:ChannelRuntimePort,@Optional()@Inject(WEBSITE_PUBLICATION_PORT)private readonly website?:WebsitePublicationPort,@Optional()@Inject(SyncService)private readonly taxonomy?:SyncService){}
 async tick(){if(!managedChannelMode()||!this.runtime)return{processed:0};await this.taxonomy?.tick();return new ManagedChannelWorker(this.db,this.runtime,this.website).tick();}
 async ordersTick(){if(!managedChannelMode()||!this.runtime)return{status:'disabled',processed:0,quarantined:0};return new OrderPoller(this.db,{runtime:this.runtime,managedOnly:true,orders:new ManagedOrderService(this.db)}).tick();}
 async status(configurationActionsAllowed=false){
  if(!managedChannelMode())return{enabled:false,items:[],counts:{},existingCatalogIncluded:false,configurationActionsAllowed:false};
  const state=this.runtime?await this.runtime.status():null,company=await this.db.companyProfile();
  const recovery=(await this.db.query("SELECT value FROM system_state WHERE key='recovery_mode'")).rows[0]?.value===true;
  const counts=(await this.db.query('SELECT j.status,count(*)::int AS n FROM managed_channel_jobs j JOIN managed_products m ON m.product_id=j.product_id WHERE m.company_id=$1 GROUP BY j.status ORDER BY j.status',[company.id])).rows;
  const rows=(await this.db.query(`SELECT p.id,p.name,p.model_code,m.website_enabled,m.trendyol_enabled,m.revision,m.last_synced_revision,m.provider_created_at,m.provider_approved_at,coalesce(observation.status,CASE WHEN m.website_enabled THEN 'website_only' ELSE 'local_only' END) AS status,observation.phase,observation.last_error,observation.batch_id,observation.updated_at,control.job AS control_job FROM managed_products m JOIN products p ON p.id=m.product_id LEFT JOIN LATERAL(SELECT status,phase,last_error,batch_id,updated_at FROM managed_channel_jobs WHERE product_id=m.product_id ORDER BY CASE WHEN status IN ('unknown','manual_review') THEN 0 ELSE 1 END,revision DESC LIMIT 1) observation ON true LEFT JOIN LATERAL(SELECT row_to_json(x) AS job FROM(SELECT j.*,${dispatchProjection} FROM managed_channel_jobs j WHERE j.product_id=m.product_id AND j.revision=m.revision) x) control ON true WHERE m.company_id=$1 ORDER BY m.admitted_at DESC LIMIT 300`,[company.id])).rows;
  const items=rows.map(row=>{const job=row.control_job as ControlJob|null;const {control_job:_control,...publicRow}=row;return{...publicRow,job_id:job?.id??null,job_status:job?.status??null,...managedJobControls(job,row.revision)};});
  return{enabled:true,mode:'new-products',companyId:company.id,items,counts:Object.fromEntries(counts.map(row=>[row.status,row.n])),configurationActionsAllowed:configurationActionsAllowed&&!recovery,recoveryMode:recovery,writesEnabled:state?.managedWritesEnabled===true,ordersEnabled:state?.managedOrdersEnabled===true,existingCatalogIncluded:false,stockConsistency:'eventual-reconciled',providerContacted:false};
 }
 private async activeAdmin(c:Tx,actor:Actor){
  const current=await requireCapability(c,actor,'channel.publish',{lock:true});if(current.role!=='admin')throw new ForbiddenException('Güncel yönetici yetkisi gerekli.');
  if((await c.query("SELECT value FROM system_state WHERE key='recovery_mode' FOR SHARE")).rows[0]?.value===true)throw new ForbiddenException('Kurtarma kopyasında aktarım kuyruğu değiştirilemez.');
 }
 async batch(raw:unknown,rawAction:unknown,actor:Actor,key:string|undefined){
  if(!managedChannelMode())throw new ForbiddenException('Yeni ürün aktarım modu etkin değil.');
  const input=batchInput.parse(raw),action=actionInput.parse(rawAction),company=await this.db.companyProfile();
  return this.db.tx(async c=>{
   await this.activeAdmin(c,actor);
   return idempotent(c,`managed-jobs-${action}:${canonicalUuid(actor.id)}`,key,input,async()=>{
    const owned=(await c.query('SELECT j.id,j.product_id FROM managed_channel_jobs j JOIN managed_products m ON m.product_id=j.product_id WHERE j.id=ANY($1::uuid[]) AND m.company_id=$2 ORDER BY j.product_id,j.id',[input.ids,company.id])).rows;
    const products=[...new Set(owned.map(row=>row.product_id as string))].sort(),revisions=new Map<string,string|number>();
    // Dispatch uses the same product-before-job lock order. A concurrent edit's
    // revision trigger waits until the selected queue action commits.
    for(const id of products){const row=(await c.query('SELECT product_id,revision FROM managed_products WHERE product_id=$1 AND company_id=$2 FOR SHARE',[id,company.id])).rows[0];if(row)revisions.set(id,row.revision);}
    const locked=(await c.query(`SELECT j.*,${dispatchProjection} FROM managed_channel_jobs j JOIN managed_products m ON m.product_id=j.product_id WHERE j.id=ANY($1::uuid[]) AND m.company_id=$2 ORDER BY j.product_id,j.id FOR UPDATE OF j SKIP LOCKED`,[input.ids,company.id])).rows as ControlJob[];
    const byId=new Map(locked.map(row=>[row.id,row]));const items:Array<{id:string;status:'pending'|'cancelled'|'not_eligible';message:string}>=[];
    for(const id of input.ids){
     const row=byId.get(id),revision=row?revisions.get(row.product_id):undefined,control=managedJobControls(row??null,revision??'missing');
     if(!row||!(action==='retry'?control.canRetry:control.canCancel)){items.push({id,status:'not_eligible',message:row?control.reason??'Seçilen iş bu eyleme uygun değil.':'İş bulunamadı veya şu anda başka işlemde; güncel listeyi yeniden inceleyin.'});continue;}
     if(action==='retry'){
      await c.query("UPDATE managed_channel_jobs SET status='pending',phase='prepare',next_attempt_at=now(),last_error=NULL,updated_at=now() WHERE id=$1",[id]);
      await audit(c,actor.id,'managed.queue.retry',id,{productId:row.product_id,revision:row.revision,before:row.status,after:'pending',providerContacted:false});
      items.push({id,status:'pending',message:'Yalnız seçilen güncel iş yeniden sırada; dış başarı ayrıca doğrulanır.'});
     }else{
      // Cancelling the current intent cannot expose older unsent intents for
      // this same product. Sent, leased or uncertain rows remain intact.
      const stopped=await c.query(`UPDATE managed_channel_jobs j SET status='cancelled',last_error='Henüz gönderilmemiş yeni ürün niyeti kullanıcı tarafından durduruldu; kayıtlar korundu.',updated_at=now() WHERE j.product_id=$1 AND j.revision<=$2 AND j.status IN ('pending','blocked','failed') AND j.dispatch_token IS NULL AND j.dispatch_kind IS NULL AND j.dispatch_payload IS NULL AND j.batch_id IS NULL AND j.result IS NULL AND j.lease_token IS NULL AND j.lease_until IS NULL AND NOT EXISTS(SELECT 1 FROM managed_channel_dispatches d WHERE d.job_id=j.id AND d.status<>'not_sent_order_fence')`,[row.product_id,row.revision]);
      await audit(c,actor.id,'managed.queue.cancel',id,{productId:row.product_id,revision:row.revision,before:row.status,after:'cancelled',unsentIntentsStopped:stopped.rowCount,providerContacted:false,recordsDeleted:false});
      items.push({id,status:'cancelled',message:'Güncel ve daha eski gönderilmemiş niyetler durduruldu. Önceden gönderilmiş istek geri alınmadı.'});
     }
    }
    return{action,idempotencyKey:key!,actorId:canonicalUuid(actor.id),companyId:company.id,requested:input.ids.length,accepted:items.filter(item=>item.status!=='not_eligible').length,rejected:items.filter(item=>item.status==='not_eligible').length,items,providerContacted:false,recordsDeleted:false};
   });
  });
 }
 async operation(rawAction:unknown,rawKey:unknown,actor:Actor){
  const action=actionInput.parse(rawAction),key=z.string().uuid().parse(rawKey),company=await this.db.companyProfile();
  return this.db.tx(async c=>{await c.query('SET TRANSACTION READ ONLY');const current=await requireCapability(c,actor,'channel.publish');if(current.role!=='admin')throw new ForbiddenException('Güncel yönetici yetkisi gerekli.');const row=(await c.query('SELECT request_hash,response FROM idempotency_records WHERE scope=$1 AND key=$2',[`managed-jobs-${action}:${canonicalUuid(actor.id)}`,key])).rows[0];return{state:row?'committed':'unconfirmed',action,idempotencyKey:key,actorId:canonicalUuid(actor.id),companyId:company.id,...(row?{requestHash:row.request_hash,result:row.response}:{})};});
 }
}
@Controller('api/settings/trendyol/managed')
export class ManagedChannelsController{
 constructor(@Inject(AuthService)private readonly auth:AuthService,@Inject(ManagedChannelsService)private readonly managed:ManagedChannelsService){}
 private configurationAllowed(request:Request){return process.env.INVENTORY_CONFIGURATION_ACTIONS_ALLOWED==='true'&&(request.socket as typeof request.socket&{encrypted?:boolean}).encrypted===true&&!settings.production&&['127.0.0.1','localhost','::1'].includes(settings.host);}
 @Get()async status(@Req()request:Request){const actor=await this.auth.require(request,true);return{...await this.managed.status(this.configurationAllowed(request)),actorId:actor.id};}
 @Get('operations/:action/:key')async operation(@Param('action')action:string,@Param('key')key:string,@Req()request:Request){return this.managed.operation(action,key,await this.auth.require(request,true));}
 @Post('jobs/:action')async batch(@Param('action')action:string,@Body()raw:unknown,@Req()request:Request){const actor=await this.auth.require(request,true);if(!this.configurationAllowed(request))throw new ForbiddenException('Kuyruk değişikliği için onaylı yerel HTTPS ekranını kullanın; mevcut erişim kapsamı değiştirilmedi.');return this.managed.batch(raw,action,actor,request.get('Idempotency-Key'));}
}
