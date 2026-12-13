import {BadRequestException,Inject,Injectable} from '@nestjs/common';
import {Db,canonicalUuid} from './db.js';
import {z} from 'zod';

export const PUBLIC_SITE_FRESHNESS_SECONDS=300;
export type PublicSiteState='local_only'|'unconfigured'|'pending'|'unknown'|'failed'|'published'|'stale'|'removal_pending'|'not_selected';
export type PublicSiteProduct={id:string;websitePublished:boolean};
export type PublicSiteStatus={productId:string;companyId:string;localSelected:boolean;state:PublicSiteState;reason:string;readAt:string;freshnessSeconds:300;providerContacted:false;
 lastAcknowledged:null|{jobId:string;publicationId:string;revision:number;capturedAt:string;acknowledgedAt:string;ageSeconds:number;includesProduct:boolean};
 latestIntent:null|{jobId:string;revision:number;state:string;createdAt:string;updatedAt:string}};
export type PublicSiteAckRow={jobId:unknown;revision:unknown;finishedAt:unknown;intentFormat:unknown;intentRevision:unknown;manifestFormat:unknown;companyId:unknown;publicationId:unknown;manifestRevision:unknown;generatedAt:unknown;capturedAt:unknown;productIds:unknown;digest:unknown;resultFormat:unknown;resultState:unknown;resultRevision:unknown;resultDigest:unknown;resultCapturedAt:unknown;providerContacted:unknown};
export type PublicSiteIntentRow={productId:unknown;jobId:unknown;revision:unknown;state:unknown;reason:unknown;createdAt:unknown;updatedAt:unknown;format:unknown;payloadRevision:unknown;causeProductIds:unknown};
const uuid=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
const revision=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>0&&value<=2147483647;
const iso=(value:unknown):string|null=>value instanceof Date&&Number.isFinite(value.getTime())?value.toISOString():typeof value==='string'&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value?value:null;
const ids=(value:unknown):value is string[]=>Array.isArray(value)&&value.length<=2000&&value.every(uuid)&&new Set(value).size===value.length;
const unconfiguredReasons=['WEBSITE_PUBLICATION_UNCONFIGURED','WEBSITE_PUBLICATION_BINDING_INVALID','WEBSITE_CLOSED_PREVIEW'];
const states=['pending','blocked','unknown','processing','dispatching','retrying','succeeded','superseded','manual_review','cancelled','failed'];
const pendingStates=['pending','processing','dispatching','retrying','superseded'];

/** Only a durable, exact succeeded snapshot is evidence. A local selection,
 * read/ACK receipt time, unrelated intent or later global revision by itself
 * cannot turn a missing product into a published one. No live read occurs. */
export function buildPublicSiteStatus(product:PublicSiteProduct,companyId:string,rawAck:PublicSiteAckRow|null,rawIntent:PublicSiteIntentRow|null,now=Date.now()):PublicSiteStatus{
 const result:PublicSiteStatus={productId:product.id,companyId,localSelected:product.websitePublished,state:'unknown',reason:'ACK_INVALID',readAt:new Date(now).toISOString(),freshnessSeconds:300,providerContacted:false,lastAcknowledged:null,latestIntent:null};
 let included=false,ackRevision=0;
 if(rawAck){
  const captured=iso(rawAck.capturedAt),generated=iso(rawAck.generatedAt),finished=iso(rawAck.finishedAt);
  if(!uuid(rawAck.jobId)||!uuid(rawAck.publicationId)||rawAck.companyId!==companyId||!revision(rawAck.revision)||rawAck.intentFormat!=='zn-website-publication-intent-v1'||rawAck.intentRevision!==rawAck.revision||rawAck.manifestFormat!=='zentra-public-catalog-v1'||rawAck.manifestRevision!==rawAck.revision||!captured||generated!==captured||!finished||Date.parse(captured)>now||Date.parse(finished)>now||Date.parse(finished)<Date.parse(captured)||!ids(rawAck.productIds)||typeof rawAck.digest!=='string'||!/^[a-f0-9]{64}$/.test(rawAck.digest)||rawAck.resultFormat!=='zn-website-publication-result-v1'||rawAck.resultState!=='succeeded'||rawAck.resultRevision!==rawAck.revision||rawAck.resultDigest!==rawAck.digest||rawAck.resultCapturedAt!==captured||rawAck.providerContacted!==true)return result;
  included=rawAck.productIds.includes(product.id);ackRevision=rawAck.revision;
  result.lastAcknowledged={jobId:rawAck.jobId,publicationId:rawAck.publicationId,revision:ackRevision,capturedAt:captured,acknowledgedAt:finished,ageSeconds:Math.floor((now-Date.parse(captured))/1000),includesProduct:included};
 }
 if(rawIntent){
  const created=iso(rawIntent.createdAt),updated=iso(rawIntent.updatedAt);
  if(rawIntent.productId!==product.id||!uuid(rawIntent.jobId)||!revision(rawIntent.revision)||typeof rawIntent.state!=='string'||!states.includes(rawIntent.state)||rawIntent.format!=='zn-website-publication-intent-v1'||rawIntent.payloadRevision!==rawIntent.revision||!ids(rawIntent.causeProductIds)||!rawIntent.causeProductIds.includes(product.id)||!created||!updated||Date.parse(updated)<Date.parse(created)||Date.parse(updated)>now){result.reason='INTENT_INVALID';return result;}
  result.latestIntent={jobId:rawIntent.jobId,revision:rawIntent.revision,state:rawIntent.state,createdAt:created,updatedAt:updated};
 }
 const intent=result.latestIntent,newer=intent!==null&&intent.revision>ackRevision;
 if(!product.websitePublished&&included){result.state='removal_pending';result.reason=newer&&intent?.state==='failed'?'REMOVAL_INTENT_FAILED':'REMOVAL_NOT_ACKNOWLEDGED';return result;}
 if(!product.websitePublished&&result.lastAcknowledged&&!included){result.state='not_selected';result.reason='NOT_IN_LAST_ACKNOWLEDGED_SELECTION';return result;}
 if(newer&&intent){
  if(!result.lastAcknowledged&&unconfiguredReasons.includes(String(rawIntent?.reason))){result.state='unconfigured';result.reason='PUBLICATION_NOT_ENABLED';}
  else if(pendingStates.includes(intent.state)){result.state='pending';result.reason=intent.state==='superseded'?'AWAITING_COALESCED_SNAPSHOT':'INTENT_PENDING';}
  else if(intent.state==='failed'||intent.state==='blocked'){result.state='failed';result.reason='INTENT_FAILED';}
  else{result.state='unknown';result.reason='INTENT_OUTCOME_UNCONFIRMED';}
  return result;
 }
 if(product.websitePublished&&included&&result.lastAcknowledged){const stale=now-Date.parse(result.lastAcknowledged.capturedAt)>300000;result.state=stale?'stale':'published';result.reason=stale?'ACKNOWLEDGEMENT_STALE':'ACKNOWLEDGED_CURRENT_SELECTION';}
 else if(product.websitePublished){result.state='local_only';result.reason=result.lastAcknowledged?'PRODUCT_ABSENT_FROM_ACK':'LOCAL_SELECTION_ONLY';}
 else{result.state='not_selected';result.reason='LOCAL_NOT_SELECTED';}
 return result;
}

// Explicit public metadata projection. No full payload, credentials, customer
// data, text/images, transport, filesystem or provider error body is selected.
export const LAST_PUBLIC_SITE_ACK_SQL=`SELECT id AS "jobId",target_version AS revision,finished_at AS "finishedAt",
 payload->'format' AS "intentFormat",payload->'revision' AS "intentRevision",
 payload#>'{snapshot,manifest,format}' AS "manifestFormat",payload#>'{snapshot,manifest,companyId}' AS "companyId",payload#>'{snapshot,manifest,publicationId}' AS "publicationId",
 payload#>'{snapshot,manifest,revision}' AS "manifestRevision",payload#>'{snapshot,manifest,generatedAt}' AS "generatedAt",payload#>'{snapshot,capturedAt}' AS "capturedAt",payload#>'{snapshot,digest}' AS digest,
 CASE WHEN jsonb_typeof(payload#>'{snapshot,manifest,products}')='array' THEN CASE WHEN jsonb_array_length(payload#>'{snapshot,manifest,products}')<=2000 THEN (SELECT coalesce(jsonb_agg(item->'id'),'[]'::jsonb) FROM jsonb_array_elements(payload#>'{snapshot,manifest,products}') item) ELSE NULL END ELSE NULL END AS "productIds",
 result->'format' AS "resultFormat",result->'state' AS "resultState",result->'revision' AS "resultRevision",result->'digest' AS "resultDigest",result->'capturedAt' AS "resultCapturedAt",result->'providerContacted' AS "providerContacted"
 FROM sync_jobs WHERE channel='website' AND kind='catalog_snapshot' AND status='succeeded' ORDER BY target_version DESC,finished_at DESC NULLS LAST,id DESC LIMIT 1`;
export const LATEST_PUBLIC_SITE_INTENTS_SQL=`SELECT p.id::text AS "productId",j.id AS "jobId",j.target_version AS revision,j.status AS state,
 CASE WHEN j.last_error=ANY($2::text[]) THEN j.last_error ELSE NULL END AS reason,j.created_at AS "createdAt",j.updated_at AS "updatedAt",j.payload->'format' AS format,j.payload->'revision' AS "payloadRevision",j.payload->'causeProductIds' AS "causeProductIds"
 FROM unnest($1::uuid[]) p(id) JOIN LATERAL(SELECT id,target_version,status,last_error,created_at,updated_at,payload FROM sync_jobs WHERE channel='website' AND kind='catalog_snapshot' AND payload->'causeProductIds' @> jsonb_build_array(p.id::text) ORDER BY target_version DESC,created_at DESC,id DESC LIMIT 1) j ON true`;

@Injectable()
export class PublicSiteStatusService{
 constructor(@Inject(Db)private readonly db:Db){}
 async forProducts(raw:readonly PublicSiteProduct[],now?:number):Promise<Map<string,PublicSiteStatus>>{
  const parsed=z.array(z.object({id:z.string().uuid().transform(canonicalUuid),websitePublished:z.boolean()}).strict()).max(20000).safeParse(raw);if(!parsed.success)throw new BadRequestException('PUBLIC_SITE_STATUS_INPUT_INVALID');
  const products=parsed.data,keys=products.map(product=>product.id);if(new Set(keys).size!==keys.length)throw new BadRequestException('PUBLIC_SITE_STATUS_DUPLICATE_PRODUCT');
  if(!products.length)return new Map();const company=await this.db.companyProfile();
  return this.db.tx(async c=>{
   await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
   const current=(await c.query('SELECT id,website_published FROM products WHERE id=ANY($1::uuid[])',[keys])).rows,actual=new Map(current.map(row=>[row.id,row.website_published]));
   const recovery=(await c.query("SELECT value FROM system_state WHERE key='recovery_mode'")).rows[0]?.value;
   const ack=(await c.query(LAST_PUBLIC_SITE_ACK_SQL)).rows[0] as PublicSiteAckRow|undefined;
   const intents=(await c.query(LATEST_PUBLIC_SITE_INTENTS_SQL,[keys,unconfiguredReasons])).rows as PublicSiteIntentRow[],byProduct=new Map(intents.map(intent=>[intent.productId,intent]));
   return new Map(products.map(product=>{const value=buildPublicSiteStatus(product,company.id,ack??null,byProduct.get(product.id)??null,now??Date.now());if(actual.get(product.id)!==product.websitePublished){value.state='unknown';value.reason='LOCAL_SELECTION_CHANGED_DURING_READ';}if((recovery===true||recovery!==undefined&&typeof recovery!=='boolean')&&(product.websitePublished||value.lastAcknowledged?.includesProduct)){value.state='unknown';value.reason=recovery===true?'RECOVERY_MODE':'RECOVERY_MODE_UNVERIFIED';}return [product.id,value];}));
  });
 }
}
