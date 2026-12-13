import {BadRequestException,ConflictException,ForbiddenException,GoneException,Inject,Injectable,NotFoundException} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {Db,audit,canonicalUuid,enqueue,hash,idempotent,type Tx} from './db.js';
import type {Actor} from './auth.js';
import {publicationInput,productDto,productQuery,channelContentInput} from './catalog.js';
import {requireCapability} from './permissions.js';
import {changedContentFields,mergeContentFields,pendingContentFields} from './channel-content-fields.js';
import {queueWebsiteProductChange} from './website-publication-events.js';
import {managedChannelMode,managedCatalogFilter} from './managed-channel-policy.js';

const selectionInput=z.discriminatedUnion('mode',[z.object({mode:z.literal('selected'),productIds:z.array(z.string().uuid().transform(canonicalUuid)).min(1).max(500)}).strict(),z.object({mode:z.literal('all')}).strict()]);
const reviewInput=z.object({selection:selectionInput,publication:publicationInput}).strict();
type Selection=z.infer<typeof selectionInput>;
type Publication=z.infer<typeof publicationInput>;
type Result={operationId:string;actorId:string;companyId:string;idempotencyKey:string;reviewToken:string;state:'queued'|'completed';submitted:number;pending:number;failed:number};
const stable=(value:unknown):unknown=>Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,stable(v)])):value;
const digest=(value:unknown)=>hash(JSON.stringify(stable(value)));
const changed=()=>new ConflictException({code:'PUBLICATION_REVIEW_CHANGED',message:'Ürün, fiyat, stok veya kanal tercihi değişti. Aynı kapsamı yeniden gözden geçirin.'});
export async function activeReceiptOwner(c:Tx,actor:Actor){
 if(!(await c.query('SELECT id FROM users WHERE id=$1 AND active=true',[canonicalUuid(actor.id)])).rows[0])throw new ForbiddenException('Etkin kendi hesabınızla oturum açın.');
}
/** Persist a terminal stale review outside the rolled-back business transaction.
 * The same operation lock fences late duplicates; an already committed outcome
 * wins over invalidation and is returned to the caller instead. */
export async function invalidateProductReview(db:Db,actor:Actor,scope:string,key:string|undefined,reviewToken:string,input:unknown){
 return db.tx(async c=>{
  await activeReceiptOwner(c,actor);
  await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`${scope}:${key}`]);
  const saved=(await c.query('SELECT request_hash,response FROM idempotency_records WHERE scope=$1 AND key=$2',[scope,key])).rows[0];
  if(saved){if(saved.request_hash!==digest(input))throw new ConflictException({code:'IDEMPOTENCY_CONFLICT',message:'İşlem anahtarı başka bir incelemeye ait.'});return saved.response;}
  await c.query('UPDATE product_publication_reviews SET invalidated_at=coalesce(invalidated_at,now()) WHERE id=$1 AND actor_id=$2 AND committed_at IS NULL',[reviewToken,canonicalUuid(actor.id)]);
  return null;
 });
}
function selectionIds(selection:Selection){if(selection.mode==='all')return null;const ids=[...new Set(selection.productIds)].sort();if(ids.length!==selection.productIds.length)throw new BadRequestException('Seçimde aynı ürün birden fazla kez bulunamaz.');return ids;}
function summary(row:Record<string,unknown>,publication:Publication){
 const p=productDto(row),variants=p.variants as Record<string,unknown>[];
 const issues:string[]=[],warnings:string[]=[];
 if(managedChannelMode()&&row.managed_origin!==true)issues.push('Bu kayıt eski katalog kapsamında; yeni ürün aktarımı mevcut ürünleri değiştirmez.');
 const enabling=publication.website&&!p.websitePublished||publication.trendyol&&!p.trendyolDesired;
 if(p.inventoryArchived&&enabling)issues.push('Yerel arşivde; yeni kanal yayını için önce arşivden çıkarın.');
 if(enabling&&(!p.name||!p.brand||!p.category||!p.modelCode))issues.push('Ad, marka, kategori ve model kodu gerekli.');
 if(enabling&&(!Array.isArray(p.images)||!p.images.length))issues.push('En az bir ürün fotoğrafı gerekli.');
 if(enabling&&!variants.length)issues.push('En az bir varyant gerekli.');
 if(enabling&&variants.some(v=>typeof v.barcode!=='string'||!v.barcode||!Number.isInteger(v.priceCents)||Number(v.priceCents)<=0||!Number.isInteger(v.trendyolPriceCents)||Number(v.trendyolPriceCents)<=0))issues.push('Varyant barkodu ve kanal fiyatlarını tamamlayın.');
 if(publication.trendyol){
  warnings.push('Trendyol sonucu sağlayıcıdan okunmadan ürün yayında sayılmaz.');
  if(row.trendyol_content_pending)warnings.push('Kaydedilmiş kanal içeriği bu açık onayla aktarım kuyruğuna alınacak; mevcut yayın bayrağı tek başına içerik güncellemesi değildir.');
  if((p.images as string[]).some(image=>!image.startsWith('https://')))warnings.push('Yerel fotoğraflar Trendyol tarafından okunamaz; kamuya açık HTTPS görsel adresleri gerekli.');
  if(managedChannelMode()&&row.managed_origin===true)warnings.push('Yeni ürün önce sıfır adetle oluşturulur. Sağlayıcı onayı ve güncel sipariş taramasından sonra ortak satılabilir stok otomatik uygulanır.');
  else if(variants.every(v=>Number(v.allocated)===0))warnings.push('Trendyol stok tahsisi sıfır. Onay sonrasında açıkça stok tahsis edilene kadar Trendyol adedi sıfır kalır.');
 }
 return {id:String(p.id),version:Number(p.version),name:String(p.name),modelCode:String(p.modelCode),eligible:issues.length===0,issues,warnings,
  websitePublished:Boolean(p.websitePublished),trendyolDesired:Boolean(p.trendyolDesired),trendyolContentPending:Boolean(row.trendyol_content_pending),contentFields:pendingContentFields(row.trendyol_content_fields??[]),images:p.images,channelOverrides:p.channelOverrides,
  variants:variants.map(v=>({id:v.id,version:v.version,inventoryVersion:v.inventoryVersion,sku:v.sku,barcode:v.barcode,webPriceCents:v.priceCents,trendyolPriceCents:v.trendyolPriceCents,available:v.available,allocated:v.allocated,balance:v.balance,reserved:v.reserved,safety:v.safety,suspended:v.suspended})).sort((a,b)=>String(a.id).localeCompare(String(b.id)))};
}
@Injectable()
export class ProductPublicationService{
 constructor(@Inject(Db)private readonly db:Db){}
 private async products(c:Tx,selection:Selection){
  const ids=selectionIds(selection);
  const rows=(await c.query(`${productQuery} ${ids?'WHERE p.id=ANY($1::uuid[])':'WHERE true'+managedCatalogFilter()} GROUP BY p.id ORDER BY p.id LIMIT 501`,ids?[ids]:[])).rows;
  if(rows.length>500)throw new BadRequestException('Tek inceleme en fazla 500 ürün içerir. Ürünleri açık seçimlerle daha küçük gruplara ayırın.');
  if(ids&&rows.length!==ids.length)throw new NotFoundException('Seçili ürünlerden biri bulunamadı; seçimi yenileyin.');
  if(rows.length){
   if(managedChannelMode()){
    const owned=(await c.query('SELECT product_id FROM managed_products WHERE product_id=ANY($1::uuid[]) AND company_id=(SELECT id FROM public.inventory_company WHERE singleton=true)',[rows.map(row=>row.id)])).rows;
    const ownedIds=new Set(owned.map(row=>row.product_id));for(const row of rows)row.managed_origin=ownedIds.has(row.id);
   }
   const balances=(await c.query('SELECT v.id,b.version FROM variants v LEFT JOIN inventory_balances b ON b.variant_id=v.id WHERE v.product_id=ANY($1::uuid[])',[rows.map(row=>row.id)])).rows;
   const versions=new Map(balances.map(row=>[row.id,row.version]));
   for(const row of rows)row.variants=(row.variants as Record<string,unknown>[]).map(variant=>({...variant,inventoryVersion:versions.get(variant.id)??null}));
  }
  return rows;
 }
 async preview(raw:unknown,actor:Actor){
  const input=reviewInput.parse(raw);selectionIds(input.selection);
  return this.db.tx(async c=>{
   await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
   await requireCapability(c,actor,'channel.publish',{lock:true});
   const rows=await this.products(c,input.selection),items=rows.map(row=>summary(row,input.publication));
   const reviewToken=randomUUID(),snapshot={kind:'publication',selection:input.selection,publication:input.publication,items};
   const expiry=(await c.query("INSERT INTO product_publication_reviews(id,actor_id,snapshot,expires_at) VALUES($1,$2,$3,now()+interval '10 minutes') RETURNING expires_at",[reviewToken,canonicalUuid(actor.id),JSON.stringify(snapshot)])).rows[0]!.expires_at;
   return {reviewToken,expiresAt:new Date(expiry).toISOString(),selection:{mode:input.selection.mode,count:items.length},publication:input.publication,items,eligibleCount:items.filter(item=>item.eligible).length,blockedCount:items.filter(item=>!item.eligible).length};
  });
 }
 async commit(raw:unknown,actor:Actor,key:string|undefined):Promise<Result>{
  const input=z.object({reviewToken:z.string().uuid().transform(canonicalUuid)}).strict().parse(raw);
  const company=await this.db.companyProfile();
  return this.db.tx(async c=>{
   await requireCapability(c,actor,'channel.publish',{lock:true});
   return idempotent(c,`product-publication:${canonicalUuid(actor.id)}`,key,input,async()=>{
    const review=(await c.query('SELECT *,expires_at>now() AS valid FROM product_publication_reviews WHERE id=$1 AND actor_id=$2 FOR UPDATE',[input.reviewToken,canonicalUuid(actor.id)])).rows[0];
    if(!review)throw new NotFoundException('Yayın incelemesi bulunamadı.');
    if(!review.valid)throw new GoneException({code:'PUBLICATION_REVIEW_EXPIRED',message:'İncelemenin süresi doldu; işlem anahtarı sorgusunda kaydedilmiş sonuç yoksa incelemeyi açıkça kapatıp yeniden hazırlayın.'});
    if(review.committed_at||review.invalidated_at)throw changed();
    const snapshot=review.snapshot as {kind?:string;selection:Selection;publication:Publication;items:ReturnType<typeof summary>[]};
    if(snapshot.kind!=='publication')throw new BadRequestException('İnceleme bu işleme ait değil.');
    const ids=snapshot.items.map(item=>item.id).sort();
    // Product -> variant -> balance order matches catalog/stock writers. Lock all
    // selected rows, then compare the complete reviewed cohort before any write.
    await c.query('SELECT id FROM products WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',[ids]);
    await c.query('SELECT id FROM variants WHERE product_id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',[ids]);
    await c.query('SELECT b.variant_id FROM inventory_balances b JOIN variants v ON v.id=b.variant_id WHERE v.product_id=ANY($1::uuid[]) ORDER BY b.variant_id FOR UPDATE OF b',[ids]);
    const rows=await this.products(c,snapshot.selection),items=rows.map(row=>summary(row,snapshot.publication));
    if(digest(items)!==digest(snapshot.items))throw changed();
    const result:Result={operationId:randomUUID(),actorId:canonicalUuid(actor.id),companyId:company.id,idempotencyKey:key!,reviewToken:input.reviewToken,state:'completed',submitted:0,pending:0,failed:items.filter(item=>!item.eligible).length};
    const websiteCauseIds:string[]=[],pendingProducts=new Set<string>();
    for(const [index,item] of items.entries()){
     if(!item.eligible)continue;const p=rows[index]!,desired=snapshot.publication;
     const websiteChanged=Boolean(p.website_published)!==desired.website,trendyolChanged=Boolean(p.trendyol_desired)!==desired.trendyol,contentRequested=desired.trendyol&&Boolean(p.trendyol_content_pending);
     if(websiteChanged||trendyolChanged&&desired.trendyol||contentRequested&&item.contentFields.includes('images'))websiteCauseIds.push(item.id);
     if(websiteChanged||trendyolChanged||contentRequested){
      const version=Number(p.version)+(websiteChanged||trendyolChanged?1:0);
      if(websiteChanged||trendyolChanged)await c.query("UPDATE products SET website_published=$2,trendyol_desired=$3,status=CASE WHEN $2 THEN 'active' ELSE status END,version=version+1,updated_at=now() WHERE id=$1",[item.id,desired.website,desired.trendyol]);
      if(trendyolChanged||contentRequested){const contentFields=pendingContentFields(p.trendyol_content_fields);if(contentRequested&&!trendyolChanged&&!contentFields.length)throw new ConflictException('Aktarılacak içerik alanları yeniden incelenmeli.');await enqueue(c,trendyolChanged?(desired.trendyol?'publish':'archive'):'content',item.id,null,version,{publicationOperationId:result.operationId,...(!trendyolChanged?{contentFields}:{})});pendingProducts.add(item.id);if(desired.trendyol)await c.query("UPDATE products SET trendyol_content_pending=false,trendyol_content_fields='[]'::jsonb WHERE id=$1",[item.id]);}
      await audit(c,actor.id,'product.publication',item.id,{operationId:result.operationId,before:{website:Boolean(p.website_published),trendyol:Boolean(p.trendyol_desired)},after:desired,contentRequested});
     }
     result.submitted++;
    }
    if(websiteCauseIds.length){await queueWebsiteProductChange(c,websiteCauseIds,actor.id,'publication:'+result.operationId,{force:true});for(const id of websiteCauseIds)pendingProducts.add(id);}
    result.pending=pendingProducts.size;
    result.state=result.pending?'queued':'completed';
    if(managedChannelMode()){
     // Capture the exact reviewed products' current intents. Future revisions,
     // other selections and historical generic jobs cannot join this receipt.
     const jobs=(await c.query(`SELECT DISTINCT ON (j.product_id) j.id FROM managed_channel_jobs j JOIN managed_products m ON m.product_id=j.product_id WHERE j.product_id=ANY($1::uuid[]) AND m.company_id=$2 ORDER BY j.product_id,j.revision DESC`,[items.filter(item=>item.eligible).map(item=>item.id),company.id])).rows;
     const managedJobIds=jobs.map(job=>job.id);
     const active=(await c.query("SELECT DISTINCT product_id FROM managed_channel_jobs WHERE id=ANY($1::uuid[]) AND status NOT IN ('succeeded','superseded')",[managedJobIds])).rows;
     for(const job of active)pendingProducts.add(job.product_id);
     result.pending=pendingProducts.size;result.state=result.pending?'queued':'completed';
     await c.query('UPDATE product_publication_reviews SET snapshot=$2 WHERE id=$1',[input.reviewToken,JSON.stringify({...snapshot,managedJobIds})]);
    }
    await c.query('UPDATE product_publication_reviews SET committed_at=now(),operation_id=$2 WHERE id=$1',[input.reviewToken,result.operationId]);
    return result;
   });
  }).catch(async error=>{if(error instanceof ConflictException&&(error.getResponse() as {code?:string}).code==='PUBLICATION_REVIEW_CHANGED'){const saved=await invalidateProductReview(this.db,actor,`product-publication:${canonicalUuid(actor.id)}`,key,input.reviewToken,input);if(saved)return saved as Result;}throw error;});
 }
 async attempt(actor:Actor,rawKey:unknown){
  const key=z.string().uuid().parse(rawKey);
  const company=await this.db.companyProfile();
  return this.db.tx(async c=>{await c.query('SET TRANSACTION READ ONLY');await activeReceiptOwner(c,actor);await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`product-publication:${canonicalUuid(actor.id)}:${key}`]);
   const row=(await c.query('SELECT response FROM idempotency_records WHERE scope=$1 AND key=$2',[`product-publication:${canonicalUuid(actor.id)}`,key])).rows[0];
   return {state:row?'committed':'unconfirmed',actorId:canonicalUuid(actor.id),companyId:company.id,idempotencyKey:key,...(row?{result:row.response}: {})};});
 }
 async operation(rawId:string,actor:Actor){
  const id=canonicalUuid(z.string().uuid().parse(rawId)),company=await this.db.companyProfile();
  return this.db.tx(async c=>{
   await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');await activeReceiptOwner(c,actor);
   const review=(await c.query('SELECT snapshot FROM product_publication_reviews WHERE operation_id=$1 AND actor_id=$2 AND committed_at IS NOT NULL',[id,canonicalUuid(actor.id)])).rows[0];if(!review)throw new NotFoundException('Bu hesaba ait aktarım işlemi bulunamadı.');
   const snapshot=review.snapshot as {selection:Selection;publication:Publication;items:ReturnType<typeof summary>[];managedJobIds?:string[]};
   const jobs=(await c.query("SELECT id,channel,product_id,payload->'causeProductIds' AS cause_product_ids,kind,status,phase,attempts,last_error,batch_id,created_at,updated_at,finished_at FROM sync_jobs WHERE payload->>'publicationOperationId'=$1 OR (channel='website' AND payload->>'operationId'=$2) ORDER BY created_at,id",[id,'web:'+hash('publication:'+id)])).rows;
   if(managedChannelMode()&&snapshot.managedJobIds?.length){
    const managed=(await c.query(`SELECT j.id,'trendyol' AS channel,j.product_id,NULL::jsonb AS cause_product_ids,'managed_product' AS kind,j.status,j.phase,j.attempts,j.last_error,j.batch_id,j.created_at,j.updated_at,CASE WHEN j.status IN ('succeeded','superseded','failed') THEN j.updated_at ELSE NULL END AS finished_at FROM managed_channel_jobs j JOIN managed_products m ON m.product_id=j.product_id WHERE j.id=ANY($1::uuid[]) AND j.product_id=ANY($2::uuid[]) AND m.company_id=$3 ORDER BY j.created_at,j.id`,[snapshot.managedJobIds,snapshot.items.filter(item=>item.eligible).map(item=>item.id),company.id])).rows;
    jobs.push(...managed);
   }
   const counts={submitted:0,pending:0,succeeded:0,failed:0,uncertain:0,cancelled:0,localSaved:0,noChange:0,notSubmitted:0};
   const items=snapshot.items.map(item=>{
    const owned=jobs.filter(job=>job.product_id===item.id||job.channel==='website'&&Array.isArray(job.cause_product_ids)&&job.cause_product_ids.includes(item.id));let state:'pending'|'succeeded'|'failed'|'uncertain'|'cancelled'|'local_saved'|'no_change'|'not_submitted';
    if(!item.eligible){state='not_submitted';counts.notSubmitted++;}
    else{
     counts.submitted++;
     if(!owned.length&&snapshot.publication.website!==item.websitePublished){state='local_saved';counts.localSaved++;}
     else if(!owned.length){state='no_change';counts.noChange++;}
     else if(owned.some(job=>job.status==='unknown')){state='uncertain';counts.uncertain++;}
     else if(owned.some(job=>['failed','partial_failed','blocked','manual_review','safety_stopped'].includes(job.status))){state='failed';counts.failed++;}
     else if(owned.every(job=>job.status==='succeeded')){state='succeeded';counts.succeeded++;}
     else if(owned.every(job=>['cancelled','superseded'].includes(job.status))){state='cancelled';counts.cancelled++;}
     else{state='pending';counts.pending++;}
    }
    return {productId:item.id,modelCode:item.modelCode,name:item.name,state,issues:item.issues,jobs:owned.map(job=>({id:job.id,kind:job.kind,status:job.status,phase:job.phase,attempts:job.attempts,lastError:job.last_error,batchId:job.batch_id,updatedAt:job.updated_at,finishedAt:job.finished_at}))};
   });
   return {operationId:id,companyId:company.id,actorId:canonicalUuid(actor.id),asOf:new Date().toISOString(),publication:snapshot.publication,counts,items,providerPublicationMustBeObserved:true};
  });
 }
 async channelContent(id:string,raw:unknown,actor:Actor,key:string|undefined){
  id=canonicalUuid(z.string().uuid().parse(id));
  const input=z.object({version:z.number().int().positive(),channel:z.enum(['website','trendyol']),content:channelContentInput}).strict().parse(raw);
  const company=await this.db.companyProfile();
  return this.db.tx(async c=>{
   await requireCapability(c,actor,'catalog.edit',{lock:true});
   return idempotent(c,`channel-content:${canonicalUuid(actor.id)}:${id}`,key,input,async()=>{
    const p=(await c.query('SELECT * FROM products WHERE id=$1 FOR UPDATE',[id])).rows[0];if(!p)throw new NotFoundException();if(p.version!==input.version)throw changed();
    if(managedChannelMode()&&(await c.query('SELECT 1 FROM managed_products WHERE product_id=$1',[id])).rowCount)throw new BadRequestException('Bu yeni ürün ortak içerik kullanır. Başlık, açıklama ve fotoğrafları Ürünü düzenle ekranından değiştirin; seçilen kanallara otomatik yansır.');
    if(managedChannelMode()&&(await c.query('SELECT 1 FROM managed_products WHERE product_id=$1',[id])).rowCount)throw new BadRequestException('Bu yeni ürün ortak içerik kullanır. Başlık, açıklama ve fotoğrafları ürün düzenleme ekranından değiştirin.');
    const column=input.channel==='website'?'website_override':'trendyol_override';
    if(input.channel==='trendyol'){
     const fields=mergeContentFields(p.trendyol_content_fields,changedContentFields(p,{...p,trendyol_override:input.content}));
     await c.query('UPDATE products SET trendyol_override=$2,trendyol_content_pending=$3,trendyol_content_fields=$4,version=version+1,updated_at=now() WHERE id=$1',[id,JSON.stringify(input.content),fields.length>0,JSON.stringify(fields)]);
    }else await c.query('UPDATE products SET website_override=$2,version=version+1,updated_at=now() WHERE id=$1',[id,JSON.stringify(input.content)]);
    await queueWebsiteProductChange(c,[id],actor.id,`channel-content:${actor.id}:${id}:${key}`,{includeTrendyolMedia:input.channel==='trendyol'});
    await audit(c,actor.id,'product.channel-content',id,{channel:input.channel,before:p[column],after:input.content});
    return {ok:true,version:p.version+1,channel:input.channel,productId:id,actorId:canonicalUuid(actor.id),companyId:company.id,idempotencyKey:key!,providerContacted:false,publicationRequired:input.channel==='trendyol'};
   });
  });
 }
 async channelContentAttempt(id:string,actor:Actor,rawKey:unknown){
  id=canonicalUuid(z.string().uuid().parse(id));const key=z.string().uuid().parse(rawKey);
  const company=await this.db.companyProfile();
  return this.db.tx(async c=>{await c.query('SET TRANSACTION READ ONLY');await activeReceiptOwner(c,actor);await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`channel-content:${canonicalUuid(actor.id)}:${id}:${key}`]);
   const row=(await c.query('SELECT response FROM idempotency_records WHERE scope=$1 AND key=$2',[`channel-content:${canonicalUuid(actor.id)}:${id}`,key])).rows[0];
   return {state:row?'committed':'unconfirmed',actorId:canonicalUuid(actor.id),companyId:company.id,idempotencyKey:key,...(row?{result:row.response}: {})};});
 }
 async unarchive(id:string,raw:unknown,actor:Actor,key:string|undefined){
  id=canonicalUuid(z.string().uuid().parse(id));const input=z.object({version:z.number().int().positive()}).strict().parse(raw);
  return this.db.tx(async c=>{
   await requireCapability(c,actor,'catalog.edit',{lock:true});
   return idempotent(c,`product-unarchive:${canonicalUuid(actor.id)}:${id}`,key,input,async()=>{
    const p=(await c.query('SELECT * FROM products WHERE id=$1 FOR UPDATE',[id])).rows[0];if(!p)throw new NotFoundException();if(p.version!==input.version)throw changed();
    await c.query("UPDATE products SET inventory_archived=false,status=CASE WHEN status='archived' THEN 'draft' ELSE status END,version=version+1,updated_at=now() WHERE id=$1",[id]);
    await audit(c,actor.id,'product.unarchive.local',id,{channelsChanged:false});return {ok:true,version:p.version+1};
   });
  });
 }
}
