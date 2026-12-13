import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import pg from 'pg';
import {Db} from '../src/db.js';
import {settings} from '../src/config.js';
import {CatalogService} from '../src/catalog.js';
import {ProductPublicationService} from '../src/product-publication.js';
import {ProductBulkEditsService} from '../src/product-bulk-edits.js';
import {InventoryOperationsService} from '../src/inventory-operations.js';
import type {Actor} from '../src/auth.js';
import {testDatabasePort} from './integration-test-port.js';
const enabled=process.env.ZENTRA_INTEGRATION_TEST==='true';
globalThis.fetch=async()=>{throw new Error('Provider/network calls are forbidden in managed publication tests');};
async function isolated(run:(db:Db,catalog:CatalogService,publish:ProductPublicationService,actor:Actor)=>Promise<void>){
 const url=new URL(settings.databaseUrl);assert.equal(url.hostname,'127.0.0.1');assert.match(url.pathname,/^\/zentra_test_[0-9]+$/);assert.equal(Number(url.port),testDatabasePort());assert.equal(process.env.INVENTORY_MANAGED_CHANNELS_MODE,'new-products');
 const owner=new pg.Pool({connectionString:url.href}),schema='zn_managed_pub_'+randomUUID().replaceAll('-','');let db:Db|undefined;
 try{
  await owner.query('CREATE SCHEMA '+schema);db=Object.create(Db.prototype) as Db;Object.defineProperty(db,'pool',{value:new pg.Pool({connectionString:url.href,max:10,options:'-c search_path='+schema})});
  const dir=new URL('../migrations/',import.meta.url);for(const name of(await readdir(dir)).filter(name=>name.endsWith('.sql')).sort())await db.query(await readFile(new URL(name,dir),'utf8'));
  const actor:Actor={id:randomUUID(),email:randomUUID()+'@example.invalid',name:'Synthetic publication admin',role:'admin'};await db.query("INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,'not-a-login-hash','admin')",[actor.id,actor.email,actor.name]);
  await run(db,new CatalogService(db),new ProductPublicationService(db),actor);
 }finally{await db?.onModuleDestroy();assert.match(schema,/^zn_managed_pub_[a-f0-9]{32}$/);await owner.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await owner.end();}
}
const product=(catalog:CatalogService,actor:Actor)=>catalog.create({name:'Synthetic new dress',description:'Isolated only',brand:'Synthetic',category:'Dress',modelCode:randomUUID(),images:['https://images.example.com/synthetic.jpg'],variants:[{options:{color:'Siyah',size:'M'},priceCents:10000,listPriceCents:12000,initialStock:2,vatRate:10,origin:'TR'}],publication:{website:false,trendyol:false}},actor,randomUUID());
async function legacy(db:Db){const id=randomUUID(),jobId=randomUUID();await db.query("INSERT INTO products(id,name,brand,category,model_code,images) VALUES($1,'Old synthetic','Old','Dress',$2,'[]')",[id,'OLD-'+id]);await db.query("INSERT INTO sync_jobs(id,kind,product_id,target_version,payload) VALUES($1,'publish',$2,1,'{}')",[jobId,id]);return{id,jobId};}

test('explicit multi-selection excludes old products and cannot drain unrelated historical jobs',{skip:!enabled},()=>isolated(async(db,catalog,publish,actor)=>{
 const old=await legacy(db),a=await product(catalog,actor),b=await product(catalog,actor),untouched=(await db.query('SELECT row_to_json(j) AS value FROM sync_jobs j WHERE id=$1',[old.jobId])).rows[0].value;
 const all=await publish.preview({selection:{mode:'all'},publication:{website:true,trendyol:true}},actor);assert.deepEqual(all.items.map(item=>item.id).sort(),[a.id,b.id].sort());
 const preview=await publish.preview({selection:{mode:'selected',productIds:[old.id,a.id,b.id]},publication:{website:true,trendyol:true}},actor);assert.equal(preview.eligibleCount,2);assert.equal(preview.blockedCount,1);assert.match(preview.items.find(item=>item.id===old.id)!.issues.join(' '),/eski katalog/);
 const key=randomUUID(),body={reviewToken:preview.reviewToken},result=await publish.commit(body,actor,key);assert.equal(result.submitted,2);assert.equal(result.failed,1);assert.equal(result.pending,2);assert.deepEqual(await publish.commit(body,actor,key),result);
 const progress=await publish.operation(result.operationId,actor);assert.equal(progress.counts.pending,2);assert.equal(progress.counts.notSubmitted,1);assert.ok(progress.items.filter(item=>item.productId!==old.id).every(item=>item.jobs.some(job=>job.kind==='managed_product')));
 assert.deepEqual((await db.query('SELECT row_to_json(j) AS value FROM sync_jobs j WHERE id=$1',[old.jobId])).rows[0].value,untouched);assert.equal((await db.query('SELECT website_published,trendyol_desired FROM products WHERE id=$1',[old.id])).rows[0].website_published,false);
 assert.equal((await db.query("SELECT count(*)::int AS n FROM sync_jobs WHERE channel='trendyol'")).rows[0].n,1);
}));

test('publication progress uses only the captured new-product revision and preserves uncertain outcomes',{skip:!enabled},()=>isolated(async(db,catalog,publish,actor)=>{
 const p=await product(catalog,actor),preview=await publish.preview({selection:{mode:'selected',productIds:[p.id]},publication:{website:false,trendyol:true}},actor),result=await publish.commit({reviewToken:preview.reviewToken},actor,randomUUID());
 const initial=await publish.operation(result.operationId,actor),managed=initial.items[0].jobs.find(job=>job.kind==='managed_product')!;assert.ok(managed);assert.equal(initial.items[0].state,'pending');
 await db.query("UPDATE managed_channel_jobs SET status='unknown' WHERE id=$1",[managed.id]);assert.equal((await publish.operation(result.operationId,actor)).items[0].state,'uncertain');
 await db.query('UPDATE variants SET price_cents=price_cents+100,version=version+1 WHERE product_id=$1',[p.id]);const later=(await db.query('SELECT id FROM managed_channel_jobs WHERE product_id=$1 ORDER BY revision DESC LIMIT 1',[p.id])).rows[0];assert.notEqual(later.id,managed.id);
 const after=await publish.operation(result.operationId,actor);assert.equal(after.items[0].state,'uncertain');assert.ok(!after.items[0].jobs.some(job=>job.id===later.id));
}));

test('managed bulk price review mirrors either single-channel input and commit matches every reviewed price',{skip:!enabled},()=>isolated(async(db,catalog,_publish,actor)=>{
 const a=await product(catalog,actor),b=await product(catalog,actor),bulk=new ProductBulkEditsService(db),ids=[a.id,b.id] as string[];
 const preview=await bulk.preview({productIds:ids,changes:{webPriceCents:11000}},actor);assert.ok(preview.items.every(item=>item.variants.every(variant=>variant.after.webPriceCents===11000&&variant.after.trendyolPriceCents===11000)));
 const receipt=await bulk.commit({reviewToken:preview.reviewToken},actor,randomUUID());assert.equal(receipt.updatedProducts,2);assert.equal(receipt.updatedVariants,2);
 for(const item of preview.items)for(const variant of item.variants){const row=(await db.query('SELECT price_cents,list_price_cents,trendyol_price_cents,trendyol_list_price_cents FROM variants WHERE id=$1',[variant.id])).rows[0];assert.deepEqual(row,{price_cents:variant.after.webPriceCents,list_price_cents:variant.after.webListPriceCents,trendyol_price_cents:variant.after.trendyolPriceCents,trendyol_list_price_cents:variant.after.trendyolListPriceCents});}
 await assert.rejects(bulk.preview({productIds:ids,changes:{webPriceCents:10000,trendyolPriceCents:9000}},actor),/ortak fiyat/);
 const ty=await bulk.preview({productIds:ids,changes:{trendyolListPriceCents:13000}},actor);assert.ok(ty.items.every(item=>item.variants.every(variant=>variant.after.webListPriceCents===13000&&variant.after.trendyolListPriceCents===13000)));
}));

test('managed product directs shared content edits to the central product form without a database error',{skip:!enabled},()=>isolated(async(_db,catalog,publish,actor)=>{
 const p=await product(catalog,actor);await assert.rejects(publish.channelContent(String(p.id),{version:p.version,channel:'website',content:{title:'Different channel title'}},actor,randomUUID()),/ortak içerik/);assert.equal((await catalog.get(String(p.id))).name,p.name);
}));

test('managed CSV import generates permanent unique barcodes without requesting SKU/barcode or publishing externally',{skip:!enabled},()=>isolated(async(db,_catalog,_publish,actor)=>{
 const service=new InventoryOperationsService(db),model=randomUUID(),csv='modelCode,name,brand,category,color,size,webPrice,stock\n'+[model,'Synthetic import','Synthetic','Dress','Siyah','M','100.00','2'].join(',')+'\n'+[model,'Synthetic import','Synthetic','Dress','Siyah','L','100.00','1'].join(',');
 const preview=await service.previewImport({csv},actor);assert.deepEqual(preview.errors,[]);assert.equal(preview.valid,true);assert.equal(preview.externalPublication,false);assert.equal((await service.previewImport({csv},actor)).reviewToken,preview.reviewToken);
 const body={csv,reviewToken:preview.reviewToken},key=randomUUID(),result=await service.import(body,actor,key);assert.deepEqual(await service.import(body,actor,key),result);
 const rows=(await db.query('SELECT v.barcode,p.website_published,p.trendyol_desired FROM variants v JOIN products p ON p.id=v.product_id WHERE p.model_code=$1',[model])).rows;assert.equal(rows.length,2);assert.equal(new Set(rows.map(row=>row.barcode)).size,2);assert.ok(rows.every(row=>/^ZI-[A-F0-9]{32}$/.test(row.barcode)&&!row.website_published&&!row.trendyol_desired));assert.equal((await db.query('SELECT count(*)::int AS n FROM managed_channel_jobs')).rows[0].n,0);
}));
