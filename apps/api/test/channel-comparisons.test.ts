import 'reflect-metadata';
import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {ForbiddenException,NotFoundException} from '@nestjs/common';
import {buildChannelComparison,ChannelComparisonsService,type ComparisonRecord} from '../src/channel-comparisons.js';
import {ChannelComparisonsController} from '../src/channel-comparisons-controller.js';
import {Db} from '../src/db.js';
import {settings} from '../src/config.js';
import {CatalogService} from '../src/catalog.js';
import {InventoryService} from '../src/inventory.js';
import {CompanyBoundaryError,ZENTRA_COMPANY_ID} from '../src/company-boundary.js';
import type {Actor,AuthService} from '../src/auth.js';
import type {Request} from 'express';

const now=Date.parse('2026-10-25T23:00:00.000Z'),company=ZENTRA_COMPANY_ID,actorId='00000000-0000-4000-8000-000000000001';
const row:ComparisonRecord={productId:'00000000-0000-4000-8000-000000000002',variantId:'00000000-0000-4000-8000-000000000003',sku:'SYNTHETIC',barcode:'001234',name:'Central title',description:'Central description',images:['/images/source.png'],websiteOverride:{title:'Website title'},trendyolOverride:{title:'Marketplace title'},websitePrice:10000,websiteListPrice:12000,trendyolPrice:15000,trendyolListPrice:17000,balance:20,reserved:4,safety:1,allocated:8,awaiting:3,suspended:false,observedPrice:15000,observedQuantity:5,verifiedAt:new Date(now-1000),observedContent:null,observedContentAt:null};
const field=(value:ReturnType<typeof buildChannelComparison>,key:string)=>value.fields.find(field=>field.key===key)!;
test('independent website/Trendyol prices and disjoint allocation budgets remain separate',()=>{
 const value=buildChannelComparison(row,[],undefined,company,actorId,now);assert.equal(field(value,'websiteSalePrice').target,10000);assert.equal(field(value,'websiteSalePrice').observed,null);assert.equal(field(value,'trendyolSalePrice').target,15000);assert.equal(field(value,'trendyolSalePrice').state,'match');assert.equal(field(value,'trendyolListPrice').observed,null);assert.equal(value.inventory.websiteAvailable,7);assert.equal(value.inventory.trendyolTarget,5);assert.equal(value.inventory.allocatedCapacity,8);assert.equal(value.inventory.awaitingOrders,3);
});
test('explicit zero stays observed zero and suspended stock never releases its held capacity',()=>{
 const value=buildChannelComparison({...row,suspended:true,observedQuantity:0},[],undefined,company,actorId,now);assert.equal(field(value,'trendyolQuantity').state,'match');assert.equal(field(value,'trendyolQuantity').observed,0);assert.equal(value.inventory.allocatedCapacity,8);assert.equal(value.inventory.trendyolTarget,0);
});
test('missing, old, future and invalid observation time never establishes a fresh difference',()=>{
 for(const [time,freshness] of [[null,'missing'],[new Date(now-60001),'stale'],[new Date(now+1),'invalid'],['invalid','invalid']] as const){const value=buildChannelComparison({...row,verifiedAt:time,observedPrice:1},[],undefined,company,actorId,now);assert.equal(field(value,'trendyolSalePrice').state,'unknown');assert.equal(field(value,'trendyolSalePrice').freshness,freshness);}
});
test('missing values remain unknown even with a recent timestamp while a real fresh difference has no manual attribution',()=>{
 const absent=buildChannelComparison({...row,observedQuantity:null},[],undefined,company,actorId,now);assert.equal(field(absent,'trendyolQuantity').state,'unknown');
 const different=buildChannelComparison({...row,observedPrice:0},[],undefined,company,actorId,now);assert.equal(field(different,'trendyolSalePrice').observed,0);assert.equal(field(different,'trendyolSalePrice').state,'different');assert.equal(different.attribution,'not-established');
});
test('pending own price jobs and allocation reductions prevent false external conflict attribution',()=>{
 const value=buildChannelComparison({...row,observedPrice:1,observedQuantity:8},[{kind:'price',count:1},{kind:'allocation_reduce',count:1}],4,company,actorId,now);assert.equal(field(value,'trendyolSalePrice').state,'pending');assert.equal(field(value,'trendyolQuantity').state,'pending');assert.equal(field(value,'trendyolQuantity').target,5);assert.equal(field(value,'trendyolQuantity').pendingTarget,1);assert.equal(value.inventory.allocatedCapacity,8);assert.equal(value.pending.count,2);
});
test('uncaptured content and list prices never copy central values into a pretend provider observation',()=>{
 const value=buildChannelComparison(row,[],undefined,company,actorId,now);for(const key of ['trendyolListPrice','trendyolTitle','trendyolDescription','trendyolImages']){assert.equal(field(value,key).observed,null);assert.equal(field(value,key).state,'unknown');}assert.equal(field(value,'websiteTitle').target,'Website title');assert.equal(field(value,'trendyolTitle').target,'Marketplace title');
});
test('partial captured content uses its own timestamp and provider image rewriting is not a proven content conflict',()=>{
 const value=buildChannelComparison({...row,observedContent:{contentId:123,title:'Marketplace title',images:['/provider/processed.webp']},observedContentAt:new Date(now-1000)},[],undefined,company,actorId,now);assert.equal(field(value,'trendyolTitle').state,'match');assert.equal(field(value,'trendyolDescription').state,'unknown');assert.equal(field(value,'trendyolImages').state,'unknown');assert.deepEqual(field(value,'trendyolImages').observed,['/provider/processed.webp']);assert.equal(field(value,'trendyolImages').reason,'provider_image_representation_requires_review');
 const stale=buildChannelComparison({...row,observedContent:{title:'Other'},observedContentAt:new Date(now-60001)},[],undefined,company,actorId,now);assert.equal(field(stale,'trendyolTitle').state,'unknown');assert.equal(field(stale,'trendyolSalePrice').state,'match');
});

const enabled=process.env.ZENTRA_INTEGRATION_TEST==='true',db=new Db(),service=new ChannelComparisonsService(db),catalog=new CatalogService(db),inventory=new InventoryService(db);
const actor:Actor={id:randomUUID(),email:'comparison@synthetic.invalid',name:'Synthetic comparison',role:'admin'};
before(async()=>{if(!enabled)return;const url=new URL(settings.databaseUrl);assert.equal(url.hostname,'127.0.0.1');assert.ok(['54329','54332','54339'].includes(url.port));assert.match(url.pathname,/^\/zentra_test_[0-9]+$/);await db.query("INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,'synthetic-no-login','admin')",[actor.id,actor.email,actor.name]);});
after(async()=>{await db.onModuleDestroy();});
async function product(){const id=randomUUID();const p=await catalog.create({name:'Synthetic comparison',brand:'TEST',category:'TEST',modelCode:id,images:['/images/synthetic.png'],variants:[{sku:id,barcode:'00'+id.replaceAll('-',''),priceCents:10000,listPriceCents:12000,trendyolPriceCents:15000,trendyolListPriceCents:17000,initialStock:20}]},actor,randomUUID());return {id:String(p.id),variant:String((p.variants as {id:string}[])[0]!.id)};}
test('actual PostgreSQL comparison is read-only and retains zero, separate prices and actor/company identity',{skip:!enabled},async()=>{
 const p=await product();await db.query('UPDATE channel_listings SET observed_price_cents=15000,observed_quantity=0,verified_at=now() WHERE variant_id=$1',[p.variant]);
 const before=(await db.query('SELECT (SELECT count(*)::int FROM audit_logs) AS audits,(SELECT count(*)::int FROM sync_jobs) AS jobs')).rows[0];
 const value=await service.get(p.variant,actor);assert.equal(value.companyId,company);assert.equal(value.actorId,actor.id);assert.equal(field(value,'trendyolQuantity').state,'match');assert.equal(field(value,'trendyolQuantity').target,0);assert.equal(field(value,'trendyolSalePrice').state,'match');assert.equal(field(value,'websiteSalePrice').target,10000);assert.equal(value.providerContacted,false);assert.equal(value.inventoryChanged,false);
 assert.deepEqual((await db.query('SELECT (SELECT count(*)::int FROM audit_logs) AS audits,(SELECT count(*)::int FROM sync_jobs) AS jobs')).rows[0],before);assert.equal((await db.query('SELECT balance FROM inventory_balances WHERE variant_id=$1',[p.variant])).rows[0].balance,20);
});
test('own pending and safety-stopped jobs are read as pending instead of remote manual edits',{skip:!enabled},async()=>{
 const p=await product();await inventory.allocate(p.variant,{quantity:8,reason:'Synthetic comparison allocation'},actor,randomUUID());await db.query('UPDATE channel_listings SET observed_quantity=0,verified_at=now() WHERE variant_id=$1',[p.variant]);await db.query("UPDATE sync_jobs SET status='safety_stopped' WHERE variant_id=$1",[p.variant]);
 const value=await service.get(p.variant,actor);assert.equal(field(value,'trendyolQuantity').state,'pending');assert.equal(value.inventory.allocatedCapacity,8);assert.equal((await db.query('SELECT allocated FROM inventory_balances WHERE variant_id=$1',[p.variant])).rows[0].allocated,8);
});
test('inactive or nonexistent actors and unknown variants cannot read a comparison',{skip:!enabled},async()=>{
 const p=await product();await assert.rejects(service.get(p.variant,{...actor,id:randomUUID()}),ForbiddenException);await db.query('UPDATE users SET active=false WHERE id=$1',[actor.id]);try{await assert.rejects(service.get(p.variant,actor),ForbiddenException);}finally{await db.query('UPDATE users SET active=true WHERE id=$1',[actor.id]);}await assert.rejects(service.get(randomUUID(),actor),NotFoundException);
});
test('wrong company binding rejects the read before comparison data while controller always authenticates',{skip:!enabled},async()=>{
 const p=await product(),wrong=Object.create(Db.prototype) as Db;Object.defineProperty(wrong,'pool',{value:new pg.Pool({connectionString:settings.databaseUrl})});Object.defineProperty(wrong,'companyId',{value:randomUUID()});try{await assert.rejects(new ChannelComparisonsService(wrong).get(p.variant,actor),error=>error instanceof CompanyBoundaryError);}finally{await wrong.onModuleDestroy();}
 let authenticated=0;const auth={require:async()=>{authenticated++;return actor;}} as unknown as AuthService;const controller=new ChannelComparisonsController(auth,service);assert.equal((await controller.get(p.variant,{} as Request)).variantId,p.variant);assert.equal(authenticated,1);
});
