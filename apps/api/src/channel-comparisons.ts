import {ForbiddenException,Inject,Injectable,NotFoundException} from '@nestjs/common';
import {z} from 'zod';
import {Db,canonicalUuid} from './db.js';
import type {Actor} from './auth.js';

export const CHANNEL_OBSERVATION_FRESHNESS_MS=60_000;
export const COMPARISON_PENDING_STATES=['pending','retrying','processing','dispatching','polling','verifying','unknown','manual_review','safety_stopped'] as const;
const priceKinds=['price','publish','archive'];
const quantityKinds=['allocation_increase','allocation_reduce','stock_reconcile','publish','archive'];
const contentKinds=['publish','archive','content'];
const relevantKinds=[...new Set([...priceKinds,...quantityKinds,...contentKinds])];
export type ComparisonValue=number|string|string[];
export type ComparisonState='match'|'different'|'pending'|'unknown';
export type ComparisonFreshness='fresh'|'stale'|'missing'|'invalid';
export type ComparisonField={key:string;channel:'website'|'trendyol';label:string;owner:'Inventory';unit:'cents'|'units'|'text'|'images';target:ComparisonValue;observed:ComparisonValue|null;state:ComparisonState;reason:string;observedAt:string|null;freshness:ComparisonFreshness;ageSeconds:number|null;pendingKinds:string[];pendingTarget:number|null;resolution:'price'|'allocation'|null};
export type ComparisonRecord={productId:string;variantId:string;sku:string;barcode:string;name:string;description:string;images:unknown;websiteOverride:unknown;trendyolOverride:unknown;websitePrice:number;websiteListPrice:number;trendyolPrice:number;trendyolListPrice:number;balance:number;reserved:number;safety:number;allocated:number;awaiting:number;suspended:boolean;observedPrice:unknown;observedQuantity:unknown;verifiedAt:unknown;observedContent:unknown;observedContentAt:unknown};
export type ComparisonJob={kind:string;count:number};
const object=(value:unknown):Record<string,unknown>=>value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
const nonnegative=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;
const text=(value:unknown,max:number):value is string=>typeof value==='string'&&value.length<=max&&[...value].every(char=>{const code=char.charCodeAt(0);return code>=32&&code!==127||code===9||code===10||code===13;});
const pictures=(value:unknown):value is string[]=>Array.isArray(value)&&value.length<=8&&value.every(item=>text(item,2048));
const equal=(a:ComparisonValue,b:ComparisonValue)=>JSON.stringify(a)===JSON.stringify(b);
function observationTime(value:unknown,now:number){
 if(value===null||value===undefined)return {observedAt:null,freshness:'missing' as const,ageSeconds:null};
 const time=value instanceof Date?value.getTime():typeof value==='string'?Date.parse(value):NaN;
 if(!Number.isFinite(time)||time<0||time>now)return {observedAt:null,freshness:'invalid' as const,ageSeconds:null};
 return {observedAt:new Date(time).toISOString(),freshness:now-time>CHANNEL_OBSERVATION_FRESHNESS_MS?'stale' as const:'fresh' as const,ageSeconds:Math.floor((now-time)/1000)};
}
function targetContent(row:ComparisonRecord,channel:'website'|'trendyol'){
 const override=object(channel==='website'?row.websiteOverride:row.trendyolOverride);
 return {title:text(override.title,100)?override.title:row.name,description:text(override.description,30000)?override.description:row.description,images:pictures(override.images)?override.images:pictures(row.images)?row.images:[]};
}
export function buildChannelComparison(row:ComparisonRecord,jobs:readonly ComparisonJob[],pendingAllocation:unknown,companyId:string,actorId:string,now=Date.now()){
 const groups=jobs.filter(job=>nonnegative(job.count)&&job.count>0),kinds=(allowed:readonly string[])=>[...new Set(groups.filter(job=>allowed.includes(job.kind)).map(job=>job.kind))].sort();
 const pendingPrice=kinds(priceKinds),pendingQuantity=kinds(quantityKinds),pendingContent=kinds(contentKinds);
 const targetQuantity=row.suspended?0:Math.max(0,row.allocated-row.awaiting);
 const plannedQuantity=nonnegative(pendingAllocation)&&pendingAllocation<=20000?Math.max(0,pendingAllocation-row.awaiting):null;
 const stockTime=observationTime(row.verifiedAt,now),contentTime=observationTime(row.observedContentAt,now),remote=object(row.observedContent);
 const fields:ComparisonField[]=[];
 function field(key:string,channel:'website'|'trendyol',label:string,unit:ComparisonField['unit'],target:ComparisonValue,observed:ComparisonValue|null,time:ReturnType<typeof observationTime>,pendingKinds:string[],resolution:ComparisonField['resolution'],pendingTarget:number|null=null){
  let state:ComparisonState='unknown',reason='not_observed';
  if(channel==='website')reason='local_source_no_independent_observation';
  else if(pendingKinds.length){state='pending';reason='own_operation_pending';}
  else if(time.freshness==='invalid')reason='observation_time_invalid';
  else if(time.freshness==='stale')reason='observation_stale';
  else if(observed!==null&&time.freshness==='fresh'){
   if(equal(target,observed)){state='match';reason='fresh_observation_matches';}
   else if(unit==='images')reason='provider_image_representation_requires_review';
   else{state='different';reason='fresh_observation_differs_cause_unknown';}
  }
  fields.push({key,channel,label,owner:'Inventory',unit,target,observed,state,reason,...time,pendingKinds,pendingTarget,resolution});
 }
 const missing=observationTime(null,now);
 field('websiteSalePrice','website','Web satış fiyatı','cents',row.websitePrice,null,missing,[],'price');
 field('websiteListPrice','website','Web liste fiyatı','cents',row.websiteListPrice,null,missing,[],'price');
 field('trendyolSalePrice','trendyol','Trendyol satış fiyatı','cents',row.trendyolPrice,nonnegative(row.observedPrice)?row.observedPrice:null,stockTime,pendingPrice,'price');
 field('trendyolListPrice','trendyol','Trendyol liste fiyatı','cents',row.trendyolListPrice,null,missing,pendingPrice,'price');
 field('trendyolQuantity','trendyol','Trendyol satılabilir adet hedefi','units',targetQuantity,nonnegative(row.observedQuantity)?row.observedQuantity:null,stockTime,pendingQuantity,'allocation',plannedQuantity);
 const website=targetContent(row,'website'),trendyol=targetContent(row,'trendyol');
 for(const channel of ['website','trendyol'] as const){const target=channel==='website'?website:trendyol,time=channel==='website'?missing:contentTime,pending=channel==='website'?[]:pendingContent;
  field(channel+'Title',channel,'Başlık','text',target.title,channel==='trendyol'&&text(remote.title,100)?remote.title:null,time,pending,null);
  field(channel+'Description',channel,'Açıklama','text',target.description,channel==='trendyol'&&text(remote.description,30000)?remote.description:null,time,pending,null);
  field(channel+'Images',channel,'Fotoğraf sırası','images',target.images,channel==='trendyol'&&pictures(remote.images)?remote.images:null,time,pending,null);
 }
 return {format:'zn-channel-comparison-v1' as const,companyId,actorId,productId:row.productId,variantId:row.variantId,sku:row.sku,barcode:row.barcode,readAt:new Date(now).toISOString(),freshnessSeconds:60,
  inventory:{balance:row.balance,reserved:row.reserved,safety:row.safety,allocatedCapacity:row.allocated,awaitingOrders:row.awaiting,suspended:row.suspended,websiteAvailable:row.suspended?0:Math.max(0,row.balance-row.reserved-row.safety-row.allocated),trendyolTarget:targetQuantity,allocationShortfall:row.awaiting>row.allocated},
  pending:{count:groups.reduce((sum,job)=>sum+job.count,0),kinds:[...new Set(groups.map(job=>job.kind))].sort()},fields,attribution:'not-established' as const,providerContacted:false as const,inventoryChanged:false as const};
}

@Injectable()
export class ChannelComparisonsService{
 constructor(@Inject(Db)private readonly db:Db){}
 async get(rawId:string,actor:Actor){
  const id=canonicalUuid(z.string().uuid().parse(rawId)),actorId=canonicalUuid(z.string().uuid().parse(actor.id)),company=await this.db.companyProfile();
  return this.db.tx(async c=>{
   await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
   if(!(await c.query('SELECT id FROM users WHERE id=$1 AND active=true',[actorId])).rowCount)throw new ForbiddenException('Etkin firma hesabıyla oturum açın.');
   const row=(await c.query(`SELECT p.id AS "productId",v.id AS "variantId",v.sku,v.barcode,p.name,p.description,p.images,p.website_override AS "websiteOverride",p.trendyol_override AS "trendyolOverride",
    v.price_cents AS "websitePrice",v.list_price_cents AS "websiteListPrice",v.trendyol_price_cents AS "trendyolPrice",v.trendyol_list_price_cents AS "trendyolListPrice",
    b.balance,b.reserved,b.safety,b.allocated,b.suspended,coalesce((SELECT sum(e.awaiting_quantity)::int FROM external_order_lines e WHERE e.variant_id=v.id),0) AS awaiting,
    l.observed_price_cents AS "observedPrice",l.observed_quantity AS "observedQuantity",l.verified_at AS "verifiedAt",to_jsonb(l)->'observed_content' AS "observedContent",to_jsonb(l)->>'observed_content_at' AS "observedContentAt"
    FROM variants v JOIN products p ON p.id=v.product_id JOIN inventory_balances b ON b.variant_id=v.id LEFT JOIN channel_listings l ON l.variant_id=v.id WHERE v.id=$1`,[id])).rows[0] as ComparisonRecord|undefined;
   if(!row)throw new NotFoundException('Varyant bulunamadı.');
   const jobs=(await c.query(`SELECT kind,count(*)::int AS count FROM sync_jobs WHERE (variant_id=$1 OR variant_id IS NULL AND product_id=$2) AND status=ANY($3::text[]) AND kind=ANY($4::text[]) GROUP BY kind ORDER BY kind`,[id,row.productId,COMPARISON_PENDING_STATES,relevantKinds])).rows as ComparisonJob[];
   const reduction=(await c.query(`SELECT payload->'quantity' AS quantity FROM sync_jobs WHERE variant_id=$1 AND kind='allocation_reduce' AND status=ANY($2::text[]) ORDER BY created_at DESC,id DESC LIMIT 1`,[id,COMPARISON_PENDING_STATES])).rows[0]?.quantity;
   return buildChannelComparison(row,jobs,reduction,company.id,actorId);
  });
 }
}
