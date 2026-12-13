import { Injectable, Inject, NotFoundException, ConflictException, BadRequestException, ForbiddenException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Db, audit, enqueue, idempotent, canonicalUuid, type Tx } from './db.js';
import {requireCapability} from './permissions.js';
import {queueWebsiteProductChange} from './website-publication-events.js';
import {trendyolMappingInput,validateNewProductMappings} from './trendyol-product-fields.js';
import type { Actor } from './auth.js';
import { validCatalogImage } from './catalog-image.js';
import { PriceUpdatesService } from './price-updates.js';
import { ProductEditsService } from './product-edits.js';
import { proposeVariantIdentity,managedVariantIdentity,managedSku } from './variant-identity.js';
import {admitNewManagedProduct,managedChannelMode,managedCreateInput} from './managed-channel-policy.js';
const money=z.number().int().positive().max(100000000);
const imageUrl=z.string().max(2048).refine(validCatalogImage,'Kimlik bilgisi içermeyen geçerli HTTPS görsel adresi veya yerel /images/ dosyası gerekli.');
const validTrendyolPrices=(v:{priceCents:number;listPriceCents?:number;trendyolPriceCents?:number;trendyolListPriceCents?:number})=>(v.trendyolListPriceCents??v.trendyolPriceCents??v.listPriceCents??v.priceCents)>=(v.trendyolPriceCents??v.priceCents);
const variantInput=z.object({sku:z.string().trim().min(1).max(100),barcode:z.string().min(1).max(40).regex(/^[\p{L}\p{N}._-]+$/u),options:z.record(z.string().max(40),z.string().max(100)).default({}),priceCents:money,listPriceCents:money.optional(),trendyolPriceCents:money.optional(),trendyolListPriceCents:money.optional(),vatRate:z.union([z.literal(0),z.literal(1),z.literal(10),z.literal(20)]).default(20),origin:z.string().regex(/^[A-Z]{2}$/).default('TR'),initialStock:z.number().int().min(0).max(1000000).default(0),trendyolMapping:trendyolMappingInput.optional()}).strict().refine(v=>(v.listPriceCents??v.priceCents)>=v.priceCents,'Liste fiyatı satış fiyatından küçük olamaz.').refine(validTrendyolPrices,'Trendyol liste fiyatı satış fiyatından küçük olamaz.');
const {initialStock:_initialStock,trendyolMapping:_createMapping,...variantFields}=variantInput.shape;
export const createVariantSchema=z.object({...variantFields,sku:z.string().min(1).max(100).refine(value=>value.trim().length>0,'SKU boş olamaz.'),version:z.number().int().positive()}).strict().refine(v=>(v.listPriceCents??v.priceCents)>=v.priceCents,'Liste fiyatı satış fiyatından küçük olamaz.').refine(validTrendyolPrices,'Trendyol liste fiyatı satış fiyatından küçük olamaz.');
export const publicationInput=z.object({website:z.boolean(),trendyol:z.boolean()}).strict();
export const channelContentInput=z.object({title:z.string().trim().min(2).max(100).optional(),description:z.string().max(30000).optional(),images:z.array(imageUrl).min(1).max(8).optional()}).strict();
export const createProductSchema=z.object({name:z.string().trim().min(2).max(100),description:z.string().max(30000).default(''),brand:z.string().trim().min(1).max(100),category:z.string().trim().min(1).max(200),modelCode:z.string().trim().min(1).max(40),images:z.array(imageUrl).max(8).default([]),variants:z.array(variantInput).min(1).max(200),publication:publicationInput.optional(),channelOverrides:z.object({website:channelContentInput.optional(),trendyol:channelContentInput.optional()}).strict().optional()}).strict();
export async function createProductInTransaction(c:Tx,i:z.infer<typeof createProductSchema>,actor:Actor):Promise<{id:string}>{
 await requireCapability(c,actor,'catalog.edit',{lock:true});
 await requireCapability(c,actor,'price.edit',{lock:true});
 if(i.variants.some(v=>v.initialStock!==0))await requireCapability(c,actor,'stock.adjust',{lock:true});
 const publication=i.publication??{website:false,trendyol:false};
 if(publication.website||publication.trendyol){await requireCapability(c,actor,'channel.publish',{lock:true});if(!i.images.length)throw new BadRequestException('Yayın tercihi için en az bir ürün fotoğrafı gerekli. Ürünü yalnız Inventory olarak kaydedebilirsiniz.');}
 if(managedChannelMode())i={...i,variants:await Promise.all(i.variants.map(async v=>({...v,...await managedVariantIdentity(c,i.modelCode,v.options,v.sku,v.barcode)})))};
 if(managedChannelMode()&&(new Set(i.variants.map(v=>v.sku)).size!==i.variants.length||new Set(i.variants.map(v=>v.barcode)).size!==i.variants.length))throw new BadRequestException('Aynı renk-beden veya barkod iki kez eklenemez; varyantları kontrol edin.');
 await validateNewProductMappings(c,i);
 const id=randomUUID();
 await c.query('INSERT INTO products(id,name,description,brand,category,model_code,images) VALUES($1,$2,$3,$4,$5,$6,$7)',[id,i.name,i.description,i.brand,i.category,i.modelCode,JSON.stringify(i.images)]);
 await admitNewManagedProduct(c,id,actor);
 for(const input of i.variants){const v={...input};
 const vid=randomUUID();await c.query('INSERT INTO variants(id,product_id,sku,barcode,options,price_cents,list_price_cents,vat_rate,origin,trendyol_price_cents,trendyol_list_price_cents) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',[vid,id,v.sku,v.barcode,JSON.stringify(v.options),v.priceCents,v.listPriceCents??v.priceCents,v.vatRate,v.origin,v.trendyolPriceCents??v.priceCents,v.trendyolListPriceCents??v.trendyolPriceCents??v.listPriceCents??v.priceCents]);
  await c.query('INSERT INTO inventory_balances(variant_id,balance) VALUES($1,$2)',[vid,v.initialStock]);
  await c.query("INSERT INTO inventory_movements(id,variant_id,kind,delta,balance_after,reference,reason,actor_id) VALUES($1,$2,'opening',$3,$3,$4,'Ürün oluşturulurken başlangıç bakiyesi',$5)",[randomUUID(),vid,v.initialStock,id,actor.id]);
  await c.query('INSERT INTO channel_listings(variant_id) VALUES($1)',[vid]);
  if(v.trendyolMapping)await c.query('UPDATE channel_listings SET mapping=$2 WHERE variant_id=$1',[vid,JSON.stringify(v.trendyolMapping)]);
 }
 if(i.channelOverrides)await c.query('UPDATE products SET website_override=$2,trendyol_override=$3 WHERE id=$1',[id,JSON.stringify(i.channelOverrides.website??{}),JSON.stringify(i.channelOverrides.trendyol??{})]);
 if(publication.website||publication.trendyol){
  await c.query("UPDATE products SET website_published=$2,trendyol_desired=$3,status=CASE WHEN $2 THEN 'active' ELSE status END WHERE id=$1",[id,publication.website,publication.trendyol]);
  if(publication.trendyol&&!managedChannelMode())await enqueue(c,'publish',id,null,1);
 }
 await queueWebsiteProductChange(c,[id],actor.id,'product-create:'+id,{includeTrendyolMedia:true});
 await audit(c,actor.id,'product.create',id,{name:i.name,variants:i.variants.length,publication});return {id};
}
export const productQuery=`SELECT p.*,${managedChannelMode()?'EXISTS(SELECT 1 FROM managed_products managed_origin WHERE managed_origin.product_id=p.id) AS managed_origin,':''}COALESCE(jsonb_agg(jsonb_build_object(
 'id',v.id,'sku',v.sku,'barcode',v.barcode,'options',v.options,'priceCents',v.price_cents,
 'listPriceCents',v.list_price_cents,'trendyolPriceCents',v.trendyol_price_cents,'trendyolPriceLinked',v.trendyol_price_linked,'trendyolListPriceCents',v.trendyol_list_price_cents,'vatRate',v.vat_rate,'origin',v.origin,'version',v.version,
 'balance',b.balance,'reserved',b.reserved,'safety',b.safety,'allocated',b.allocated,
 'suspended',b.suspended,'available',CASE WHEN b.suspended THEN 0 ELSE greatest(0,b.balance-b.reserved-b.safety-b.allocated) END,
 'trendyolStatus',coalesce(l.observed_state,'not_connected')) ORDER BY v.sku) FILTER(WHERE v.id IS NOT NULL),'[]') AS variants
 FROM products p LEFT JOIN variants v ON v.product_id=p.id LEFT JOIN inventory_balances b ON b.variant_id=v.id
 LEFT JOIN channel_listings l ON l.variant_id=v.id`;
export function productDto(p:Record<string,unknown>){return {...(p.managed_origin===true?{managedNewProduct:true}:{}),id:p.id,name:p.name,description:p.description,brand:p.brand,category:p.category,modelCode:p.model_code,status:p.status,inventoryArchived:p.inventory_archived??false,websitePublished:p.website_published,trendyolDesired:p.trendyol_desired,trendyolContentPending:p.trendyol_content_pending??false,channelOverrides:{website:p.website_override??{},trendyol:p.trendyol_override??{}},images:p.images,version:p.version,variants:p.variants,createdAt:p.created_at};}
@Injectable()
export class CatalogService {
 constructor(@Inject(Db)private readonly db:Db){}
 async createAttempt(actor:Actor,rawKey:unknown){
  const parsed=z.string().uuid().safeParse(rawKey);if(!parsed.success)throw new BadRequestException('Geçerli işlem anahtarı gerekli.');
  const actorId=canonicalUuid(actor.id),key=canonicalUuid(parsed.data),scope=`product-create:${actorId}`;
  const saved=await this.db.tx(async c=>{
   await c.query('SET TRANSACTION READ ONLY');
   await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`${scope}:${key}`]);
   const record=(await c.query('SELECT response,request_hash FROM idempotency_records WHERE scope=$1 AND key=$2',[scope,key])).rows[0];
   if(!record)return null;const result=z.object({id:z.string().uuid()}).strict().safeParse(record.response);
   if(!result.success||typeof record.request_hash!=='string'||!/^[a-f0-9]{64}$/.test(record.request_hash))throw new ConflictException('Ürün makbuzu doğrulanamadı; işlem anahtarını koruyun.');return {id:result.data.id,requestHash:record.request_hash};
  });
  return saved?{state:'committed' as const,actorId,idempotencyKey:key,requestHash:saved.requestHash,product:await this.get(saved.id)}:{state:'unconfirmed' as const,actorId,idempotencyKey:key};
 }
 async list(search='',store=false){
  const result=await this.db.query(`${productQuery} WHERE ($1='' OR p.name ILIKE $2 OR p.category ILIKE $2 OR EXISTS(SELECT 1 FROM variants sv WHERE sv.product_id=p.id AND (sv.sku ILIKE $2 OR sv.barcode ILIKE $2))) ${store?"AND p.website_published=true AND p.status='active'":''} GROUP BY p.id ORDER BY p.created_at DESC LIMIT 500`,[search,`%${search}%`]);
  const items=result.rows.map(row=>{const item=productDto(row),override=store?row.website_override:null;return override&&typeof override==='object'?{...item,name:override.title??item.name,description:override.description??item.description,images:override.images??item.images}:item;});
  return {items:store?items.map(p=>({id:p.id,name:p.name,description:p.description,brand:p.brand,category:p.category,modelCode:p.modelCode,images:p.images,status:p.status,websitePublished:p.websitePublished,variants:(p.variants as Record<string,unknown>[]).map(v=>({id:v.id,sku:v.sku,barcode:v.barcode,options:v.options,priceCents:v.priceCents,listPriceCents:v.listPriceCents,vatRate:v.vatRate,origin:v.origin,available:v.available}))})):items};
 }
  async get(id:string){id=canonicalUuid(id);const r=await this.db.query(`${productQuery} WHERE p.id=$1 GROUP BY p.id`,[id]);if(!r.rowCount)throw new NotFoundException('Ürün bulunamadı.');return productDto(r.rows[0]);}
 async identityProposal(id:string,raw:unknown){
  const input=z.object({color:z.string().trim().min(1).max(100),size:z.string().trim().min(1).max(100)}).strict().parse(raw);
  const product=await this.get(id);
  if(product.status==='archived'||product.inventoryArchived)throw new ConflictException('Arşivlenmiş ürüne varyant eklenemez.');
  const proposal=proposeVariantIdentity(String(product.modelCode),input.color,input.size);
  if(managedChannelMode())proposal.sku=managedSku(String(product.modelCode),input);
  if((await this.db.query('SELECT 1 FROM variants WHERE sku=$1 OR barcode=$2',[proposal.sku,proposal.barcode])).rowCount)
   throw new ConflictException('Bu renk/beden kodu zaten kullanılıyor; mevcut varyantı kontrol edin.');
  return {productId:product.id,...proposal};
 }
 async create(raw:unknown,actor:Actor,key:string|undefined){
  const i=createProductSchema.parse(managedCreateInput(raw));
   const r=await this.db.tx(c=>idempotent(c,`product-create:${canonicalUuid(actor.id)}`,key,managedChannelMode()?raw:i,()=>createProductInTransaction(c,i,actor)));return this.get(r.id);
 }
 async addVariant(rawId:string,raw:unknown,actor:Actor,key:string|undefined){
  const id=canonicalUuid(z.string().uuid().parse(rawId)),prepared=managedCreateInput({variants:[raw]}) as {variants:unknown[]},i=createVariantSchema.parse(managedChannelMode()?prepared.variants[0]:raw);
  if(!['admin','operator'].includes(actor.role))throw new ForbiddenException('Ürün yönetimi yetkisi gerekli.');
  // Version guards a first execution. A committed intent remains recoverable after refresh or later edits.
  const {version,...intent}=i;
  return this.db.tx(c=>idempotent(c,`variant-create:${canonicalUuid(actor.id)}:${id}`,key,intent,async()=>{
   await requireCapability(c,actor,'catalog.edit',{lock:true});await requireCapability(c,actor,'price.edit',{lock:true});
   const p=(await c.query('SELECT * FROM products WHERE id=$1 FOR UPDATE',[id])).rows[0];
   if(!p)throw new NotFoundException('Ürün bulunamadı.');
   if(p.status==='archived'||p.inventory_archived)throw new ConflictException('Arşivlenmiş ürüne varyant eklenemez.');
   if(p.version!==version)throw new ConflictException('Ürün başka bir işlemde değişti; yenileyin.');
   if(managedChannelMode())Object.assign(i,await managedVariantIdentity(c,p.model_code,i.options,i.sku,i.barcode));
   if(Number((await c.query('SELECT count(*) AS n FROM variants WHERE product_id=$1',[id])).rows[0].n)>=200)throw new ConflictException('Bir ürün en fazla 200 varyant içerebilir.');
   // Dispatch takes a shared product lock; its committed intent must be settled before the variant set changes.
   const dispatched=await c.query("SELECT 1 FROM sync_jobs WHERE product_id=$1 AND variant_id IS NULL AND kind IN ('publish','archive') AND dispatch_token IS NOT NULL AND status NOT IN ('succeeded','superseded','manual_review') LIMIT 1",[id]);
   if(dispatched.rowCount)throw new ConflictException('Gönderilmiş dış ürün işleminin sonucu önce kontrol edilmeli; şu an varyant eklenemez.');
   const vid=randomUUID(),listPriceCents=i.listPriceCents??i.priceCents;
   await c.query('INSERT INTO variants(id,product_id,sku,barcode,options,price_cents,list_price_cents,vat_rate,origin,trendyol_price_cents,trendyol_list_price_cents) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',[vid,id,i.sku,i.barcode,JSON.stringify(i.options),i.priceCents,listPriceCents,i.vatRate,i.origin,i.trendyolPriceCents??i.priceCents,i.trendyolListPriceCents??i.trendyolPriceCents??listPriceCents]);
   await c.query('INSERT INTO inventory_balances(variant_id,balance) VALUES($1,0)',[vid]);
   await c.query('INSERT INTO channel_listings(variant_id) VALUES($1)',[vid]);
   await c.query("INSERT INTO inventory_movements(id,variant_id,kind,delta,balance_after,reference,reason,actor_id) VALUES($1,$2,'opening',0,0,$3,'Mevcut ürüne varyant eklenirken sıfır başlangıç bakiyesi',$4)",[randomUUID(),vid,id,actor.id]);
   await c.query('UPDATE products SET version=version+1,updated_at=now() WHERE id=$1',[id]);
   await queueWebsiteProductChange(c,[id],actor.id,'variant-create:'+vid,{includeTrendyolMedia:true});
   await audit(c,actor.id,'variant.create',vid,{productId:id,sku:i.sku,barcode:i.barcode,options:i.options,initialStock:0});
   return {productId:id,version:p.version+1,variant:{id:vid,sku:i.sku,barcode:i.barcode,options:i.options,priceCents:i.priceCents,listPriceCents,trendyolPriceCents:i.trendyolPriceCents??i.priceCents,trendyolListPriceCents:i.trendyolListPriceCents??i.trendyolPriceCents??listPriceCents,vatRate:i.vatRate,origin:i.origin,balance:0,reserved:0,safety:0,allocated:0,available:0,version:1,trendyolStatus:'not_connected'}};
  }));
 }
  async edit(id:string,raw:unknown,actor:Actor,key:string|undefined){
   return new ProductEditsService(this.db).update(id,raw,actor,key);
  }
   async publish(id:string,raw:unknown,actor:Actor,key:string|undefined){
   id=canonicalUuid(id);
  const i=z.object({channel:z.enum(['website','trendyol']),publish:z.boolean()}).strict().parse(raw);
   return this.db.tx(c=>idempotent(c,`publish:${canonicalUuid(actor.id)}:${id}`,key,i,async()=>{
   await requireCapability(c,actor,'channel.publish',{lock:true});
   const p=(await c.query('SELECT * FROM products WHERE id=$1 FOR UPDATE',[id])).rows[0];if(!p)throw new NotFoundException();
   const wasPublished=Boolean(i.channel==='website'?p.website_published:p.trendyol_desired),enabling=i.publish&&!wasPublished;
   if(enabling){
    if(p.inventory_archived||p.status==='archived')throw new ConflictException('Yerel arşivdeki ürün yeni bir kanalda yayımlanmadan önce arşivden çıkarılmalı.');
    if(!p.name||!p.brand||!p.category||!p.model_code||!Array.isArray(p.images)||!p.images.length)throw new BadRequestException('Yayın için ad, marka, kategori, model kodu ve en az bir fotoğraf gerekli.');
    const variants=(await c.query('SELECT barcode,price_cents,trendyol_price_cents FROM variants WHERE product_id=$1 ORDER BY id FOR SHARE',[id])).rows;
    if(!variants.length||variants.some(v=>!v.barcode||!Number.isInteger(v.price_cents)||v.price_cents<=0||!Number.isInteger(v.trendyol_price_cents)||v.trendyol_price_cents<=0))throw new BadRequestException('Yayın için varyant, barkod ve kanal fiyatlarını tamamlayın.');
   }
   if(i.channel==='website')await c.query("UPDATE products SET website_published=$2,status=CASE WHEN $2 THEN 'active' ELSE status END,version=version+1,updated_at=now() WHERE id=$1",[id,i.publish]);
   else{await c.query('UPDATE products SET trendyol_desired=$2,version=version+1,updated_at=now() WHERE id=$1',[id,i.publish]);if(!managedChannelMode())await enqueue(c,i.publish?'publish':'archive',id,null,p.version+1);}
   await queueWebsiteProductChange(c,[id],actor.id,`publish:${actor.id}:${id}:${key}`,{force:i.channel==='website',includeTrendyolMedia:true});
   await audit(c,actor.id,`publish.${i.channel}`,id,{...i,before:wasPublished,after:i.publish});return {ok:true,channel:i.channel,state:i.channel==='website'?(i.publish?'published':'unpublished'):'pending'};
  }));
 }
  async archive(id:string,actor:Actor,key:string|undefined){id=canonicalUuid(id);return this.db.tx(c=>idempotent(c,`archive:${canonicalUuid(actor.id)}:${id}`,key,{},async()=>{
  const p=(await c.query('SELECT * FROM products WHERE id=$1 FOR UPDATE',[id])).rows[0];if(!p)throw new NotFoundException();
  await requireCapability(c,actor,'catalog.edit',{lock:true});
  if(p.inventory_archived)return {ok:true};
  await c.query("UPDATE products SET inventory_archived=true,version=version+1,updated_at=now() WHERE id=$1",[id]);
  await audit(c,actor.id,'product.archive.local',id,{before:{inventoryArchived:false},after:{inventoryArchived:true},websitePublished:p.website_published,trendyolDesired:p.trendyol_desired,channelsChanged:false});return {ok:true};
 }));}
  async price(id:string,raw:unknown,actor:Actor,key:string|undefined){
  return new PriceUpdatesService(this.db).update(id,raw,actor,key);
 }
}
