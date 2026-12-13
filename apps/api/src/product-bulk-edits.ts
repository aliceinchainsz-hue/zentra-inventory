import {BadRequestException,ConflictException,GoneException,Inject,Injectable,NotFoundException} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {Db,audit,canonicalUuid,enqueue,hash,idempotent,type Tx} from './db.js';
import type {Actor} from './auth.js';
import {productQuery} from './catalog.js';
import {requireCapability} from './permissions.js';
import {activeReceiptOwner,invalidateProductReview} from './product-publication.js';
import {queueWebsiteProductChange} from './website-publication-events.js';
import {managedChannelMode} from './managed-channel-policy.js';
const amount=z.number().int().positive().max(100000000);
export const bulkChanges=z.object({category:z.string().trim().min(1).max(200).optional(),webPriceCents:amount.optional(),webListPriceCents:amount.optional(),trendyolPriceCents:amount.optional(),trendyolListPriceCents:amount.optional()}).strict().refine(input=>Object.keys(input).length>0,'En az bir değişiklik seçin.');
type Changes=z.infer<typeof bulkChanges>;
const inputSchema=z.object({productIds:z.array(z.string().uuid().transform(canonicalUuid)).min(1).max(500),changes:bulkChanges}).strict();
const stable=(v:unknown):unknown=>Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b)).map(([k,x])=>[k,stable(x)])):v;
const digest=(v:unknown)=>hash(JSON.stringify(stable(v)));
const stale=()=>new ConflictException({code:'BULK_EDIT_REVIEW_CHANGED',message:'Seçili ürün veya fiyat değişti. Eski incelemeyi kapatıp güncel kayıtları yeniden inceleyin.'});
type Prices={webPriceCents:number;webListPriceCents:number;trendyolPriceCents:number;trendyolListPriceCents:number};
type Item={id:string;name:string;modelCode:string;version:number;category:string;beforeCategory:string;variants:Array<{id:string;sku:string;barcode:string;version:number;before:Prices;after:Prices}>};
type Receipt={operationId:string;actorId:string;companyId:string;idempotencyKey:string;reviewToken:string;updatedProducts:number;updatedVariants:number;channelJobsQueued:number};
async function permit(c:Tx,actor:Actor,changes:Changes){
 if(changes.category!==undefined)await requireCapability(c,actor,'catalog.edit',{lock:true});
 if(Object.keys(changes).some(key=>key!=='category'))await requireCapability(c,actor,'price.edit',{lock:true});
}
@Injectable()
export class ProductBulkEditsService{
 constructor(@Inject(Db)private readonly db:Db){}
 private async items(c:Tx,ids:string[],changes:Changes):Promise<Item[]>{
  const rows=(await c.query(`${productQuery} WHERE p.id=ANY($1::uuid[]) GROUP BY p.id ORDER BY p.id`,[ids])).rows;
  if(rows.length!==ids.length)throw new NotFoundException('Seçili ürünlerden biri bulunamadı.');
  return rows.map(p=>({id:p.id,name:p.name,modelCode:p.model_code,version:p.version,beforeCategory:p.category,category:changes.category??p.category,variants:(p.variants as Record<string,unknown>[]).map(v=>{
   if(['priceCents','listPriceCents','trendyolPriceCents','trendyolListPriceCents'].some(field=>typeof v[field]!=='number'||!Number.isInteger(v[field])||Number(v[field])<=0))throw new ConflictException('Mevcut kanal fiyatları doğrulanamadı; hiçbir alan değiştirilmedi. Fiyat kaydını ayrıca inceleyin.');
   const before:Prices={webPriceCents:v.priceCents as number,webListPriceCents:v.listPriceCents as number,trendyolPriceCents:v.trendyolPriceCents as number,trendyolListPriceCents:v.trendyolListPriceCents as number},after={...before,...Object.fromEntries(Object.entries(changes).filter(([key])=>key!=='category'))};
   if(managedChannelMode()&&p.managed_origin===true){
    if(changes.webPriceCents!==undefined&&changes.trendyolPriceCents!==undefined&&changes.webPriceCents!==changes.trendyolPriceCents||changes.webListPriceCents!==undefined&&changes.trendyolListPriceCents!==undefined&&changes.webListPriceCents!==changes.trendyolListPriceCents)throw new BadRequestException('Yeni ürünlerde web ve Trendyol ortak fiyat kullanır; çelişen fiyatları düzeltin.');
    after.webPriceCents=after.trendyolPriceCents=changes.webPriceCents??changes.trendyolPriceCents??before.webPriceCents;
    after.webListPriceCents=after.trendyolListPriceCents=changes.webListPriceCents??changes.trendyolListPriceCents??before.webListPriceCents;
   }
   if(after.webListPriceCents<after.webPriceCents||after.trendyolListPriceCents<after.trendyolPriceCents)throw new BadRequestException(`${p.model_code}: liste fiyatı aynı kanalın satış fiyatından küçük olamaz.`);
   return {id:String(v.id),sku:String(v.sku),barcode:String(v.barcode),version:Number(v.version),before,after};
  }).sort((a,b)=>a.id.localeCompare(b.id))}));
 }
 async preview(raw:unknown,actor:Actor){
  const input=inputSchema.parse(raw),ids=[...new Set(input.productIds)].sort();if(ids.length!==input.productIds.length)throw new BadRequestException('Aynı ürün seçime iki kez eklenemez.');
  return this.db.tx(async c=>{
   await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');await permit(c,actor,input.changes);
   const items=await this.items(c,ids,input.changes),reviewToken=randomUUID(),snapshot={kind:'bulk-edit',ids,changes:input.changes,items};
   const expiry=(await c.query("INSERT INTO product_publication_reviews(id,actor_id,snapshot,expires_at) VALUES($1,$2,$3,now()+interval '10 minutes') RETURNING expires_at",[reviewToken,canonicalUuid(actor.id),JSON.stringify(snapshot)])).rows[0]!.expires_at;
   return {reviewToken,expiresAt:new Date(expiry).toISOString(),count:items.length,changes:input.changes,items};
  });
 }
 async commit(raw:unknown,actor:Actor,key:string|undefined):Promise<Receipt>{
  const input=z.object({reviewToken:z.string().uuid().transform(canonicalUuid)}).strict().parse(raw),company=await this.db.companyProfile(),scope=`product-bulk-edit:${canonicalUuid(actor.id)}`;
  return this.db.tx(async c=>{
   await activeReceiptOwner(c,actor);
   return idempotent(c,scope,key,input,async()=>{
    const review=(await c.query('SELECT *,expires_at>now() AS valid FROM product_publication_reviews WHERE id=$1 AND actor_id=$2 FOR UPDATE',[input.reviewToken,canonicalUuid(actor.id)])).rows[0];
    if(!review)throw new NotFoundException('Toplu düzenleme incelemesi bulunamadı.');
    if(!review.valid)throw new GoneException({code:'BULK_EDIT_REVIEW_EXPIRED',message:'İncelemenin süresi doldu; sonuç sorgusunda kayıt yoksa incelemeyi açıkça kapatıp yeniden hazırlayın.'});
    if(review.committed_at||review.invalidated_at)throw stale();
    const snapshot=review.snapshot as {kind:string;ids:string[];changes:Changes;items:Item[]};if(snapshot.kind!=='bulk-edit')throw new BadRequestException('İnceleme bu işleme ait değil.');
    await permit(c,actor,snapshot.changes);
    await c.query('SELECT id FROM products WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',[snapshot.ids]);
    await c.query('SELECT id FROM variants WHERE product_id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',[snapshot.ids]);
    const items=await this.items(c,snapshot.ids,snapshot.changes);if(digest(items)!==digest(snapshot.items))throw stale();
    const busy=await c.query("SELECT 1 FROM sync_jobs WHERE product_id=ANY($1::uuid[]) AND dispatch_token IS NOT NULL AND status NOT IN ('succeeded','superseded','manual_review') LIMIT 1",[snapshot.ids]);
    if(busy.rowCount)throw new ConflictException({code:'PRICE_PUBLISH_PENDING',message:'Gönderilmiş kanal işleminin sonucu netleşmeden toplu değişiklik uygulanamaz.'});
    const result:Receipt={operationId:randomUUID(),actorId:canonicalUuid(actor.id),companyId:company.id,idempotencyKey:key!,reviewToken:input.reviewToken,updatedProducts:0,updatedVariants:0,channelJobsQueued:0};
    for(const item of items){
     let changed=item.category!==item.beforeCategory;
     for(const variant of item.variants){
      if(digest(variant.before)===digest(variant.after))continue;changed=true;
      await c.query('UPDATE variants SET price_cents=$2,list_price_cents=$3,trendyol_price_cents=$4,trendyol_list_price_cents=$5,trendyol_price_linked=($2::int=$4::int AND $3::int=$5::int),version=version+1 WHERE id=$1',[variant.id,variant.after.webPriceCents,variant.after.webListPriceCents,variant.after.trendyolPriceCents,variant.after.trendyolListPriceCents]);
      const desired=(await c.query('SELECT trendyol_desired FROM products WHERE id=$1',[item.id])).rows[0]!.trendyol_desired;
      if(desired&&(variant.before.trendyolPriceCents!==variant.after.trendyolPriceCents||variant.before.trendyolListPriceCents!==variant.after.trendyolListPriceCents)){await enqueue(c,'price',item.id,variant.id,variant.version+1,{bulkOperationId:result.operationId});result.channelJobsQueued++;}
      await audit(c,actor.id,'variant.price.bulk',variant.id,{operationId:result.operationId,productId:item.id,before:variant.before,after:variant.after});result.updatedVariants++;
     }
     if(changed){await c.query('UPDATE products SET category=$2,version=version+1,updated_at=now() WHERE id=$1',[item.id,item.category]);await audit(c,actor.id,'product.edit.bulk',item.id,{operationId:result.operationId,before:{category:item.beforeCategory},after:{category:item.category},priceVariants:item.variants.filter(v=>digest(v.before)!==digest(v.after)).length});result.updatedProducts++;}
    }
    if(result.updatedProducts)await queueWebsiteProductChange(c,items.map(item=>item.id),actor.id,'bulk-edit:'+result.operationId);
    await c.query('UPDATE product_publication_reviews SET committed_at=now(),operation_id=$2 WHERE id=$1',[input.reviewToken,result.operationId]);return result;
   });
  }).catch(async error=>{if(error instanceof ConflictException&&(error.getResponse() as {code?:string}).code==='BULK_EDIT_REVIEW_CHANGED'){const saved=await invalidateProductReview(this.db,actor,scope,key,input.reviewToken,input);if(saved)return saved as Receipt;}throw error;});
 }
 async attempt(actor:Actor,rawKey:unknown){
  const key=z.string().uuid().parse(rawKey),company=await this.db.companyProfile(),scope=`product-bulk-edit:${canonicalUuid(actor.id)}`;
  return this.db.tx(async c=>{await c.query('SET TRANSACTION READ ONLY');await activeReceiptOwner(c,actor);await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`${scope}:${key}`]);const row=(await c.query('SELECT response FROM idempotency_records WHERE scope=$1 AND key=$2',[scope,key])).rows[0];return {state:row?'committed':'unconfirmed',actorId:canonicalUuid(actor.id),companyId:company.id,idempotencyKey:key,...(row?{result:row.response}:{})};});
 }
}
