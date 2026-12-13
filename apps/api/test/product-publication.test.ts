import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import pg from 'pg';
import {ConflictException,ForbiddenException,GoneException} from '@nestjs/common';
import {Db} from '../src/db.js';
import {settings} from '../src/config.js';
import {CatalogService} from '../src/catalog.js';
import {ProductPublicationService} from '../src/product-publication.js';
import {StaffListsService} from '../src/staff-lists.js';
import {PublicDiscoveryService} from '../src/public-discovery.js';
import {ProductBulkEditsService} from '../src/product-bulk-edits.js';
import type {Actor} from '../src/auth.js';
import {testDatabasePort} from './integration-test-port.js';
const enabled=process.env.ZENTRA_INTEGRATION_TEST==='true';
async function isolated(run:(db:Db,catalog:CatalogService,publish:ProductPublicationService,actor:Actor)=>Promise<void>){
 const url=new URL(settings.databaseUrl);assert.match(url.pathname,/^\/zentra_test_[0-9]+$/);assert.equal(url.hostname,'127.0.0.1');assert.equal(Number(url.port),testDatabasePort());
 const owner=new pg.Pool({connectionString:url.href}),schema='zn_publish_'+randomUUID().replaceAll('-','');let db:Db|undefined;
 try{
  const identity=(await owner.query('SELECT current_database() AS name,inet_server_port() AS port')).rows[0];assert.match(identity.name,/^zentra_test_[0-9]+$/);assert.equal(identity.port,testDatabasePort());
  await owner.query('CREATE SCHEMA '+schema);db=Object.create(Db.prototype) as Db;Object.defineProperty(db,'pool',{value:new pg.Pool({connectionString:url.href,max:10,options:'-c search_path='+schema})});
  const dir=new URL('../migrations/',import.meta.url);for(const file of (await readdir(dir)).filter(v=>v.endsWith('.sql')).sort())await db.query(await readFile(new URL(file,dir),'utf8'));
  const actor:Actor={id:randomUUID(),email:randomUUID()+'@example.invalid',name:'Synthetic publication',role:'admin'};
  await db.query("INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,'not-a-login-hash','admin')",[actor.id,actor.email,actor.name]);
  await run(db,new CatalogService(db),new ProductPublicationService(db),actor);
 }finally{await db?.onModuleDestroy();try{assert.match(schema,/^zn_publish_[a-f0-9]{32}$/);await owner.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');}finally{await owner.end();}}
}
async function product(catalog:CatalogService,actor:Actor,publication?:{website:boolean;trendyol:boolean}){return catalog.create({name:'Synthetic dress',description:'No customer data',brand:'Zentra Inventory',category:'Dress',modelCode:randomUUID(),images:['/images/synthetic.png'],variants:[{sku:randomUUID(),barcode:'00'+randomUUID().replaceAll('-',''),options:{Renk:'Siyah',Beden:'M'},priceCents:10000,listPriceCents:12000,trendyolPriceCents:14000,trendyolListPriceCents:15000,initialStock:10}],...(publication?{publication}:{})},actor,randomUUID());}
const code=(error:unknown,value:string)=>error instanceof ConflictException&&(error.getResponse() as {code?:string}).code===value;

test('retained direct publication cannot bypass photo/archive eligibility and removal remains available',{skip:!enabled},()=>isolated(async(db,catalog,_publish,actor)=>{
 const p=await product(catalog,actor);await catalog.archive(String(p.id),actor,randomUUID());
 for(const channel of ['website','trendyol'])await assert.rejects(catalog.publish(String(p.id),{channel,publish:true},actor,randomUUID()),ConflictException);
 const other=await product(catalog,actor);await db.query("UPDATE products SET images='[]'::jsonb WHERE id=$1",[other.id]);
 await assert.rejects(catalog.publish(String(other.id),{channel:'website',publish:true},actor,randomUUID()));
 assert.equal((await db.query('SELECT website_published FROM products WHERE id=$1',[other.id])).rows[0].website_published,false);
 await db.query('UPDATE products SET website_published=true WHERE id=$1',[p.id]);await catalog.publish(String(p.id),{channel:'website',publish:false},actor,randomUUID());assert.equal((await catalog.get(String(p.id))).websitePublished,false);
}));
test('atomic create records both channel choices, separate prices and one zero-allocation provider intent', {skip:!enabled},()=>isolated(async(db,catalog,_p,actor)=>{
 const p=await product(catalog,actor,{website:true,trendyol:true});assert.equal(p.websitePublished,true);assert.equal(p.trendyolDesired,true);assert.equal(p.status,'active');
 const row=(await db.query('SELECT b.balance,b.allocated,v.price_cents,v.trendyol_price_cents FROM variants v JOIN inventory_balances b ON b.variant_id=v.id WHERE v.product_id=$1',[p.id])).rows[0];assert.deepEqual(row,{balance:10,allocated:0,price_cents:10000,trendyol_price_cents:14000});
 assert.equal((await db.query("SELECT count(*)::int AS n FROM sync_jobs WHERE product_id=$1 AND kind='publish'",[p.id])).rows[0].n,1);
}));
test('concurrent same-key confirmation creates one provider job and owner-bound durable receipt',{skip:!enabled},()=>isolated(async(db,catalog,publish,actor)=>{
 const p=await product(catalog,actor);const preview=await publish.preview({selection:{mode:'selected',productIds:[p.id]},publication:{website:true,trendyol:true}},actor),key=randomUUID();
 const [a,b]=await Promise.all([publish.commit({reviewToken:preview.reviewToken},actor,key),publish.commit({reviewToken:preview.reviewToken},actor,key)]);assert.deepEqual(a,b);assert.equal(a.submitted,1);assert.equal(a.pending,1);assert.equal(a.actorId,actor.id);assert.equal(a.idempotencyKey,key);assert.equal(a.reviewToken,preview.reviewToken);
 const attempt=await publish.attempt(actor,key);assert.equal(attempt.state,'committed');assert.deepEqual(attempt.result,a);assert.deepEqual((await db.query('SELECT channel,count(*)::int AS n FROM sync_jobs GROUP BY channel ORDER BY channel')).rows,[{channel:'trendyol',n:1},{channel:'website',n:1}]);
 const progress=await publish.operation(a.operationId,actor);assert.equal(progress.counts.pending,1);assert.equal(progress.items[0].jobs.length,2);
}));
test('price or stock drift rejects the whole reviewed cohort without publishing another selected product',{skip:!enabled},()=>isolated(async(db,catalog,publish,actor)=>{
 const a=await product(catalog,actor),b=await product(catalog,actor);const preview=await publish.preview({selection:{mode:'selected',productIds:[a.id,b.id]},publication:{website:true,trendyol:false}},actor);
 await db.query('UPDATE variants SET price_cents=price_cents+1,version=version+1 WHERE product_id=$1',[b.id]);
 await assert.rejects(publish.commit({reviewToken:preview.reviewToken},actor,randomUUID()),error=>code(error,'PUBLICATION_REVIEW_CHANGED'));
 assert.equal((await db.query('SELECT count(*)::int AS n FROM products WHERE website_published')).rows[0].n,0);assert.equal((await db.query('SELECT count(*)::int AS n FROM sync_jobs')).rows[0].n,0);
}));

test('Trendyol-only reviewed selection queues media preparation without exposing the product in the website catalog',{skip:!enabled},()=>isolated(async(db,catalog,publish,actor)=>{
 const p=await product(catalog,actor),review=await publish.preview({selection:{mode:'selected',productIds:[p.id]},publication:{website:false,trendyol:true}},actor);
 const result=await publish.commit({reviewToken:review.reviewToken},actor,randomUUID());assert.equal(result.pending,1);
 const stored=await catalog.get(String(p.id));assert.equal(stored.websitePublished,false);assert.equal(stored.trendyolDesired,true);assert.equal((await new PublicDiscoveryService(db).discover({})).total,0);
 const media=(await db.query("SELECT product_id,variant_id,payload FROM sync_jobs WHERE channel='website' AND kind='catalog_snapshot'")).rows;assert.equal(media.length,1);assert.equal(media[0].product_id,null);assert.equal(media[0].variant_id,null);assert.deepEqual(media[0].payload.causeProductIds,[p.id]);
 assert.equal((await publish.operation(result.operationId,actor)).items[0].jobs.length,2);
}));
test('local archive preserves the published storefront and explicit channel removal still works',{skip:!enabled},()=>isolated(async(db,catalog,publish,actor)=>{
 const p=await product(catalog,actor,{website:true,trendyol:false}),beforeJobs=(await db.query('SELECT * FROM sync_jobs ORDER BY id')).rows;await catalog.archive(String(p.id),actor,randomUUID());const archived=await catalog.get(String(p.id));assert.equal(archived.inventoryArchived,true);assert.equal(archived.status,'active');assert.equal(archived.websitePublished,true);
 assert.equal((await new PublicDiscoveryService(db).discover({})).total,1);assert.deepEqual((await db.query('SELECT * FROM sync_jobs ORDER BY id')).rows,beforeJobs);assert.equal(beforeJobs.length,1);assert.equal(beforeJobs[0].channel,'website');
 const preview=await publish.preview({selection:{mode:'selected',productIds:[p.id]},publication:{website:false,trendyol:false}},actor);assert.equal(preview.eligibleCount,1);await publish.commit({reviewToken:preview.reviewToken},actor,randomUUID());assert.equal((await new PublicDiscoveryService(db).discover({})).total,0);
}));
test('channel overrides are independent, version guarded and idempotently recoverable',{skip:!enabled},()=>isolated(async(db,catalog,publish,actor)=>{
 const p=await product(catalog,actor,{website:true,trendyol:false}),key=randomUUID(),body={version:p.version,channel:'website',content:{title:'Website-only title',description:'Website-only description',images:['/images/website.png']}};
 const receipt=await publish.channelContent(String(p.id),body,actor,key);assert.deepEqual(await publish.channelContent(String(p.id),body,actor,key),receipt);assert.equal(receipt.productId,p.id);assert.equal(receipt.idempotencyKey,key);
 const {item:detail}=await new PublicDiscoveryService(db).detail(String(p.id));assert.equal(detail.name,'Website-only title');assert.deepEqual(detail.images,['/images/website.png']);assert.equal((await catalog.get(String(p.id))).name,'Synthetic dress');assert.equal((await publish.channelContentAttempt(String(p.id),actor,key)).state,'committed');
}));
test('expired uncommitted review is final only after serialized attempt read; old committed receipt survives expiry',{skip:!enabled},()=>isolated(async(db,catalog,publish,actor)=>{
 const p=await product(catalog,actor),a=await publish.preview({selection:{mode:'selected',productIds:[p.id]},publication:{website:true,trendyol:false}},actor),key=randomUUID();await db.query("UPDATE product_publication_reviews SET expires_at=now()-interval '1 second' WHERE id=$1",[a.reviewToken]);await assert.rejects(publish.commit({reviewToken:a.reviewToken},actor,key),error=>error instanceof GoneException);assert.equal((await publish.attempt(actor,key)).state,'unconfirmed');
 const b=await publish.preview({selection:{mode:'selected',productIds:[p.id]},publication:{website:true,trendyol:false}},actor),key2=randomUUID(),committed=await publish.commit({reviewToken:b.reviewToken},actor,key2);await db.query("UPDATE product_publication_reviews SET expires_at=now()-interval '1 second' WHERE id=$1",[b.reviewToken]);assert.deepEqual(await publish.commit({reviewToken:b.reviewToken},actor,key2),committed);
}));
test('global filters and total enforce color and size on the same variant across pages',{skip:!enabled},()=>isolated(async(db,catalog,_publish,actor)=>{
 const p=await product(catalog,actor);await catalog.addVariant(String(p.id),{version:p.version,sku:randomUUID(),barcode:randomUUID().replaceAll('-',''),options:{Renk:'Beyaz',Beden:'L'},priceCents:10000,listPriceCents:12000},actor,randomUUID());const lists=new StaffListsService(db);
 assert.equal((await lists.products({color:'Siyah',size:'L'},actor)).total,0);assert.equal((await lists.products({color:'Beyaz',size:'L',limit:'1'},actor)).total,1);assert.equal((await lists.products({search:String(p.modelCode)},actor)).total,1);
}));
test('forged or revoked actors cannot publish or use another actor review',{skip:!enabled},()=>isolated(async(db,catalog,publish,actor)=>{
 const p=await product(catalog,actor),review=await publish.preview({selection:{mode:'selected',productIds:[p.id]},publication:{website:true,trendyol:false}},actor);
 const foreign={...actor,id:randomUUID()};await assert.rejects(publish.commit({reviewToken:review.reviewToken},foreign,randomUUID()),error=>error instanceof ForbiddenException);
 await db.query("UPDATE users SET capability_overrides=$2 WHERE id=$1",[actor.id,JSON.stringify({'channel.publish':false})]);await assert.rejects(publish.commit({reviewToken:review.reviewToken},actor,randomUUID()),error=>error instanceof ForbiddenException);assert.equal((await catalog.get(String(p.id))).websitePublished,false);
}));
test('bulk price/category confirmation changes only selected products and intended channel prices',{skip:!enabled},()=>isolated(async(db,catalog,_publish,actor)=>{
 const a=await product(catalog,actor),b=await product(catalog,actor),bulk=new ProductBulkEditsService(db);
 const balances=(await db.query('SELECT * FROM inventory_balances ORDER BY variant_id')).rows,movements=(await db.query('SELECT * FROM inventory_movements ORDER BY id')).rows;
 const preview=await bulk.preview({productIds:[a.id],changes:{category:'Updated category',webPriceCents:11000}},actor);const result=await bulk.commit({reviewToken:preview.reviewToken},actor,randomUUID());assert.equal(result.updatedProducts,1);assert.equal(result.updatedVariants,1);assert.equal(result.channelJobsQueued,0);
 const current=await catalog.get(String(a.id)),untouched=await catalog.get(String(b.id));assert.equal(current.category,'Updated category');assert.equal(untouched.category,'Dress');const variants=current.variants as {priceCents:number;trendyolPriceCents:number}[];assert.equal(variants[0]!.priceCents,11000);assert.equal(variants[0]!.trendyolPriceCents,14000);
 assert.deepEqual((await db.query('SELECT * FROM inventory_balances ORDER BY variant_id')).rows,balances);assert.deepEqual((await db.query('SELECT * FROM inventory_movements ORDER BY id')).rows,movements);
}));
test('bulk duplicate confirmation queues one price intent and recovers its exact bound receipt',{skip:!enabled},()=>isolated(async(db,catalog,_publish,actor)=>{
 const p=await product(catalog,actor,{website:false,trendyol:true}),bulk=new ProductBulkEditsService(db);const review=await bulk.preview({productIds:[p.id],changes:{trendyolPriceCents:14500}},actor),key=randomUUID();
 const [a,b]=await Promise.all([bulk.commit({reviewToken:review.reviewToken},actor,key),bulk.commit({reviewToken:review.reviewToken},actor,key)]);assert.deepEqual(a,b);assert.equal(a.updatedVariants,1);assert.equal(a.channelJobsQueued,1);assert.equal(a.idempotencyKey,key);assert.equal(a.reviewToken,review.reviewToken);assert.deepEqual((await bulk.attempt(actor,key)).result,a);
 assert.equal((await db.query("SELECT count(*)::int AS n FROM sync_jobs WHERE kind='price'")).rows[0].n,1);
}));
test('a stale bulk cohort writes nothing, terminally invalidates review and accepts explicit fresh review',{skip:!enabled},()=>isolated(async(db,catalog,_publish,actor)=>{
 const a=await product(catalog,actor),b=await product(catalog,actor),bulk=new ProductBulkEditsService(db),review=await bulk.preview({productIds:[a.id,b.id],changes:{category:'Batch'}},actor),key=randomUUID();
 await db.query('UPDATE variants SET price_cents=10001,version=version+1 WHERE product_id=$1',[b.id]);await assert.rejects(bulk.commit({reviewToken:review.reviewToken},actor,key),error=>code(error,'BULK_EDIT_REVIEW_CHANGED'));
 assert.equal((await bulk.attempt(actor,key)).state,'unconfirmed');assert.ok((await db.query('SELECT invalidated_at FROM product_publication_reviews WHERE id=$1',[review.reviewToken])).rows[0].invalidated_at);
 assert.equal((await catalog.get(String(a.id))).category,'Dress');assert.equal((await catalog.get(String(b.id))).category,'Dress');
 const fresh=await bulk.preview({productIds:[a.id,b.id],changes:{category:'Batch'}},actor);assert.equal((await bulk.commit({reviewToken:fresh.reviewToken},actor,randomUUID())).updatedProducts,2);
}));
test('expired bulk review can never write; expired committed replay still reads its prior outcome',{skip:!enabled},()=>isolated(async(db,catalog,_publish,actor)=>{
 const p=await product(catalog,actor),bulk=new ProductBulkEditsService(db),review=await bulk.preview({productIds:[p.id],changes:{category:'Expired'}},actor),key=randomUUID();await db.query("UPDATE product_publication_reviews SET expires_at=now()-interval '1 second' WHERE id=$1",[review.reviewToken]);await assert.rejects(bulk.commit({reviewToken:review.reviewToken},actor,key),error=>error instanceof GoneException);assert.equal((await bulk.attempt(actor,key)).state,'unconfirmed');assert.equal((await catalog.get(String(p.id))).category,'Dress');
}));
test('bulk validates list prices, duplicate targets and every changed field permission before mutation',{skip:!enabled},()=>isolated(async(db,catalog,_publish,actor)=>{
 const p=await product(catalog,actor),bulk=new ProductBulkEditsService(db);await assert.rejects(bulk.preview({productIds:[p.id],changes:{webPriceCents:13000}},actor));await assert.rejects(bulk.preview({productIds:[p.id,p.id],changes:{category:'Duplicate'}},actor));
 await db.query('UPDATE users SET capability_overrides=$2 WHERE id=$1',[actor.id,JSON.stringify({'price.edit':false})]);await assert.rejects(bulk.preview({productIds:[p.id],changes:{category:'Allowed category',webPriceCents:11000}},actor),error=>error instanceof ForbiddenException);
 const review=await bulk.preview({productIds:[p.id],changes:{category:'Allowed category'}},actor);assert.equal((await bulk.commit({reviewToken:review.reviewToken},actor,randomUUID())).updatedProducts,1);
}));
test('receipt lookup remains read-only and actor-owned after write capability revocation',{skip:!enabled},()=>isolated(async(db,catalog,publish,actor)=>{
 const p=await product(catalog,actor),review=await publish.preview({selection:{mode:'selected',productIds:[p.id]},publication:{website:true,trendyol:false}},actor),key=randomUUID(),receipt=await publish.commit({reviewToken:review.reviewToken},actor,key);
 await db.query('UPDATE users SET capability_overrides=$2 WHERE id=$1',[actor.id,JSON.stringify({'channel.publish':false,'catalog.edit':false,'price.edit':false})]);assert.deepEqual((await publish.attempt(actor,key)).result,receipt);await assert.rejects(publish.commit({reviewToken:review.reviewToken},actor,randomUUID()),error=>error instanceof ForbiddenException);
}));
test('editing content for an already requested Trendyol product queues the reviewed update exactly once',{skip:!enabled},()=>isolated(async(db,catalog,publish,actor)=>{
 const p=await product(catalog,actor,{website:false,trendyol:true});await publish.channelContent(String(p.id),{version:p.version,channel:'trendyol',content:{title:'New reviewed channel title'}},actor,randomUUID());
 const review=await publish.preview({selection:{mode:'selected',productIds:[p.id]},publication:{website:false,trendyol:true}},actor),key=randomUUID();const result=await publish.commit({reviewToken:review.reviewToken},actor,key);assert.equal(result.pending,1);assert.deepEqual(await publish.commit({reviewToken:review.reviewToken},actor,key),result);
 const jobs=(await db.query("SELECT * FROM sync_jobs WHERE kind='content'")).rows;assert.equal(jobs.length,1);assert.equal(jobs[0].payload.publicationOperationId,result.operationId);assert.deepEqual(jobs[0].payload.contentFields,['title']);assert.equal((await db.query('SELECT trendyol_content_pending FROM products WHERE id=$1',[p.id])).rows[0].trendyol_content_pending,false);
 const state=await publish.operation(result.operationId,actor);assert.equal(state.counts.pending,1);await db.query("UPDATE sync_jobs SET status='unknown' WHERE id=$1",[jobs[0].id]);assert.equal((await publish.operation(result.operationId,actor)).counts.uncertain,1);
}));
async function taxonomy(db:Db){
 await db.query("INSERT INTO inventory_integrations(provider,company_id,environment,seller_id) VALUES('trendyol','a7cb1858-1e5d-4a1d-a682-9d3f5d9cd3dd','stage','123')");
 const entries:{key:string;payload:unknown}[]=[{key:'categories',payload:{categories:[{id:100,name:'Synthetic leaf',subCategories:[]}]}},{key:'brands:0',payload:{brands:[{id:7,name:'Zentra Inventory'}],size:1000}},{key:'attributes:100',payload:{categoryAttributes:[{attribute:{id:5,name:'Synthetic color'},required:true,allowCustom:false,allowMultipleAttributeValues:false}]}},{key:'values:100:5:0',payload:{content:[{attributeValueId:11,attributeValue:'Synthetic black'}],totalPages:1,size:1000}}];
 for(const entry of entries)await db.query('INSERT INTO channel_taxonomy_cache(cache_key,payload) VALUES($1,$2)',['trendyol:stage:123:'+entry.key,JSON.stringify(entry.payload)]);
}
const mappedInput=(attributes:unknown[])=>({name:'Mapped synthetic dress',description:'Synthetic fixture only',brand:'Zentra Inventory',category:'Dress',modelCode:randomUUID(),images:['/images/synthetic.png'],variants:[{sku:randomUUID(),barcode:'00'+randomUUID().replaceAll('-',''),options:{Renk:'Siyah',Beden:'M'},priceCents:10000,listPriceCents:12000,initialStock:0,trendyolMapping:{categoryId:100,brandId:7,attributes}}]});
test('category-dependent required attributes validate and persist in the same product creation transaction',{skip:!enabled},()=>isolated(async(db,catalog,_publish,actor)=>{
 await taxonomy(db);const input=mappedInput([{attributeId:5,attributeValueId:11}]),key=randomUUID(),p=await catalog.create(input,actor,key),again=await catalog.create(input,actor,key);assert.equal(again.id,p.id);
 const mapping=(await db.query('SELECT l.mapping FROM channel_listings l JOIN variants v ON v.id=l.variant_id WHERE v.product_id=$1',[p.id])).rows[0].mapping;assert.deepEqual(mapping,input.variants[0].trendyolMapping);
}));
test('missing or unknown category attributes never leave a partial product or opening ledger',{skip:!enabled},()=>isolated(async(db,catalog,_publish,actor)=>{
 await taxonomy(db);for(const attributes of [[],[{attributeId:5,attributeValueId:999}]])await assert.rejects(catalog.create(mappedInput(attributes),actor,randomUUID()));assert.equal((await db.query('SELECT count(*)::int AS n FROM products')).rows[0].n,0);assert.equal((await db.query('SELECT count(*)::int AS n FROM inventory_movements')).rows[0].n,0);
}));
test('expired cached references cannot validate a new mapping but an unmapped Inventory draft still saves',{skip:!enabled},()=>isolated(async(db,catalog,_publish,actor)=>{
 await taxonomy(db);await db.query("UPDATE channel_taxonomy_cache SET refreshed_at=now()-interval '8 days'");await assert.rejects(catalog.create(mappedInput([{attributeId:5,attributeValueId:11}]),actor,randomUUID()),error=>error instanceof ConflictException);assert.equal((await db.query('SELECT count(*)::int AS n FROM products')).rows[0].n,0);assert.ok((await product(catalog,actor)).id);
}));
