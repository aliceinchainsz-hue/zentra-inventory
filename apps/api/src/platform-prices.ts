import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import type { Actor } from './auth.js';
import { requireCapability } from './permissions.js';
import {queueWebsiteProductChange} from './website-publication-events.js';
import { Db, audit, canonicalUuid, enqueue, hash, idempotent } from './db.js';
import {managedChannelMode} from './managed-channel-policy.js';

const cents=z.number().int().min(1).max(100_000_000);
const uuid=z.string().uuid().transform(canonicalUuid);
const prices=z.object({websitePriceCents:cents,websiteListPriceCents:cents,trendyolPriceCents:cents,trendyolListPriceCents:cents}).strict();
const priceOrder=(p:z.infer<typeof prices>)=>p.websiteListPriceCents>=p.websitePriceCents&&p.trendyolListPriceCents>=p.trendyolPriceCents;
export const platformPriceInput=prices.extend({version:z.number().int().positive().max(2_147_483_646)}).refine(priceOrder,'Her platformda liste fiyatı satış fiyatından küçük olamaz.');
const snapshot=prices.extend({version:z.number().int().positive().max(2_147_483_647),productVersion:z.number().int().positive().max(2_147_483_647)}).refine(priceOrder);
const priceNames=['websitePriceCents','websiteListPriceCents','trendyolPriceCents','trendyolListPriceCents'] as const;
const receipt=z.object({ok:z.literal(true),actorId:uuid,variantId:uuid,productId:uuid,idempotencyKey:uuid,changed:z.boolean(),before:snapshot,after:snapshot}).refine(r=>r.after.version===r.before.version+(r.changed?1:0)&&r.after.productVersion===r.before.productVersion+(r.changed?1:0)&&r.changed===priceNames.some(name=>r.before[name]!==r.after[name]));
type Snapshot=z.infer<typeof snapshot>;
const scope=(actor:string,variant:string)=>`platform-prices:${actor}:${variant}`;
function readSnapshot(v:Record<string,unknown>,productVersion:number):Snapshot{return snapshot.parse({websitePriceCents:v.price_cents,websiteListPriceCents:v.list_price_cents,trendyolPriceCents:v.trendyol_price_cents,trendyolListPriceCents:v.trendyol_list_price_cents,version:v.version,productVersion});}
function operationKey(value:unknown){const parsed=uuid.safeParse(value);if(!parsed.success)throw new BadRequestException('Geçerli Idempotency-Key gerekli.');return parsed.data;}

@Injectable()
export class PlatformPricesService {
 constructor(@Inject(Db)private readonly db:Db){}
 async update(rawId:unknown,raw:unknown,actor:Actor,rawKey:unknown){
  const variantId=uuid.parse(rawId),actorId=uuid.parse(actor.id),key=operationKey(rawKey),input=platformPriceInput.parse(raw);
  const {version,...intent}=input;
  return this.db.tx(async c=>{
   await requireCapability(c,actor,'price.edit',{lock:true});
   const result=await idempotent(c,scope(actorId,variantId),key,intent,async()=>{
    const parentId=(await c.query('SELECT product_id FROM variants WHERE id=$1',[variantId])).rows[0]?.product_id;
    if(!parentId)throw new NotFoundException('Varyant bulunamadı.');
    const parent=(await c.query('SELECT id,version FROM products WHERE id=$1 FOR UPDATE',[parentId])).rows[0];
    const variant=(await c.query('SELECT * FROM variants WHERE id=$1 FOR UPDATE',[variantId])).rows[0];
    if(!parent||!variant)throw new NotFoundException('Varyant bulunamadı.');
    if(variant.version!==version)throw new ConflictException('Varyant değişti. Güncel fiyatları inceleyip aynı fiyat isteğini yeniden değerlendirin.');
    const before=readSnapshot(variant,parent.version);
    if(managedChannelMode()&&(await c.query('SELECT 1 FROM managed_products WHERE product_id=$1',[parentId])).rowCount&&(intent.websitePriceCents!==intent.trendyolPriceCents||intent.websiteListPriceCents!==intent.trendyolListPriceCents))throw new BadRequestException('Bu yeni üründe web ve Trendyol ortak fiyat kullanır. Ortak fiyatı inceleyin.');
    const changed=Object.entries(intent).some(([name,value])=>before[name as keyof typeof intent]!==value);
    if(!changed)return {ok:true as const,actorId,variantId,productId:parentId,idempotencyKey:key,changed:false,before,after:before};
    if(parent.version>=2_147_483_647)throw new ConflictException('Ürün sürüm sınırına ulaştı.');
    if((await c.query("SELECT 1 FROM sync_jobs WHERE product_id=$1 AND kind='publish' AND dispatch_token IS NOT NULL AND status NOT IN ('succeeded','superseded','manual_review') LIMIT 1",[parentId])).rowCount)throw new ConflictException('Gönderilmiş ürün yayını sonuçlanmadan fiyatlar değiştirilemez.');
    await c.query('UPDATE variants SET price_cents=$2,list_price_cents=$3,trendyol_price_cents=$4,trendyol_list_price_cents=$5,trendyol_price_linked=($2::int=$4::int AND $3::int=$5::int),version=version+1 WHERE id=$1',[variantId,intent.websitePriceCents,intent.websiteListPriceCents,intent.trendyolPriceCents,intent.trendyolListPriceCents]);
    await c.query('UPDATE products SET version=version+1,updated_at=now() WHERE id=$1',[parentId]);
    await queueWebsiteProductChange(c,[parentId],actor.id,`platform-price:${actor.id}:${variantId}:${key}`);
    const after={...intent,version:before.version+1,productVersion:before.productVersion+1};
    await audit(c,actorId,'variant.platform-prices',variantId,{before,after});
    if(before.trendyolPriceCents!==after.trendyolPriceCents||before.trendyolListPriceCents!==after.trendyolListPriceCents)await enqueue(c,'price',parentId,variantId,after.version);
    return {ok:true as const,actorId,variantId,productId:parentId,idempotencyKey:key,changed:true,before,after};
   });
   const parsed=receipt.safeParse(result);
   if(!parsed.success||parsed.data.actorId!==actorId||parsed.data.variantId!==variantId||parsed.data.idempotencyKey!==key||priceNames.some(name=>parsed.data.after[name]!==intent[name]))throw new ConflictException('Fiyat makbuzu doğrulanamadı; işlem anahtarını koruyun.');
   return parsed.data;
  });
 }
 async attempt(rawId:unknown,actor:Actor,rawKey:unknown){
  const variantId=uuid.parse(rawId),actorId=uuid.parse(actor.id),key=operationKey(rawKey);
  return this.db.tx(async c=>{
   await c.query('SET TRANSACTION READ ONLY');
   await requireCapability(c,actor,'price.edit');
   await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`${scope(actorId,variantId)}:${key}`]);
   await requireCapability(c,actor,'price.edit');
   const old=(await c.query('SELECT request_hash,CASE WHEN octet_length(response::text)<=16384 THEN response ELSE NULL END AS response FROM idempotency_records WHERE scope=$1 AND key=$2',[scope(actorId,variantId),key])).rows[0];
   if(!old)return {state:'unconfirmed' as const,actorId,variantId,idempotencyKey:key};
   const result=receipt.safeParse(old.response);
   if(!result.success||result.data.actorId!==actorId||result.data.variantId!==variantId||result.data.idempotencyKey!==key)throw new ConflictException('Fiyat makbuzu doğrulanamadı; işlem anahtarını koruyun.');
   const recorded=result.data.after;
   if(hash(JSON.stringify({trendyolListPriceCents:recorded.trendyolListPriceCents,trendyolPriceCents:recorded.trendyolPriceCents,websiteListPriceCents:recorded.websiteListPriceCents,websitePriceCents:recorded.websitePriceCents}))!==old.request_hash)throw new ConflictException('Fiyat makbuzu özgün işlemle eşleşmedi.');
   return {state:'committed' as const,actorId,variantId,idempotencyKey:key,result:result.data};
  });
 }
}
