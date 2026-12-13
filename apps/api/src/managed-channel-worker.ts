import {assertEmptyCreateLookup} from './channels/create-absence.js';
import {confirmCurrentBrand} from './channels/brand-identity.js';
import {ConflictException} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import {Db,type Tx} from './db.js';
import {assertIntegration} from './company-integration.js';
import {managedChannelMode} from './managed-channel-policy.js';
import {managedProduct,managedDesired,managedHash,managedCreatePlan,managedContentPlan,type ManagedSnapshot} from './managed-product-plan.js';
import {AmbiguousWriteError,TrendyolError,TrendyolValidationError,asObject,approvedContents,contentMatches,type TrendyolClient,type CreateProductInput,type BatchResult,type TrendyolSettings,type ApprovedContentUpdate} from './channels/index.js';
import type {ChannelRuntimePort} from './channel-runtime-port.js';
import type {WebsitePublicationPort} from './website-publication-worker.js';

import {chooseManagedStock,verifySubmittedCreate} from './managed-sync-evidence.js';

type Job={id:string;product_id:string;revision:string|number;status:string;phase:string;lease_token:string;dispatch_token:string|null;dispatch_kind:string|null;dispatch_payload:Record<string,unknown>|null;batch_id:string|null;created_at:Date;attempts:number;result:BatchResult|null};
type Observed={modelCode?:string;brand?:string;category?:string;barcodes?:string[];contentIds?:number[];identities?:ReturnType<typeof identities>;identityHash?:string;contentHash?:string;priceHash?:string;stockHash?:string;archived?:boolean};
type Plan={operation:'create'|'content'|'price'|'stock'|'archive';items:Record<string,unknown>[];snapshot:ManagedSnapshot;references?:Awaited<ReturnType<typeof managedCreatePlan>>['references'];after:Observed;identityHash:string};
const identities=(s:ManagedSnapshot)=>s.variants.map(v=>({barcode:v.barcode,sku:v.sku,origin:v.origin,vat:v.vat_rate,mapping:v.mapping}));
const identityHash=(s:ManagedSnapshot)=>managedHash({model:s.product.model_code,brand:s.product.brand,category:s.product.category,variants:identities(s)});
const payloadBarcodes=(job:Job)=>Array.isArray(job.dispatch_payload?.items)?job.dispatch_payload.items.map(v=>String(asObject(v).barcode)).filter(v=>v!=='undefined'):[];
// Thrown exclusively by the local pre-transport guard, including the post-quota recheck.
class ManagedPositiveStockNotSent extends Error {}
export class ManagedChannelWorker{
 constructor(private readonly db:Db,private readonly runtime:ChannelRuntimePort,private readonly website?:WebsitePublicationPort,private readonly now:()=>number=Date.now){}
 private scope(s:ManagedSnapshot,operations:string[]):NonNullable<TrendyolSettings['writeScope']>{const observed=s.product.observed_snapshot as Observed;return{operations,barcodes:s.variants.map(v=>v.barcode),modelCodes:[s.product.model_code],contentIds:observed.contentIds??[]};}
 private async claim(readOnly:boolean):Promise<Job|null>{return this.db.tx(async c=>{
  await c.query(`UPDATE managed_channel_jobs SET status=CASE WHEN batch_id IS NOT NULL THEN 'polling' WHEN dispatch_token IS NOT NULL THEN 'unknown' ELSE 'pending' END,lease_token=NULL,lease_until=NULL,last_error=CASE WHEN dispatch_token IS NOT NULL AND batch_id IS NULL THEN 'Dış sonuç belirsiz; otomatik tekrar yapılmadı.' ELSE last_error END,updated_at=now() WHERE status IN ('processing','dispatching') AND lease_until<now() AND product_id IN(SELECT product_id FROM managed_products WHERE company_id=$1)`,[this.runtime.identity.companyId]);
  await c.query(`UPDATE managed_channel_jobs old SET status='superseded',updated_at=now() WHERE old.status IN ('pending','blocked') AND old.dispatch_token IS NULL AND old.product_id IN(SELECT product_id FROM managed_products WHERE company_id=$1) AND EXISTS(SELECT 1 FROM managed_channel_jobs newer WHERE newer.product_id=old.product_id AND newer.revision>old.revision)`,[this.runtime.identity.companyId]);
  const token=randomUUID();return(await c.query(`WITH chosen AS (SELECT j.id FROM managed_channel_jobs j JOIN managed_products m ON m.product_id=j.product_id WHERE m.company_id=$3 AND j.status IN ('pending','polling','verifying') AND j.next_attempt_at<=now() AND ($2::boolean=false OR j.status IN ('polling','verifying')) AND NOT EXISTS(SELECT 1 FROM managed_channel_jobs busy WHERE busy.product_id=j.product_id AND busy.id<>j.id AND busy.status IN ('processing','dispatching','polling','verifying','unknown','manual_review')) ORDER BY CASE WHEN j.status IN ('polling','verifying') THEN 0 ELSE 1 END,j.created_at,j.id LIMIT 1 FOR UPDATE OF j SKIP LOCKED) UPDATE managed_channel_jobs j SET status='processing',lease_token=$1,lease_until=now()+interval '90 seconds',attempts=attempts+1,updated_at=now() FROM chosen WHERE j.id=chosen.id RETURNING j.*`,[token,readOnly,this.runtime.identity.companyId])).rows[0] as Job|undefined??null;
 });}
 private async finish(job:Job,status:string,message:string|null,delay=0){await this.db.query("UPDATE managed_channel_jobs SET status=$3,last_error=$4,lease_token=NULL,lease_until=NULL,next_attempt_at=now()+$5*interval '1 second',updated_at=now() WHERE id=$1 AND lease_token=$2",[job.id,job.lease_token,status,message,delay]);}
 private async ordersFresh(){
  const progress=(await this.db.query('SELECT value FROM system_state WHERE key=$1',[`trendyol_managed_order_poll:${this.runtime.identity.environment}:${this.runtime.identity.sellerId}`])).rows[0]?.value;
  const now=this.now();return Boolean(progress&&progress.window===null&&Number.isFinite(progress.completedThrough)&&progress.completedThrough>=now-60000&&progress.completedThrough<=now);
 }
 private async assertCurrent(job:Job){const result=await this.db.query(`UPDATE managed_channel_jobs j SET lease_until=now()+interval '90 seconds' FROM managed_products m WHERE j.id=$1 AND m.product_id=j.product_id AND m.revision=$3 AND j.lease_token=$2 AND j.lease_until>now() RETURNING j.id`,[job.id,job.lease_token,job.revision]);if(!result.rowCount)throw new TrendyolError('VALIDATION','Yeni ürün gönderiminden önce yerel kayıt değişti.');
  if(job.dispatch_token&&job.dispatch_kind==='stock'&&Array.isArray(job.dispatch_payload?.items)&&job.dispatch_payload.items.some(item=>Number(asObject(item).quantity)>0)&&!await this.ordersFresh())throw new ManagedPositiveStockNotSent();
 }
 async tick(){
  if(!managedChannelMode()||!this.runtime.withManagedClient)return{processed:0};
  const state=await this.runtime.status();if(!state.readsEnabled)return{processed:0};
  if((await this.db.query("SELECT value FROM system_state WHERE key='recovery_mode'")).rows[0]?.value===true)return{processed:0};
  await assertIntegration(this.db,this.runtime.identity);
  const job=await this.claim(!state.managedWritesEnabled);if(!job)return{processed:0};
  try{
   const snapshot=await managedProduct(this.db,job.product_id);const p=snapshot.product;
   if(p.company_id!==this.runtime.identity.companyId||p.seller_id!==null&&(p.seller_id!==state.sellerId||p.environment!==state.environment))throw new ConflictException('Yeni ürün başka hesap veya ortama ait.');
   if(job.batch_id){await this.runtime.withManagedClient('read',this.scope(snapshot,[]),client=>this.poll(job,snapshot,client));return{processed:1};}
   if(job.phase==='verify-create'){await this.runtime.withManagedClient('read',this.scope(snapshot,[]),client=>this.verifyCreate(job,snapshot,client));return{processed:1};}
   if(!state.managedWritesEnabled){await this.finish(job,'blocked','Yeni ürün gönderiminin operasyon kapısı kapalı; kayıt ve izin korunuyor.');return{processed:1};}
   if(String(p.revision)!==String(job.revision)){await this.finish(job,'superseded','Daha güncel yerel kayıt otomatik sırada.');return{processed:1};}
   const scope=this.scope(snapshot,['createProducts','updateApprovedContent','updatePrices','updateInventory','archiveProducts']);scope.beforeWrite=()=>this.assertCurrent(job);
   await this.runtime.withManagedClient('write',scope,async client=>{const plan=await this.prepare(job,snapshot,client);if(plan)await this.dispatch(job,plan,client);});
  }catch(error){await this.fail(job,error);}
  return{processed:1};
 }
 private async modelIsEmpty(client:TrendyolClient,modelCode:string){
  for(const page of [await client.getApprovedProducts({productMainId:modelCode,size:1}),await client.getUnapprovedProducts({productMainId:modelCode,size:1})]){
   assertEmptyCreateLookup(page);
  }
 }
 private async inventoryRows(client:TrendyolClient,barcodes:string[]){
  const rows:Record<string,unknown>[]=[];
  for(let i=0;i<barcodes.length;i+=50){const page=await client.getInventoryAndPrice({barcodes:barcodes.slice(i,i+50),size:100});rows.push(...page.content.flatMap(value=>Array.isArray(asObject(value).variants)?(asObject(value).variants as unknown[]).map(asObject):[]));}
  return rows;
 }
 private async approvedRows(client:TrendyolClient,barcodes:string[]){const rows:Record<string,unknown>[]=[];for(let i=0;i<barcodes.length;i+=50)rows.push(...(await client.getApprovedProducts({barcodes:barcodes.slice(i,i+50),size:100})).content.map(asObject));return rows;}
 private async assertAbsentBarcodes(client:TrendyolClient,barcodes:string[]){
  for(let i=0;i<barcodes.length;i+=50)for(const page of [await client.getApprovedProducts({barcodes:barcodes.slice(i,i+50),size:100}),await client.getUnapprovedProducts({barcodes:barcodes.slice(i,i+50),size:100})]){
   assertEmptyCreateLookup(page);
  }
 }
 private async ownedContents(snapshot:ManagedSnapshot,client:TrendyolClient,expected:string[],allowArchived=false){
  const rows:Record<string,unknown>[]=[],allowed=new Set(expected),seen=new Set<string>(),ids=new Set<number>(),states:Array<{barcode:string;contentId:number;state:string}>=[];
  for(let offset=0;offset<expected.length;offset+=50){const page=await client.getApprovedProducts({barcodes:expected.slice(offset,offset+50),size:100});
   for(const value of page.content){const row=asObject(value);if(row.productMainId!==snapshot.product.model_code||!Number.isSafeInteger(row.contentId)||Number(row.contentId)<1||!Array.isArray(row.variants)||!row.variants.length)throw new TrendyolError('INVALID_RESPONSE','Yeni ürünün dış içerik kimliği doğrulanamadı.');
    rows.push(row);ids.add(Number(row.contentId));for(const value of row.variants as unknown[]){const v=asObject(value);if(String(v.supplierId)!==this.runtime.identity.sellerId||!allowed.has(String(v.barcode)))throw new ConflictException('Dış içerikte bu yeni ürün dışında varyant var; mevcut ürün değiştirilmedi.');if(v.archived===true&&!allowArchived||v.locked===true||v.blacklisted===true)throw new ConflictException('Yeni ürün dış kanalda satışa uygun değil; stok açılmadı.');seen.add(String(v.barcode));states.push({barcode:String(v.barcode),contentId:Number(row.contentId),state:v.archived===true?'archived':v.onSale===true||row.onSale===true?'on_sale':'approved'});}
   }
  }
  return{complete:expected.every(barcode=>seen.has(barcode)),ids:[...ids],states,rows};
 }
 private async prepare(job:Job,snapshot:ManagedSnapshot,client:TrendyolClient):Promise<Plan|null>{
  const {product:p,variants}=snapshot,desired=managedDesired(snapshot),observed=p.observed_snapshot as Observed;
  if(!p.trendyol_enabled||p.status==='archived'){
   if(!p.provider_created_at){await this.finish(job,'succeeded','Trendyol seçilmedi; dış ürün oluşturulmadı.');return null;}
   if(observed.archived){await this.completeOrContinue(job,snapshot);return null;}
   const expected=observed.barcodes??[],owned=await this.ownedContents(snapshot,client,expected,true);if(!expected.length||!owned.complete)throw new ConflictException('Kaldırılacak yeni ürünün dış sahipliği henüz doğrulanmadı.');
   return{operation:'archive',items:expected.map(barcode=>({barcode,archived:true})),snapshot,after:{...observed,archived:true},identityHash:identityHash(snapshot)};
  }
  if(!p.provider_created_at){
   const create=await managedCreatePlan(this.db,snapshot,this.runtime.identity,this.website);await confirmCurrentBrand(client,create.brand);
   await this.modelIsEmpty(client,p.model_code);
   await this.assertAbsentBarcodes(client,variants.map(v=>v.barcode));
   return{operation:'create',items:create.items,references:create.references,snapshot,after:{modelCode:p.model_code,brand:p.brand,category:p.category,barcodes:variants.map(v=>v.barcode),identities:identities(snapshot),contentHash:managedHash(desired.content),priceHash:managedHash(desired.prices),stockHash:managedHash(variants.map(v=>({barcode:v.barcode,quantity:0}))),identityHash:identityHash(snapshot)},identityHash:identityHash(snapshot)};
  }
  if(!p.provider_approved_at){await this.verifyCreate(job,snapshot,client);return null;}
  const owned=await this.ownedContents(snapshot,client,observed.barcodes??[],observed.archived===true);if(!owned.complete)throw new ConflictException('Yeni ürünün dış sahiplik okuması eksik; başka ürün değiştirilmedi.');
  if(observed.modelCode!==p.model_code||observed.brand!==p.brand||observed.category!==p.category)throw new ConflictException('Dış ürünün marka veya kategori kimliği değişti; mevcut üründe otomatik kimlik değişimi yapılmadı. Merkezi bilgi ve sağlayıcı sözlüğünü inceleyin.');
  if(observed.archived)return{operation:'archive',items:(observed.barcodes??[]).map(barcode=>({barcode,archived:false})),snapshot,after:{...observed,archived:false},identityHash:identityHash(snapshot)};
  if(observed.identityHash!==identityHash(snapshot)){
   const previous=observed.identities??[],current=identities(snapshot),known=new Set(observed.barcodes??[]);
   if(observed.modelCode!==p.model_code||previous.length!==known.size||previous.some(old=>!current.some(next=>next.barcode===old.barcode&&managedHash(next)===managedHash(old))))throw new ConflictException('Gönderilmiş varyantın kimlik veya kategori alanları değişti; mevcut dış kimlik otomatik değiştirilmedi.');
   const added=variants.filter(v=>!known.has(v.barcode));if(!added.length)throw new ConflictException('Dış model kimliği değişti; mevcut ürünün üzerine yazılmadı.');
   const create=await managedCreatePlan(this.db,snapshot,this.runtime.identity,this.website);await confirmCurrentBrand(client,create.brand);await this.assertAbsentBarcodes(client,added.map(v=>v.barcode));
   return{operation:'create',items:create.items.filter(v=>added.some(a=>a.barcode===v.barcode)),references:create.references,snapshot,after:{...observed,barcodes:variants.map(v=>v.barcode),identities:current,identityHash:identityHash(snapshot)},identityHash:identityHash(snapshot)};
  }
  if(observed.contentHash!==managedHash(desired.content))return{operation:'content',items:await managedContentPlan(this.db,snapshot,observed.contentIds??[],this.website) as unknown as Record<string,unknown>[],snapshot,after:{...observed,contentHash:managedHash(desired.content)},identityHash:identityHash(snapshot)};
  if(observed.priceHash!==managedHash(desired.prices))return{operation:'price',items:desired.prices,snapshot,after:{...observed,priceHash:managedHash(desired.prices)},identityHash:identityHash(snapshot)};
  // A local target hash is not a current provider observation: a concurrent external sale can change stock while the desired value returns to its old hash.
  {
   const rows=await this.inventoryRows(client,variants.map(v=>v.barcode));
   const choice=chooseManagedStock(desired.stock,rows,await this.ordersFresh());
    if(choice.kind==='match'){
     await this.db.query("UPDATE managed_products SET observed_snapshot=jsonb_set(observed_snapshot,'{stockHash}',$2::jsonb) WHERE product_id=$1",[p.id,JSON.stringify(managedHash(desired.stock))]);await this.completeOrContinue(job,snapshot);return null;
    }
    if(choice.kind==='wait'){await this.finish(job,'pending','Sipariş taraması güncelleniyor; pozitif stok yazılmadı.',5);return null;}
    // A safety zero is not confirmation of the positive desired value. Reconcile again after the order scan catches up.
    const stockHash=choice.provisional?managedHash({awaitingOrders:true,items:choice.items}):managedHash(desired.stock);
    return{operation:'stock',items:choice.items,snapshot,after:{...observed,stockHash},identityHash:identityHash(snapshot)};
  }
  await this.completeOrContinue(job,snapshot);return null;
 }
 private async dispatch(job:Job,plan:Plan,client:TrendyolClient){
  const token=randomUUID(),payload={items:plan.items,after:plan.after,identityHash:plan.identityHash};
  const admitted=await this.db.tx(async c=>{
   const row=(await c.query('SELECT revision FROM managed_products WHERE product_id=$1 FOR UPDATE',[job.product_id])).rows[0];
   const lease=(await c.query("SELECT 1 FROM managed_channel_jobs WHERE id=$1 AND lease_token=$2 AND lease_until>now() FOR UPDATE",[job.id,job.lease_token])).rowCount;
   if(!lease||String(row.revision)!==String(job.revision)||(await c.query("SELECT value FROM system_state WHERE key='recovery_mode' FOR SHARE")).rows[0]?.value===true)return false;
   await c.query('INSERT INTO managed_channel_dispatches(id,job_id,operation,request_hash,payload) VALUES($1,$2,$3,$4,$5)',[token,job.id,plan.operation,managedHash(plan.items),JSON.stringify(payload)]);
   await c.query("UPDATE managed_channel_jobs SET status='dispatching',dispatch_token=$3,dispatch_kind=$4,dispatch_payload=$5,updated_at=now() WHERE id=$1 AND lease_token=$2",[job.id,job.lease_token,token,plan.operation,JSON.stringify(payload)]);return true;
  });
  if(!admitted){await this.finish(job,'superseded','Yerel kayıt gönderim öncesinde değişti; güncel kayıt sırada.');return;}
  job.dispatch_token=token;job.dispatch_kind=plan.operation;job.dispatch_payload=payload;
  let result:{batchRequestId:string};
  if(plan.operation==='create')result=await client.createProducts(plan.items as unknown as CreateProductInput[],plan.references!);
  else if(plan.operation==='content')result=await client.updateApprovedContent(plan.items as never);
  else if(plan.operation==='price')result=await client.updatePrices(plan.items as never);
  else if(plan.operation==='stock')result=await client.updateInventory(plan.items as never);
  else result=await client.archiveProducts(plan.items as never);
  await this.db.tx(async c=>{await c.query("UPDATE managed_channel_dispatches SET status='accepted',batch_id=$2,updated_at=now() WHERE id=$1",[token,result.batchRequestId]);await c.query("UPDATE managed_channel_jobs SET status='polling',phase='poll',batch_id=$3,lease_token=NULL,lease_until=NULL,next_attempt_at=now()+interval '5 seconds',updated_at=now() WHERE id=$1 AND lease_token=$2 AND dispatch_token=$4",[job.id,job.lease_token,result.batchRequestId,token]);});
 }
 private async poll(job:Job,snapshot:ManagedSnapshot,client:TrendyolClient){
  const result=await client.getBatch(job.batch_id!,job.dispatch_kind==='content'?undefined:payloadBarcodes(job),job.dispatch_kind==='content'?(job.dispatch_payload?.items as Record<string,unknown>[]).map(item=>Number(item.contentId)):undefined);
  // ProductCreate V2 requires an explicit batch status; price/stock responses do not.
  if(job.dispatch_kind==='create'&&(result.status===null||(result.status==='COMPLETED'&&!result.terminal))){await this.finish(job,'manual_review','Ürün oluşturma toplu sonucunun durumu veya öğe kapsamı doğrulanamadı; yeniden gönderilmedi.');return;}
  if(result.state==='UNKNOWN'&&result.status==='COMPLETED'){await this.finish(job,'manual_review','Sağlayıcı tamamlandı yanıtının öğe kapsamı doğrulanamadı; yeni yazma veya başarı iddiası yok.');return;}
  if(!result.terminal){await this.db.query('UPDATE managed_channel_jobs SET result=$3 WHERE id=$1 AND lease_token=$2',[job.id,job.lease_token,JSON.stringify(result)]);await this.finish(job,'polling','Sağlayıcı işlemi henüz tamamlamadı.',10);return;}
  await this.db.query('UPDATE managed_channel_jobs SET result=$3 WHERE id=$1 AND lease_token=$2',[job.id,job.lease_token,JSON.stringify(result)]);
  if(result.state!=='SUCCEEDED'){await this.finish(job,'failed','Sağlayıcı aktarımı kısmen veya tamamen reddetti. Başarılı diye gösterilmedi; otomatik yazma tekrarı yok.');return;}
  if(job.dispatch_kind==='create'){
   await this.db.query('UPDATE managed_products SET environment=$2,seller_id=$3,created_batch_id=$4,provider_created_at=coalesce(provider_created_at,now()),observed_snapshot=$5 WHERE product_id=$1',[snapshot.product.id,this.runtime.identity.environment,this.runtime.identity.sellerId,job.batch_id,JSON.stringify(job.dispatch_payload?.after??{})]);
   await this.db.query("UPDATE managed_channel_jobs SET batch_id=NULL,phase='verify-create' WHERE id=$1 AND lease_token=$2",[job.id,job.lease_token]);await this.finish(job,'verifying','Ürün gönderildi; dış onayı ve sahipliği bekleniyor. Stok henüz açılmadı.',10);return;
  }
  // Read the provider after every accepted write; a batch ACK alone is not a match.
  if(job.dispatch_kind==='price'||job.dispatch_kind==='stock'){
   const items=job.dispatch_payload?.items as Record<string,unknown>[];
   const rows=await this.inventoryRows(client,items.map(item=>String(item.barcode)));
   const matched=items.every(item=>rows.some(row=>row.barcode===item.barcode&&(job.dispatch_kind==='stock'?Number(asObject(row.stock).quantity??row.quantity)===Number(item.quantity):Math.round(Number(asObject(row.price).salePrice??row.salePrice)*100)===Math.round(Number(item.salePrice)*100)&&Math.round(Number(asObject(row.price).listPrice??row.listPrice)*100)===Math.round(Number(item.listPrice)*100))));
   if(!matched){await this.finish(job,'manual_review','Dış okuma onaylanan fiyat/stokla eşleşmiyor; yeni kör yazma yapılmadı.');return;}
   for(const item of items)await this.db.query(job.dispatch_kind==='stock'?'UPDATE channel_listings l SET observed_quantity=$2,verified_at=now() FROM variants v WHERE l.variant_id=v.id AND v.product_id=$3 AND v.barcode=$1':'UPDATE channel_listings l SET observed_price_cents=$2,verified_at=now() FROM variants v WHERE l.variant_id=v.id AND v.product_id=$3 AND v.barcode=$1',[item.barcode,job.dispatch_kind==='stock'?Number(item.quantity):Math.round(Number(item.salePrice)*100),snapshot.product.id]);
  }else if(job.dispatch_kind==='content'){
   // Content is subject to provider moderation. Readback must verify it before another write.
   const items=job.dispatch_payload?.items as Record<string,unknown>[];
   const expected=(asObject(job.dispatch_payload?.after).barcodes??[]) as string[],rows=await this.approvedRows(client,expected),unique=new Map<unknown,Record<string,unknown>>();
   for(const row of rows){const prior=unique.get(row.contentId);if(prior&&managedHash(prior)!==managedHash(row))throw new TrendyolError('INVALID_RESPONSE','Aynı dış içerik için çelişkili yanıt alındı.');unique.set(row.contentId,row);}
   const normalized=approvedContents({content:[...unique.values()]},expected,this.runtime.identity.sellerId);if(normalized.some(row=>row.barcodes.some(barcode=>!expected.includes(barcode)))||!items.every(item=>normalized.some(row=>contentMatches(row.content,item as unknown as ApprovedContentUpdate)))){await this.finish(job,'manual_review','İçerik sağlayıcı incelemesinde veya dış okuma farklı; otomatik tekrar yapılmadı.');return;}
  }else if(job.dispatch_kind==='archive'){
   const items=job.dispatch_payload?.items as Record<string,unknown>[];for(const item of items)if((await client.getProduct(String(item.barcode))).archived!==item.archived){await this.finish(job,'manual_review','Dış kaldırma sonucu doğrulanamadı.');return;}
   await this.db.query('UPDATE channel_listings l SET observed_state=$2,verified_at=now() FROM variants v WHERE l.variant_id=v.id AND v.product_id=$1 AND v.barcode=ANY($3::text[])',[snapshot.product.id,items.every(item=>item.archived===true)?'archived':'approved',items.map(item=>String(item.barcode))]);
  }
  await this.db.query('UPDATE managed_products SET observed_snapshot=$2 WHERE product_id=$1',[snapshot.product.id,JSON.stringify(job.dispatch_payload?.after??{})]);
  await this.db.query("UPDATE managed_channel_jobs SET batch_id=NULL,dispatch_token=NULL,dispatch_kind=NULL,dispatch_payload=NULL,phase='prepare' WHERE id=$1 AND lease_token=$2",[job.id,job.lease_token]);
  await this.finish(job,'pending',null);
 }
 private async verifyCreate(job:Job,snapshot:ManagedSnapshot,client:TrendyolClient){
  const after=asObject(job.dispatch_payload?.after),expected=Array.isArray(after.barcodes)?after.barcodes.map(String):(snapshot.product.observed_snapshot as Observed).barcodes??snapshot.variants.map(v=>v.barcode);
  const owned=await this.ownedContents(snapshot,client,expected);
  if(!owned.complete){await this.finish(job,'verifying','Ürün onay bekliyor; satış adedi henüz gönderilmedi.',60);return;}
  const submitted=job.dispatch_payload?.items;
  if(!Array.isArray(submitted)||!submitted.length){await this.finish(job,'manual_review','İlk gönderim kanıtı bulunamadı; dış fiyat ve içerik doğrulanamadı.');return;}
  const items=submitted.map(asObject),inventory=await this.inventoryRows(client,items.map(item=>String(item.barcode)));
  if(!verifySubmittedCreate(items,owned.rows,inventory)){await this.finish(job,'manual_review','Onaylı ürünün başlık, açıklama, görsel, fiyat veya açılış stoğu ilk gönderimle eşleşmiyor; otomatik yeni yazma yapılmadı.');return;}
  await this.db.tx(async c=>{await c.query("UPDATE managed_products SET provider_approved_at=coalesce(provider_approved_at,now()),observed_snapshot=jsonb_set(observed_snapshot,'{contentIds}',$2::jsonb) WHERE product_id=$1",[snapshot.product.id,JSON.stringify(owned.ids)]);for(const observed of owned.states)await c.query('UPDATE channel_listings l SET observed_state=$2,external_ids=$3,verified_at=now() FROM variants v WHERE l.variant_id=v.id AND v.product_id=$4 AND v.barcode=$1',[observed.barcode,observed.state,JSON.stringify({contentId:observed.contentId,sellerId:this.runtime.identity.sellerId,environment:this.runtime.identity.environment,managed:true}),snapshot.product.id]);await c.query("UPDATE managed_channel_jobs SET phase='prepare',batch_id=NULL,dispatch_token=NULL,dispatch_kind=NULL,dispatch_payload=NULL WHERE id=$1 AND lease_token=$2",[job.id,job.lease_token]);});
  await this.finish(job,'pending','Dış ürün onaylandı. Girilen ortak stok sipariş taramasından sonra otomatik uygulanacak.');
 }
 private async completeOrContinue(job:Job,snapshot:ManagedSnapshot){await this.db.query('UPDATE managed_products SET last_synced_revision=greatest(last_synced_revision,$2) WHERE product_id=$1',[snapshot.product.id,job.revision]);await this.finish(job,'succeeded',null);}
 private async fail(job:Job,error:unknown){
  if(error instanceof ManagedPositiveStockNotSent&&job.dispatch_token&&job.dispatch_kind==='stock'&&!job.batch_id){
   // This error is raised before fetch, never after it. Keep the attempt for audit, but never classify an ambiguous provider response as unsent.
   await this.db.tx(async c=>{const row=await c.query("UPDATE managed_channel_jobs SET status='pending',phase='prepare',dispatch_token=NULL,dispatch_kind=NULL,dispatch_payload=NULL,lease_token=NULL,lease_until=NULL,next_attempt_at=now()+interval '5 seconds',last_error='Sipariş taraması gönderim öncesi eskidi; dış istek yapılmadı.',updated_at=now() WHERE id=$1 AND lease_token=$2 AND dispatch_token=$3 AND status='dispatching' AND batch_id IS NULL RETURNING id",[job.id,job.lease_token,job.dispatch_token]);if(row.rowCount)await c.query("UPDATE managed_channel_dispatches SET status='not_sent_order_fence',updated_at=now() WHERE id=$1 AND status='prepared' AND batch_id IS NULL",[job.dispatch_token]);});return;
  }
  if(job.phase==='verify-create'&&!job.batch_id&&job.dispatch_token&&error instanceof TrendyolError&&['READ_TIMEOUT','NETWORK_ERROR','RATE_LIMITED','UPSTREAM_UNAVAILABLE'].includes(error.code)){
   await this.finish(job,'verifying','Ürün kabul edildi; geçici okuma sorunu sonrasında yalnız dış doğrulama tekrarlanacak.',Math.min(300,15*Math.max(1,job.attempts||1)));return;
  }
  if(error instanceof AmbiguousWriteError||job.dispatch_token&&!(error instanceof TrendyolError)&&!(error instanceof ConflictException)){await this.db.query("UPDATE managed_channel_dispatches SET status='unknown',updated_at=now() WHERE id=$1",[job.dispatch_token]);await this.finish(job,'unknown','Dış istek sonucu belirsiz; yeniden kaydetme veya otomatik tekrar ikinci ürün oluşturmaz.');return;}
  if(job.dispatch_token&&error instanceof TrendyolError&&!['READ_TIMEOUT','NETWORK_ERROR','UPSTREAM_UNAVAILABLE','INVALID_RESPONSE'].includes(error.code))await this.db.query("UPDATE managed_channel_dispatches SET status='rejected',updated_at=now() WHERE id=$1 AND batch_id IS NULL",[job.dispatch_token]);
  if(job.batch_id){await this.finish(job,error instanceof TrendyolError&&['READ_TIMEOUT','NETWORK_ERROR','RATE_LIMITED','UPSTREAM_UNAVAILABLE'].includes(error.code)?'polling':'manual_review','Gönderilen işin dış sonucu henüz doğrulanamadı; yeni yazma yapılmadı.',15);return;}
  if(error instanceof TrendyolError&&['READ_TIMEOUT','NETWORK_ERROR','RATE_LIMITED','UPSTREAM_UNAVAILABLE'].includes(error.code)&&!job.dispatch_token){await this.finish(job,'pending','Geçici okuma sorunu; henüz ürün gönderilmedi.',15);return;}
  await this.finish(job,'blocked',error instanceof TrendyolValidationError?(error.issues.some(issue=>issue.field==='brandId'||issue.code==='PROVIDER_IDENTITY_EXISTS')?error.issues[0].message:'Kategori, zorunlu özellik, barkod veya görsel alanını tamamlayın.'):error instanceof ConflictException?error.message:'Yeni ürün eşlemesi veya güvenli erişim doğrulanamadı; diğer ürünlere dokunulmadı.');
 }
}
