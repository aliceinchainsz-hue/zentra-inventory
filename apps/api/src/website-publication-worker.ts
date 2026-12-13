import {Inject,Injectable,Optional,ForbiddenException} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {binding,canonicalBytes,exact,isoDate,mediaPath,parseManifest,publicOrigin,sha256,ReplicaError,type PublicContact,type ReplicaAck,type ReplicaScope,type ReplicaStatus} from '../../../packages/publication-contract/contract.mjs';
import type {ReplicaTransport} from '../../../packages/publication-contract/transport.mjs';
import {Db,type Tx} from './db.js';
import {settings} from './config.js';
import {requireCapability} from './permissions.js';
import {captureWebsiteSnapshot,preflightFrozenWebsiteMedia,readLocalWebsiteMedia,validLocalWebsiteImage,WebsiteSnapshotError,type FrozenWebsiteSnapshot,type WebsiteMediaReader} from './website-publication-snapshot.js';
import {managedChannelMode} from './managed-channel-policy.js';

export const WEBSITE_PUBLICATION_PORT=Symbol('WEBSITE_PUBLICATION_PORT');
export const WEBSITE_PUBLIC_MEDIA_RECEIPT_KEY='website_public_media_receipt_v1';
export type PublishedWebsiteMediaReceipt={format:'zn-website-public-media-receipt-v1';companyId:string;publicationId:string;publicOrigin:string;revision:number;digest:string;capturedAt:string;acknowledgedAt:string;media:FrozenWebsiteSnapshot['mediaSources']};
export type WebsitePublicationPort={configurationApproved:boolean;scope:ReplicaScope;publicOrigin:string;authorizerId:string;contact:PublicContact;transport:Pick<ReplicaTransport,'status'|'send'>;readMedia?:WebsiteMediaReader;includeTrendyolMedia?:boolean;clock?:()=>number};
type Job={id:string;target_version:number;status:string;payload:Record<string,unknown>;dispatch_token:string|null;last_error:string|null;attempts:number};
export type WebsiteDrainResult={processed:0|1;state:string;jobId?:string;revision?:number;providerContacted:boolean;catalogWriteAttempted?:boolean;reason?:string;recoveredByStatus?:boolean};
const uuid=z.string().uuid();
const scopeEqual=(a:ReplicaScope,b:ReplicaScope)=>a.companyId===b.companyId&&a.publicationId===b.publicationId;
function frozen(raw:unknown,scope:ReplicaScope,revision:number,now:number):FrozenWebsiteSnapshot{
 if(!exact(raw,['manifest','digest','capturedAt','mediaSources'])||typeof raw.digest!=='string'||typeof raw.capturedAt!=='string')throw new WebsiteSnapshotError('WEBSITE_FROZEN_SNAPSHOT_INVALID');
 let manifest;try{manifest=parseManifest(canonicalBytes(raw.manifest),scope,now,{historical:true});}catch{throw new WebsiteSnapshotError('WEBSITE_FROZEN_SNAPSHOT_INVALID');}
 const sources=z.array(z.object({localPath:z.string().refine(validLocalWebsiteImage),publicPath:z.string(),sha256:z.string().regex(/^[a-f0-9]{64}$/),mime:z.enum(['image/png','image/jpeg']),bytes:z.number().int().positive().max(10*1024*1024)}).strict()).max(20000).safeParse(raw.mediaSources);
 const descriptors=new Map(manifest.media.map(item=>[item.sha256,item]));const covered=new Set(sources.success?sources.data.map(source=>source.sha256):[]);
 if(!sources.success||new Set(sources.data.map(source=>source.localPath)).size!==sources.data.length||sources.data.some(source=>{const item=descriptors.get(source.sha256);return source.publicPath!==mediaPath(source)||!item||item.mime!==source.mime||item.bytes!==source.bytes;})||manifest.media.some(item=>!covered.has(item.sha256))||manifest.revision!==revision||manifest.generatedAt!==raw.capturedAt||sha256(canonicalBytes(manifest))!==raw.digest)throw new WebsiteSnapshotError('WEBSITE_FROZEN_SNAPSHOT_INVALID');return {manifest,digest:raw.digest,capturedAt:raw.capturedAt,mediaSources:sources.data};
}
function status(value:unknown,scope:ReplicaScope):ReplicaStatus{
 if(!exact(value,['format','companyId','publicationId','ready','revision','digest','generatedAt'])||value.format!=='zentra-public-replica-status-v1'||value.companyId!==scope.companyId||value.publicationId!==scope.publicationId||typeof value.ready!=='boolean')throw new WebsiteSnapshotError('WEBSITE_STATUS_UNCONFIRMED');
 if(value.ready?typeof value.revision!=='number'||!Number.isSafeInteger(value.revision)||value.revision<1||typeof value.digest!=='string'||!/^[a-f0-9]{64}$/.test(value.digest)||!isoDate(value.generatedAt):value.revision!==null||value.digest!==null||value.generatedAt!==null)throw new WebsiteSnapshotError('WEBSITE_STATUS_UNCONFIRMED');return value as ReplicaStatus;
}
function acknowledgement(value:unknown,snapshot:FrozenWebsiteSnapshot):ReplicaAck{
 const manifest=snapshot.manifest;if(!exact(value,['format','companyId','publicationId','revision','digest','generatedAt','mediaCount','productCount','alreadyApplied'])||value.format!=='zentra-public-replica-ack-v1'||value.companyId!==manifest.companyId||value.publicationId!==manifest.publicationId||value.revision!==manifest.revision||value.digest!==snapshot.digest||value.generatedAt!==snapshot.capturedAt||value.mediaCount!==manifest.media.length||value.productCount!==manifest.products.length||typeof value.alreadyApplied!=='boolean')throw new WebsiteSnapshotError('WEBSITE_ACK_UNCONFIRMED');return value as ReplicaAck;
}

@Injectable()
export class WebsitePublicationService {
 private closed=false;
 private readonly active=new Set<Promise<WebsiteDrainResult>>();
 constructor(@Inject(Db)private readonly db:Db,@Optional()@Inject(WEBSITE_PUBLICATION_PORT)private readonly port?:WebsitePublicationPort|null){}
 private now(){return this.port?.clock?.()??Date.now();}
 private configured(scope?:ReplicaScope,origin?:string){
  if(!this.port||this.port.configurationApproved!==true||typeof this.port.transport?.status!=='function'||typeof this.port.transport?.send!=='function'||!uuid.safeParse(this.port.authorizerId).success)throw new WebsiteSnapshotError('WEBSITE_PUBLICATION_UNCONFIGURED');
  let bound;try{bound=binding(this.port.scope);}catch{throw new WebsiteSnapshotError('WEBSITE_PUBLICATION_BINDING_INVALID');}
  let target;try{target=publicOrigin(this.port.publicOrigin);}catch{throw new WebsiteSnapshotError('WEBSITE_PUBLICATION_BINDING_INVALID');}
  if(bound.companyId!==settings.companyId.toLowerCase()||scope&&!scopeEqual(bound,scope)||origin&&target!==origin)throw new WebsiteSnapshotError('WEBSITE_PUBLICATION_BINDING_INVALID');return {...bound};
 }
 private approved(scope?:ReplicaScope,origin?:string){if(settings.closedPreview)throw new WebsiteSnapshotError('WEBSITE_CLOSED_PREVIEW');return this.configured(scope,origin);}
 private async outgoingAllowed(c:Tx,scope:ReplicaScope,origin:string){if(this.closed)throw new WebsiteSnapshotError('WEBSITE_PUBLISHER_CLOSED');this.approved(scope,origin);if((await c.query("SELECT value FROM system_state WHERE key='recovery_mode'")).rows[0]?.value===true)throw new WebsiteSnapshotError('WEBSITE_RECOVERY_MODE');}
 async drainOne():Promise<WebsiteDrainResult>{if(this.closed)return {processed:0,state:'closed',providerContacted:false};const task=this.drain();this.active.add(task);try{return await task;}finally{this.active.delete(task);}}
 async tick(){return this.drainOne();}
 async close(){this.closed=true;await Promise.allSettled([...this.active]);}
 async onModuleDestroy(){await this.close();}
 private async mark(id:string,state:string,reason:string|null,detail:Record<string,unknown>={},published?:{snapshot:FrozenWebsiteSnapshot;publicOrigin:string}){
  await this.db.tx(async c=>{const row=(await c.query("SELECT status FROM sync_jobs WHERE id=$1 AND channel='website' AND kind='catalog_snapshot' FOR UPDATE",[id])).rows[0];if(!row||['succeeded','cancelled','superseded'].includes(row.status))return;
   await c.query("UPDATE sync_jobs SET status=$2,phase=CASE WHEN $2='succeeded' THEN 'complete' WHEN $2='unknown' THEN 'verify' ELSE phase END,last_error=$3,result=$4,lease_token=NULL,lease_until=NULL,finished_at=CASE WHEN $2 IN ('succeeded','failed','manual_review') THEN now() ELSE NULL END,updated_at=now() WHERE id=$1",[id,state,reason,JSON.stringify({format:'zn-website-publication-result-v1',state,...detail})]);
   await c.query('INSERT INTO sync_attempts(id,job_id,status,detail) VALUES($1,$2,$3,$4)',[randomUUID(),id,state,JSON.stringify({reason,...detail})]);
   if(state==='succeeded'&&published){const manifest=published.snapshot.manifest,receipt:PublishedWebsiteMediaReceipt={format:'zn-website-public-media-receipt-v1',companyId:manifest.companyId,publicationId:manifest.publicationId,publicOrigin:published.publicOrigin,revision:manifest.revision,digest:published.snapshot.digest,capturedAt:published.snapshot.capturedAt,acknowledgedAt:new Date(this.now()).toISOString(),media:published.snapshot.mediaSources};await c.query('INSERT INTO system_state(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value',[WEBSITE_PUBLIC_MEDIA_RECEIPT_KEY,JSON.stringify(receipt)]);}
  });
 }
 private async candidate(){return this.db.tx(async c=>{
  // Only unfrozen, never-dispatched earlier intents may be coalesced. Rows and
  // their initiating audit context remain present; frozen history is immutable.
  await c.query("UPDATE sync_jobs old SET status='superseded',finished_at=now(),updated_at=now(),last_error='WEBSITE_NEWER_UNFROZEN_INTENT' WHERE old.channel='website' AND old.kind='catalog_snapshot' AND old.status IN ('pending','blocked') AND old.dispatch_token IS NULL AND NOT(old.payload?'snapshot') AND ($1::boolean=false OR old.payload->>'scope'='managed-new-products') AND EXISTS(SELECT 1 FROM sync_jobs newer WHERE newer.channel='website' AND newer.kind='catalog_snapshot' AND newer.target_version>old.target_version AND newer.status IN ('pending','blocked') AND newer.dispatch_token IS NULL AND NOT(newer.payload?'snapshot') AND ($1::boolean=false OR newer.payload->>'scope'='managed-new-products'))",[managedChannelMode()]);
  return (await c.query("SELECT id,target_version,status,payload,dispatch_token,last_error,attempts FROM sync_jobs WHERE channel='website' AND kind='catalog_snapshot' AND status IN ('pending','blocked','unknown','processing','dispatching','retrying') AND ($1::boolean=false OR payload->>'scope'='managed-new-products') ORDER BY target_version,id LIMIT 1 FOR UPDATE",[managedChannelMode()])).rows[0] as Job|undefined;
 });}
 private async capture(job:Job,scope:ReplicaScope):Promise<FrozenWebsiteSnapshot>{
  if(job.payload.snapshot)return frozen(job.payload.snapshot,scope,job.target_version,this.now());
  return this.db.tx(async c=>{
   await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');const current=(await c.query("SELECT payload,status,dispatch_token FROM sync_jobs WHERE id=$1 AND channel='website' AND kind='catalog_snapshot' FOR UPDATE",[job.id])).rows[0];
   if(!current||['cancelled','superseded','succeeded'].includes(current.status))throw new WebsiteSnapshotError('WEBSITE_INTENT_RETIRED');if(current.payload.snapshot)return frozen(current.payload.snapshot,scope,job.target_version,this.now());if(current.dispatch_token)throw new WebsiteSnapshotError('WEBSITE_DISPATCH_WITHOUT_SNAPSHOT');
   const snapshot=await captureWebsiteSnapshot(c,{scope,revision:job.target_version,generatedAt:new Date(this.now()).toISOString(),contact:this.port!.contact,readMedia:this.port!.readMedia??readLocalWebsiteMedia,includeTrendyolMedia:this.port!.includeTrendyolMedia});
   await c.query("UPDATE sync_jobs SET payload=jsonb_set(payload,'{snapshot}',$2::jsonb),status='processing',phase='captured',updated_at=now() WHERE id=$1",[job.id,JSON.stringify(snapshot)]);return snapshot;
  });
 }
 private async drain():Promise<WebsiteDrainResult>{
  const lockKey='website-publication-drain:'+settings.companyId.toLowerCase(),c=await this.db.connect();let locked=false,authorityTransaction=false,job:Job|undefined,contacted=false,writeAttempted=false;
  try{
   locked=(await c.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS held',[lockKey])).rows[0]?.held===true;if(!locked)return {processed:0,state:'busy',providerContacted:false};
   if((await c.query("SELECT value FROM system_state WHERE key='recovery_mode'")).rows[0]?.value===true)return {processed:0,state:'recovery_mode',providerContacted:false};
   job=await this.candidate();if(!job)return {processed:0,state:'idle',providerContacted:false};
   let scope:ReplicaScope;try{scope=this.approved();}catch(error){const reason=error instanceof WebsiteSnapshotError?error.code:'WEBSITE_PUBLICATION_UNCONFIGURED';if(job.status!=='blocked'||job.last_error!==reason)await this.mark(job.id,'blocked',reason);return {processed:job.status==='blocked'?0:1,state:'blocked',jobId:job.id,revision:job.target_version,providerContacted:false,reason};}const origin=publicOrigin(this.port!.publicOrigin);
   await c.query('BEGIN');authorityTransaction=true;await c.query("SET LOCAL lock_timeout='5s'");
   const authorizer=await requireCapability(c,{id:this.port!.authorizerId},'channel.publish',{lock:true});if(authorizer.role!=='admin')throw new ForbiddenException('WEBSITE_CURRENT_ADMIN_REQUIRED');this.approved(scope,origin);
   const snapshot=await this.capture(job,scope);await this.outgoingAllowed(c,scope,origin);
   const transport=this.port!.transport;contacted=true;const observed=status(await transport.status(),scope);await this.outgoingAllowed(c,scope,origin);
   if(observed.ready&&observed.revision===snapshot.manifest.revision){
    if(observed.digest!==snapshot.digest||observed.generatedAt!==snapshot.capturedAt)throw new WebsiteSnapshotError('WEBSITE_REMOTE_REVISION_CONFLICT');
    await this.mark(job.id,'succeeded',null,{revision:job.target_version,digest:snapshot.digest,capturedAt:snapshot.capturedAt,recoveredByStatus:true,providerContacted:true,catalogWriteAttempted:false},{snapshot,publicOrigin:origin});return {processed:1,state:'succeeded',jobId:job.id,revision:job.target_version,providerContacted:true,catalogWriteAttempted:false,recoveredByStatus:true};
   }
   if(observed.ready&&observed.revision!>snapshot.manifest.revision)throw new WebsiteSnapshotError('WEBSITE_REMOTE_REVISION_AHEAD');
   if(observed.ready&&Date.parse(observed.generatedAt!)>Date.parse(snapshot.capturedAt))throw new WebsiteSnapshotError('WEBSITE_REMOTE_CAPTURE_NEWER');
   const media=await preflightFrozenWebsiteMedia(snapshot,this.port!.readMedia??readLocalWebsiteMedia);await this.outgoingAllowed(c,scope,origin);
   const dispatched=await this.db.tx(async transaction=>{const current=(await transaction.query("SELECT status,payload,dispatch_token FROM sync_jobs WHERE id=$1 FOR UPDATE",[job!.id])).rows[0];if(!current||['cancelled','superseded','succeeded'].includes(current.status))return false;if(!current.payload.snapshot||frozen(current.payload.snapshot,scope,job!.target_version,this.now()).digest!==snapshot.digest)throw new WebsiteSnapshotError('WEBSITE_FROZEN_SNAPSHOT_INVALID');await transaction.query("UPDATE sync_jobs SET status='dispatching',phase='dispatch',dispatch_token=coalesce(dispatch_token,$2),dispatched_at=coalesce(dispatched_at,now()),attempts=attempts+1,updated_at=now() WHERE id=$1",[job!.id,randomUUID()]);return true;});
   if(!dispatched)return {processed:0,state:'retired',jobId:job.id,providerContacted:true};
   await this.outgoingAllowed(c,scope,origin);writeAttempted=true;const ack=acknowledgement(await transport.send(snapshot.manifest,descriptor=>{const bytes=media.get(descriptor.sha256);if(!bytes)throw new WebsiteSnapshotError('WEBSITE_MEDIA_NOT_PREFLIGHTED');return bytes;}),snapshot);
   await this.mark(job.id,'succeeded',null,{revision:ack.revision,digest:ack.digest,capturedAt:ack.generatedAt,mediaCount:ack.mediaCount,productCount:ack.productCount,providerContacted:true,catalogWriteAttempted:true,recoveredByStatus:false},{snapshot,publicOrigin:origin});return {processed:1,state:'succeeded',jobId:job.id,revision:job.target_version,providerContacted:true,catalogWriteAttempted:true,recoveredByStatus:false};
  }catch(error){
   if(!job)throw error;if(error instanceof WebsiteSnapshotError&&error.code==='WEBSITE_INTENT_RETIRED')return {processed:0,state:'retired',jobId:job.id,providerContacted:contacted};let state='unknown',reason='WEBSITE_EXTERNAL_OUTCOME_UNCONFIRMED';
   if(error instanceof ForbiddenException){state='blocked';reason='WEBSITE_PUBLISH_AUTHORITY_REQUIRED';}
   else if(error instanceof WebsiteSnapshotError){reason=error.code;if(['WEBSITE_PUBLICATION_UNCONFIGURED','WEBSITE_PUBLICATION_BINDING_INVALID','WEBSITE_CLOSED_PREVIEW','WEBSITE_RECOVERY_MODE','WEBSITE_PUBLISHER_CLOSED'].includes(reason))state=job.dispatch_token||writeAttempted?'unknown':'blocked';else if(reason==='WEBSITE_STATUS_UNCONFIRMED')state=job.dispatch_token||writeAttempted?'unknown':'blocked';else if(reason==='WEBSITE_ACK_UNCONFIRMED')state='unknown';else if(['WEBSITE_REMOTE_REVISION_AHEAD','WEBSITE_REMOTE_REVISION_CONFLICT','WEBSITE_REMOTE_CAPTURE_NEWER'].includes(reason))state='manual_review';else if(job.dispatch_token&&!contacted)state='unknown';else state='failed';}
   else if(error instanceof ReplicaError&&[400,401,403,409,413,415,507].includes(error.status)){state='failed';reason='WEBSITE_REPLICA_REJECTED';}
   else if(!writeAttempted&&!job.dispatch_token){state='blocked';reason='WEBSITE_PUBLICATION_PREWRITE_UNCONFIRMED';}
   await this.mark(job.id,state,reason,{revision:job.target_version,providerContacted:contacted,catalogWriteAttempted:writeAttempted});return {processed:1,state,jobId:job.id,revision:job.target_version,providerContacted:contacted,catalogWriteAttempted:writeAttempted,reason};
  }finally{
   try{if(authorityTransaction)await c.query('ROLLBACK');}finally{try{if(locked)await c.query('SELECT pg_advisory_unlock(hashtextextended($1,0))',[lockKey]);}finally{c.release();}}
  }
 }
 async readiness(){return this.db.tx(async c=>{
  await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');let configured=false,authorityAllowed=false,reason:string|null=null;try{this.configured();configured=true;}catch(error){reason=error instanceof WebsiteSnapshotError?error.code:'WEBSITE_PUBLICATION_UNCONFIGURED';}
  if(configured)try{const actor=await requireCapability(c,{id:this.port!.authorizerId},'channel.publish');authorityAllowed=actor.role==='admin';if(!authorityAllowed)reason='WEBSITE_PUBLISH_AUTHORITY_REQUIRED';}catch{reason='WEBSITE_PUBLISH_AUTHORITY_REQUIRED';}
  const recoveryMode=(await c.query("SELECT value FROM system_state WHERE key='recovery_mode'")).rows[0]?.value===true;if(recoveryMode)reason='WEBSITE_RECOVERY_MODE';else if(settings.closedPreview)reason='WEBSITE_CLOSED_PREVIEW';else if(this.closed)reason='WEBSITE_PUBLISHER_CLOSED';
  const counts=(await c.query("SELECT status,count(*)::int AS count FROM sync_jobs WHERE channel='website' AND kind='catalog_snapshot' GROUP BY status ORDER BY status")).rows;
  const last=(await c.query("SELECT id,target_version,payload->'snapshot' AS snapshot,finished_at FROM sync_jobs WHERE channel='website' AND kind='catalog_snapshot' AND status='succeeded' ORDER BY target_version DESC LIMIT 1")).rows[0];
  const blocked=(await c.query("SELECT id,status,last_error,target_version FROM sync_jobs WHERE channel='website' AND kind='catalog_snapshot' AND status IN ('blocked','failed','unknown','manual_review') ORDER BY target_version DESC LIMIT 1")).rows[0];
  const capturedAt=last?.snapshot?.capturedAt??null,ageSeconds=typeof capturedAt==='string'&&isoDate(capturedAt)&&this.now()>=Date.parse(capturedAt)?Math.floor((this.now()-Date.parse(capturedAt))/1000):null;
  const pendingCount=counts.filter(row=>['pending','blocked','unknown','processing','dispatching','retrying','manual_review'].includes(row.status)).reduce((sum,row)=>sum+row.count,0);
  return {configurationPresent:Boolean(this.port),configured,authorityAllowed,publishingAllowed:configured&&authorityAllowed&&!recoveryMode&&!settings.closedPreview&&!this.closed,reason,providerContacted:false,recoveryMode,closedPreview:settings.closedPreview,pendingCount,freshnessSeconds:300,stockFresh:ageSeconds!==null&&ageSeconds<=300&&pendingCount===0&&(!blocked||blocked.target_version<=last?.target_version),counts:Object.fromEntries(counts.map(row=>[row.status,row.count])),lastSuccess:last?{jobId:last.id,revision:last.target_version,digest:last.snapshot?.digest??null,capturedAt,acknowledgedAt:last.finished_at instanceof Date?last.finished_at.toISOString():last.finished_at,ageSeconds}:null,attention:blocked?{jobId:blocked.id,revision:blocked.target_version,state:blocked.status,reason:typeof blocked.last_error==='string'&&/^WEBSITE_[A-Z_]{1,80}$/.test(blocked.last_error)?blocked.last_error:'WEBSITE_REVIEW_REQUIRED'}:null};
 });}
}
