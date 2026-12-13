import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import pg from 'pg';
import {Db} from '../src/db.js';
import {settings} from '../src/config.js';
import {CatalogService} from '../src/catalog.js';
import {ManagedChannelWorker} from '../src/managed-channel-worker.js';
import {ManagedOrderService} from '../src/managed-orders.js';
import {OrderPoller} from '../src/order-poller.js';
import {SyncService} from '../src/sync.js';
import {PublicDiscoveryService} from '../src/public-discovery.js';
import {InventoryService} from '../src/inventory.js';
import {InventoryOperationsService} from '../src/inventory-operations.js';
import {PlatformPricesService} from '../src/platform-prices.js';
import {ProductEditsService} from '../src/product-edits.js';
import {ManagedChannelsService} from '../src/managed-channels.js';
import {AmbiguousWriteError,TrendyolError,parseBatchResult,type TrendyolClient,type BatchResult,type ProductPageQuery} from '../src/channels/index.js';
import type {ChannelRuntimePort} from '../src/channel-runtime-port.js';
import type {Actor} from '../src/auth.js';
import {syntheticIntegration} from './fixtures/integration-binding.js';
import {testDatabasePort} from './integration-test-port.js';
const enabled=process.env.ZENTRA_INTEGRATION_TEST==='true';
const COMPANY='a7cb1858-1e5d-4a1d-a682-9d3f5d9cd3dd';
globalThis.fetch=async()=>{throw new Error('No external network in managed synthetic tests');};
type Remote={barcode:string;productMainId:string;contentId:number;title:string;description:string;images:unknown;quantity:number;salePrice:number;listPrice:number;archived:boolean};
class FakeProvider{
 brandId=5;
 products=new Map<string,Remote>();batches=new Map<string,Record<string,unknown>[]>();calls:Array<{method:string;barcodes:string[]}>=[];orderPages:Record<string,unknown>[][]=[];ambiguous=false;imageMode:'objects'|'strings'|'mismatch'='objects';batchMode:'success'|'partial'|'uncovered'='success';readFailures=0;counter=0;
 private record(method:string,items:Record<string,unknown>[]=[]){this.calls.push({method,barcodes:items.flatMap(item=>typeof item.barcode==='string'?[item.barcode]:[])});}
 private accepted(items:Record<string,unknown>[]){const id='synthetic-batch-'+(++this.counter);this.batches.set(id,items);return{batchRequestId:id};}
 page(query:ProductPageQuery={}){
  const matching=[...this.products.values()].filter(row=>(!query.productMainId||row.productMainId===query.productMainId)&&(!query.barcodes||query.barcodes.includes(row.barcode)));
  const models=[...new Set(matching.map(row=>row.productMainId))];
  const content=models.map(model=>{const rows=[...this.products.values()].filter(row=>row.productMainId===model),first=rows[0];return{contentId:first.contentId,productMainId:model,title:first.title,description:first.description,images:this.imageMode==='objects'?first.images:this.imageMode==='strings'?(first.images as {url:string}[]).map(v=>v.url):['https://images.example.com/wrong.jpg'],variants:rows.map(row=>({supplierId:123,barcode:row.barcode,archived:row.archived,stock:{quantity:row.quantity},price:{salePrice:row.salePrice,listPrice:row.listPrice}}))};});
  return{content,totalElements:content.length,totalPages:content.length?1:0,page:0};
 }
 client():TrendyolClient{return{
  getBrandByName:async(name:string)=>{assert.equal(name,'Synthetic');return{id:this.brandId,name};},
  getApprovedProducts:async(query:ProductPageQuery={})=>{this.record('approved');if(this.readFailures-->0)throw new TrendyolError('NETWORK_ERROR','Synthetic read interruption');return this.page(query);},
  getUnapprovedProducts:async()=>{this.record('unapproved');return{content:[],totalElements:0,totalPages:0};},
  getProduct:async(barcode:string)=>{this.record('product',[{barcode}]);const row=this.products.get(barcode);if(!row)throw new TrendyolError('NOT_FOUND','synthetic absent');return{barcode,approved:true,archived:row.archived,contentId:row.contentId,listingId:'synthetic-listing',state:'APPROVED'};},
  createProducts:async(items:Record<string,unknown>[])=>{this.record('create',items);const models=new Map<string,number>();for(const item of items){assert.equal(item.quantity,0);const barcode=String(item.barcode);assert.ok(!this.products.has(barcode),'create must not overwrite an old barcode');const model=String(item.productMainId),contentId=models.get(model)??(++this.counter+1000);models.set(model,contentId);this.products.set(barcode,{barcode,productMainId:model,contentId,title:String(item.title),description:String(item.description),images:item.images,quantity:0,salePrice:Number(item.salePrice),listPrice:Number(item.listPrice),archived:false});}if(this.ambiguous)throw new AmbiguousWriteError();return this.accepted(items);},
  getBatch:async(id:string,expected?:string[],expectedIds?:number[])=>{this.record('batch');const items=this.batches.get(id);assert.ok(items);return parseBatchResult({batchRequestId:id,status:'COMPLETED',itemCount:items.length,items:(this.batchMode==='uncovered'?items.slice(0,-1):items).map((item,index)=>({requestItem:item,status:this.batchMode==='partial'&&index===0?'FAILED':'SUCCESS'}))},expected,expectedIds);},
  getInventoryAndPrice:async(query:ProductPageQuery)=>{this.record('stock-read');return this.page(query);},
  updateInventory:async(items:Record<string,unknown>[])=>{this.record('stock',items);for(const item of items){const row=this.products.get(String(item.barcode));assert.ok(row);row.quantity=Number(item.quantity);}return this.accepted(items);},
  updatePrices:async(items:Record<string,unknown>[])=>{this.record('price',items);for(const item of items){const row=this.products.get(String(item.barcode));assert.ok(row);row.salePrice=Number(item.salePrice);row.listPrice=Number(item.listPrice);}return this.accepted(items);},
  updateApprovedContent:async(items:Record<string,unknown>[])=>{this.record('content',items);for(const item of items)for(const row of this.products.values())if(row.contentId===item.contentId){row.title=String(item.title);row.description=String(item.description);row.images=item.images;}return this.accepted(items);},
  archiveProducts:async(items:Record<string,unknown>[])=>{this.record('archive',items);for(const item of items){const row=this.products.get(String(item.barcode));assert.ok(row);row.archived=item.archived===true;}return this.accepted(items);},
  getOrdersStream:async()=>{this.record('orders');return{content:this.orderPages.shift()??[],hasMore:false,nextCursor:null,size:200};},destroy(){}
 } as unknown as TrendyolClient;}
}
async function isolated(run:(f:{db:Db;actor:Actor;catalog:CatalogService;provider:FakeProvider;runtime:ChannelRuntimePort;worker:ManagedChannelWorker;poller:OrderPoller;clock:{now:number};drain:()=>Promise<void>})=>Promise<void>){
 const url=new URL(settings.databaseUrl);assert.equal(url.hostname,'127.0.0.1');assert.equal(Number(url.port),testDatabasePort());assert.match(url.pathname,/^\/zentra_test_[0-9]+$/);assert.equal(process.env.INVENTORY_MANAGED_CHANNELS_MODE,'new-products');
 const owner=new pg.Pool({connectionString:url.href}),schema='zn_managed_'+randomUUID().replaceAll('-','');let db:Db|undefined,failed=false;
 try{
  await owner.query('CREATE SCHEMA '+schema);db=Object.create(Db.prototype) as Db;Object.defineProperty(db,'pool',{value:new pg.Pool({connectionString:url.href,max:10,options:'-c search_path='+schema})});
  const dir=new URL('../migrations/',import.meta.url);for(const name of (await readdir(dir)).filter(name=>name.endsWith('.sql')).sort())await db.query(await readFile(new URL(name,dir),'utf8'));
  await syntheticIntegration(db);await db.query("INSERT INTO inventory_integrations(provider,company_id,environment,seller_id) VALUES('trendyol',$1,'stage','123')",[COMPANY]);const actor:Actor={id:randomUUID(),email:randomUUID()+'@example.invalid',name:'Synthetic managed admin',role:'admin'};
  await db.query("INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,'not-a-login-hash','admin')",[actor.id,actor.email,actor.name]);
  const cache={categories:{categories:[{id:11,name:'Synthetic leaf',subCategories:[]}]},'brands:0':{brands:[{id:5,name:'Synthetic'}]},'attributes:11':{categoryAttributes:[{attribute:{id:293,name:'Size'},required:true,allowCustom:false,allowMultipleAttributeValues:false},{attribute:{id:47,name:'Color'},required:true,allowCustom:true,allowMultipleAttributeValues:false}]},'values:11:293:0':{content:[{attributeValueId:1},{attributeValueId:2}]}};
  for(const [key,payload]of Object.entries(cache))await db.query('INSERT INTO channel_taxonomy_cache(cache_key,payload) VALUES($1,$2)',['trendyol:stage:123:'+key,JSON.stringify(payload)]);
  const provider=new FakeProvider(),clock={now:Date.now()+20000},status=()=>({environment:'stage' as const,sellerId:'123',credentialsConfigured:true,authorized:true,readsEnabled:true,writesEnabled:false,ordersEnabled:false,managedWritesEnabled:true,managedOrdersEnabled:true,paused:false,productionConfirmed:false,version:2,reason:null});
  const runtime:ChannelRuntimePort={identity:{companyId:COMPANY,environment:'stage',sellerId:'123'},async status(){return status();},async withClient(_purpose,use){return use(provider.client(),status());},async withManagedClient(purpose,scope,use){const target=provider.client(),writes=new Set(['createProducts','updatePrices','updateInventory','updateApprovedContent','archiveProducts']);const scoped=new Proxy(target,{get(obj,key){const member=Reflect.get(obj,key);if(typeof member!=='function')return member;return async(...args:unknown[])=>{if(purpose==='write')await scope.beforeWrite?.();if(writes.has(String(key))){assert.equal(purpose,'write');assert.ok(scope.operations.includes(String(key)));for(const item of args[0] as Record<string,unknown>[]){if(key==='updateApprovedContent')assert.ok(scope.contentIds?.includes(Number(item.contentId)));else{assert.ok(scope.barcodes.includes(String(item.barcode)));if(key==='createProducts')assert.ok(scope.modelCodes?.includes(String(item.productMainId)));}}}return member.apply(obj,args);};}});return use(scoped,status());},async authorize(){throw new Error('No credential/permission setup in synthetic flow');},async pause(){throw new Error('No permission mutation');}};
  const catalog=new CatalogService(db),worker=new ManagedChannelWorker(db,runtime,undefined,()=>clock.now),poller=new OrderPoller(db,{runtime,managedOnly:true,orders:new ManagedOrderService(db),now:()=>clock.now});
  const drain=async()=>{let poll;for(let i=0;i<35;i++){clock.now+=6000;await db!.query("UPDATE managed_channel_jobs SET next_attempt_at=now() WHERE status IN ('pending','polling','verifying')");poll=await poller.tick();const result=await worker.tick();if(result.processed===0)return;}throw new Error('MANAGED_TEST_DRAIN_DID_NOT_SETTLE '+JSON.stringify({poll,jobs:(await db!.query('SELECT status,phase,last_error FROM managed_channel_jobs')).rows}));};
  await run({db,actor,catalog,provider,runtime,worker,poller,clock,drain});
 }catch(error){failed=true;throw error;}finally{await db?.onModuleDestroy();if(!failed){assert.match(schema,/^zn_managed_[a-f0-9]{32}$/);await owner.query('DROP SCHEMA '+schema+' CASCADE');}await owner.end();}
}
const input=(model=randomUUID(),colors=['Siyah'])=>({name:'Sentetik elbise',description:'Yalnız yerel sentetik test ürünü; canlı mağazaya gönderilmez.',brand:'Synthetic',category:'Synthetic leaf',modelCode:model,images:['https://images.example.com/synthetic.jpg'],publication:{website:true,trendyol:true},variants:colors.map((color,index)=>({options:{color,size:index?'L':'M'},priceCents:10000,listPriceCents:12000,initialStock:2,origin:'TR',vatRate:10,trendyolMapping:{categoryId:11,brandId:5,attributes:[{attributeId:293,attributeValueId:index?2:1},{attributeId:47,customAttributeValue:color}]}}))});
async function balance(db:Db,productId:string){return(await db.query('SELECT b.*,v.barcode FROM inventory_balances b JOIN variants v ON v.id=b.variant_id WHERE v.product_id=$1 ORDER BY v.id',[productId])).rows;}
const order=(barcode:string,time:number,status='Created',orderNumber='synthetic-order')=>({supplierId:123,orderNumber,shipmentPackageId:orderNumber+'-package',shipmentPackageStatus:status,lastModifiedDate:time,orderDate:time-1,createdBy:'order-creation',lines:[{lineId:orderNumber+'-line',barcode,quantity:1,orderLineItemStatusName:status,lineUnitPrice:100}]});

test('automatic barcode is unique per color-size and permanent across concurrent save replay and sync',{skip:!enabled},()=>isolated(async f=>{
 const raw=input(randomUUID(),['Siyah','Mavi']),key=randomUUID();const [a,b]=await Promise.all([f.catalog.create(raw,f.actor,key),f.catalog.create(raw,f.actor,key)]);assert.equal(a.id,b.id);
 const first=await balance(f.db,String(a.id));assert.equal(first.length,2);assert.equal(new Set(first.map(v=>v.barcode)).size,2);for(const row of first)assert.match(row.barcode,/^ZI-[A-F0-9]{32}$/);
 await f.drain();const replay=await f.catalog.create(raw,f.actor,key);assert.deepEqual((replay.variants as {barcode:string}[]).map(v=>v.barcode).sort(),first.map(v=>v.barcode).sort());
 assert.equal(f.provider.calls.filter(c=>c.method==='create').length,1);assert.ok((await balance(f.db,String(a.id))).every(row=>row.balance===2&&row.reserved===0&&row.allocated===0));
 assert.ok([...f.provider.products.values()].every(row=>row.quantity===2));
 await assert.rejects(f.db.query('UPDATE variants SET barcode=$2 WHERE product_id=$1',[a.id,'FORBIDDEN-RENUMBER']));
}));
test('new product shared availability 2 -> Trendyol order 1 -> Inventory, website and provider 1; duplicate does not debit twice',{skip:!enabled},()=>isolated(async f=>{
 const p=await f.catalog.create(input(),f.actor,randomUUID());await f.drain();const v=(await balance(f.db,String(p.id)))[0];assert.equal(f.provider.products.get(v.barcode)!.quantity,2);
 f.clock.now+=10000;const payload=order(v.barcode,f.clock.now-6000);f.provider.products.get(v.barcode)!.quantity=1;f.provider.orderPages.push([payload]);await f.drain();
 const after=(await balance(f.db,String(p.id)))[0];assert.equal(after.balance,2);assert.equal(after.reserved,1);assert.equal(after.allocated,0);
 const site=(await new PublicDiscoveryService(f.db).detail(String(p.id))).item;assert.equal(site.variants[0].available,1);assert.equal(f.provider.products.get(v.barcode)!.quantity,1);
 const duplicate=await new ManagedOrderService(f.db).ingestProvider(payload,'123');assert.equal(duplicate.duplicate,true);assert.equal((await balance(f.db,String(p.id)))[0].reserved,1);
 f.clock.now+=10000;await new ManagedOrderService(f.db).ingestProvider(order(v.barcode,f.clock.now-6000,'Shipped'),'123');await f.drain();const shipped=(await balance(f.db,String(p.id)))[0];assert.equal(shipped.balance,1);assert.equal(shipped.reserved,0);
}));
test('cancel releases a hold once; returns require inspection before stock is sellable again',{skip:!enabled},()=>isolated(async f=>{
 const p=await f.catalog.create(input(),f.actor,randomUUID());await f.drain();const v=(await balance(f.db,String(p.id)))[0],orders=new ManagedOrderService(f.db);
 let time=Date.now()+1000;await orders.ingestProvider(order(v.barcode,time),'123');await orders.ingestProvider(order(v.barcode,time+1,'Cancelled'),'123');await orders.ingestProvider(order(v.barcode,time+2,'Cancelled'),'123');assert.equal((await balance(f.db,String(p.id)))[0].reserved,0);assert.equal((await balance(f.db,String(p.id)))[0].balance,2);
 await orders.ingestProvider(order(v.barcode,time+3,'Created','second'),'123');await orders.ingestProvider(order(v.barcode,time+4,'Shipped','second'),'123');await orders.ingestProvider(order(v.barcode,time+5,'Returned','second'),'123');
 const returned=(await balance(f.db,String(p.id)))[0];assert.equal(returned.balance,1);assert.equal(returned.suspended,true);assert.equal((await new PublicDiscoveryService(f.db).detail(String(p.id))).item.variants[0].available,0);
 const line=(await f.db.query("SELECT * FROM managed_order_lines WHERE order_number='second'")).rows[0];await new InventoryOperationsService(f.db).inspectReturn({saleId:line.sale_id,variantId:line.variant_id,externalLineId:line.external_line_id,quantity:1,disposition:'restock',physicalReceived:true,inspected:true,reason:'Sentetik fiziksel iade kontrolü tamamlandı'},f.actor,randomUUID());
 const inspected=(await balance(f.db,String(p.id)))[0];assert.equal(inspected.balance,2);assert.equal(inspected.suspended,false);
 await orders.ingestProvider(order(v.barcode,time+6,'Returned','second'),'123');assert.equal((await balance(f.db,String(p.id)))[0].balance,2);assert.equal((await balance(f.db,String(p.id)))[0].suspended,false);
}));
test('new save cannot drain old pending jobs or change old external zero stock',{skip:!enabled},()=>isolated(async f=>{
 const oldId=randomUUID(),oldVariant=randomUUID();await f.db.query("INSERT INTO products(id,name,brand,category,model_code,website_published,trendyol_desired,status) VALUES($1,'Old synthetic fixture','Old','Old',$2,true,true,'active')",[oldId,'OLD-'+oldId]);await f.db.query("INSERT INTO variants(id,product_id,sku,barcode,price_cents,list_price_cents,vat_rate,origin,trendyol_price_cents,trendyol_list_price_cents) VALUES($1,$2,$3,$3,500,500,10,'TR',500,500)",[oldVariant,oldId,'OLD-'+oldId]);await f.db.query('INSERT INTO inventory_balances(variant_id,balance) VALUES($1,7)',[oldVariant]);await f.db.query('INSERT INTO channel_listings(variant_id) VALUES($1)',[oldVariant]);const oldJob=randomUUID();await f.db.query("INSERT INTO sync_jobs(id,kind,product_id,variant_id,target_version,payload) VALUES($1,'stock_reconcile',$2,$3,1,'{}')",[oldJob,oldId,oldVariant]);
 const before=(await f.db.query('SELECT row_to_json(j) AS value FROM sync_jobs j WHERE id=$1',[oldJob])).rows[0].value;
 f.provider.products.set('OLD-'+oldId,{barcode:'OLD-'+oldId,productMainId:'OLD-'+oldId,contentId:99,title:'Old',description:'Old',images:[],quantity:0,salePrice:5,listPrice:5,archived:false});
 const p=await f.catalog.create(input(),f.actor,randomUUID());await f.drain();assert.deepEqual((await f.db.query('SELECT row_to_json(j) AS value FROM sync_jobs j WHERE id=$1',[oldJob])).rows[0].value,before);
 assert.equal((await new SyncService(f.db,undefined,f.runtime).tick()).processed,0);assert.equal(f.provider.products.get('OLD-'+oldId)!.quantity,0);assert.equal((await balance(f.db,oldId))[0].balance,7);
 const catalog=await new PublicDiscoveryService(f.db).discover({});assert.deepEqual(catalog.items.map(v=>v.id),[p.id]);for(const call of f.provider.calls.filter(call=>['create','stock','price','content','archive'].includes(call.method)))assert.ok(!call.barcodes.includes('OLD-'+oldId));
 const ignored=await new ManagedOrderService(f.db).ingestProvider(order('OLD-'+oldId,Date.now()+1000),'123');assert.equal(ignored.status,'ignored');assert.equal((await balance(f.db,oldId))[0].balance,7);
}));
test('remote model/barcode collision and ambiguous create cannot overwrite or duplicate a product',{skip:!enabled},()=>isolated(async f=>{
 const raw=input('EXTERNAL-MODEL');f.provider.products.set('OLD',{barcode:'OLD',productMainId:'EXTERNAL-MODEL',contentId:99,title:'Old',description:'Old',images:[],quantity:0,salePrice:5,listPrice:5,archived:false});await f.catalog.create(raw,f.actor,randomUUID());await f.drain();assert.equal(f.provider.calls.filter(v=>v.method==='create').length,0);assert.equal(f.provider.products.get('OLD')!.quantity,0);
 const p=await f.catalog.create(input(),f.actor,randomUUID());f.provider.ambiguous=true;await f.drain();assert.equal((await f.db.query('SELECT status FROM managed_channel_jobs WHERE product_id=$1 ORDER BY revision DESC LIMIT 1',[p.id])).rows[0].status,'unknown');
 const count=f.provider.calls.filter(v=>v.method==='create').length;const v=(await balance(f.db,String(p.id)))[0];await new InventoryService(f.db).adjust(v.variant_id,{delta:1,reason:'Sentetik stok güncellemesi'},f.actor,randomUUID());await f.drain();assert.equal(f.provider.calls.filter(v=>v.method==='create').length,count);assert.equal((await new ManagedChannelsService(f.db,f.runtime).status()).items.find(row=>row.id===p.id)!.status,'unknown');
}));
test('subsequent price and manual WhatsApp sale update only the newly managed product automatically',{skip:!enabled},()=>isolated(async f=>{
 const p=await f.catalog.create(input(),f.actor,randomUUID());await f.drain();const v=(await balance(f.db,String(p.id)))[0];const current=(await f.catalog.get(String(p.id))).variants as Array<{id:string;version:number}>;
 await new PlatformPricesService(f.db).update(v.variant_id,{version:current[0].version,websitePriceCents:15000,websiteListPriceCents:16000,trendyolPriceCents:15000,trendyolListPriceCents:16000},f.actor,randomUUID());await f.drain();assert.equal(f.provider.products.get(v.barcode)!.salePrice,150);assert.equal((await new PublicDiscoveryService(f.db).detail(String(p.id))).item.variants[0].priceCents,15000);
 const operations=new InventoryOperationsService(f.db),before=(await operations.lookup({kind:'id',value:v.variant_id},f.actor)).item;const key=randomUUID();const body={source:'whatsapp',lines:[{variantId:v.variant_id,inventoryVersion:before.inventoryVersion,variantVersion:before.variantVersion,unitPriceCents:before.unitPriceCents,reviewToken:before.saleReviewToken,quantity:1}],reason:'Sentetik tamamlanmış WhatsApp satışı'};
 const a=await operations.manualSale(body,f.actor,key);const b=await operations.manualSale(body,f.actor,key);assert.deepEqual(a,b);await f.drain();assert.equal((await balance(f.db,String(p.id)))[0].balance,1);assert.equal(f.provider.products.get(v.barcode)!.quantity,1);
}));

test('appended variant is generated once, requires its dictionary mapping, and does not recreate existing variants',{skip:!enabled},()=>isolated(async f=>{
 const p=await f.catalog.create(input(),f.actor,randomUUID());await f.drain();const old=(await balance(f.db,String(p.id)))[0];
 const current=await f.catalog.get(String(p.id)),key=randomUUID(),body={version:current.version,options:{color:'Mavi',size:'L'},priceCents:10000,listPriceCents:12000,vatRate:10,origin:'TR'};
 const added=await f.catalog.addVariant(String(p.id),body,f.actor,key);assert.deepEqual(await f.catalog.addVariant(String(p.id),body,f.actor,key),added);assert.match(added.variant.barcode,/^ZI-[A-F0-9]{32}$/);await f.drain();assert.equal(f.provider.calls.filter(c=>c.method==='create').length,1);
 await f.db.query('UPDATE channel_listings SET mapping=$2 WHERE variant_id=$1',[added.variant.id,JSON.stringify({categoryId:11,brandId:5,attributes:[{attributeId:293,attributeValueId:2},{attributeId:47,customAttributeValue:'Mavi'}]})]);
 await f.drain();assert.equal(f.provider.calls.filter(c=>c.method==='create').length,2);assert.equal(f.provider.products.get(old.barcode)!.quantity,2);assert.equal(f.provider.products.get(added.variant.barcode)!.quantity,0);
}));

test('local archive keeps channel stock; explicit channel removal is separate and read back',{skip:!enabled},()=>isolated(async f=>{
 const p=await f.catalog.create(input(),f.actor,randomUUID());await f.drain();const v=(await balance(f.db,String(p.id)))[0];await f.catalog.archive(String(p.id),f.actor,randomUUID());await f.drain();assert.equal(f.provider.products.get(v.barcode)!.quantity,2);assert.equal(f.provider.products.get(v.barcode)!.archived,false);
 await f.catalog.publish(String(p.id),{channel:'trendyol',publish:false},f.actor,randomUUID());await f.drain();assert.equal(f.provider.products.get(v.barcode)!.archived,true);
}));

test('concurrent duplicate order and competing manual sale cannot oversell or reserve twice',{skip:!enabled},()=>isolated(async f=>{
 const p=await f.catalog.create(input(),f.actor,randomUUID());await f.drain();const v=(await balance(f.db,String(p.id)))[0],payload=order(v.barcode,f.clock.now,'Created');const service=new ManagedOrderService(f.db);const [a,b]=await Promise.all([service.ingestProvider(payload,'123'),service.ingestProvider(payload,'123')]);assert.ok(a.duplicate!==b.duplicate);assert.equal((await balance(f.db,String(p.id)))[0].reserved,1);
 const ops=new InventoryOperationsService(f.db),review=(await ops.lookup({kind:'id',value:v.variant_id},f.actor)).item;
 const body={source:'whatsapp',reason:'Sentetik rekabetli satış kontrolü',lines:[{variantId:v.variant_id,quantity:2,inventoryVersion:review.inventoryVersion,variantVersion:review.variantVersion,unitPriceCents:review.unitPriceCents,reviewToken:review.saleReviewToken}]};await assert.rejects(ops.manualSale(body,f.actor,randomUUID()));assert.equal((await balance(f.db,String(p.id)))[0].balance,2);
}));

test('recovery guard and expired dispatch lease never emit another create request',{skip:!enabled},()=>isolated(async f=>{
 const p=await f.catalog.create(input(),f.actor,randomUUID());await f.db.query("INSERT INTO system_state(key,value) VALUES('recovery_mode','true') ON CONFLICT(key) DO UPDATE SET value='true'");assert.equal((await f.worker.tick()).processed,0);assert.equal(f.provider.calls.length,0);
 await f.db.query("UPDATE system_state SET value='false' WHERE key='recovery_mode'");await f.db.query("UPDATE managed_channel_jobs SET status='dispatching',dispatch_token=$2,lease_token=$3,lease_until=now()-interval '1 minute' WHERE product_id=$1",[p.id,randomUUID(),randomUUID()]);await f.drain();assert.equal(f.provider.calls.filter(v=>v.method==='create').length,0);assert.equal((await f.db.query('SELECT status FROM managed_channel_jobs WHERE product_id=$1',[p.id])).rows[0].status,'unknown');
}));

test('an existing permanent barcode is rejected rather than silently changed; committed replay still wins',{skip:!enabled},()=>isolated(async f=>{
 const body=input(),key=randomUUID(),p=await f.catalog.create(body,f.actor,key),barcode=(await balance(f.db,String(p.id)))[0].barcode;
 const second=input();Object.assign(second.variants[0],{barcode});await assert.rejects(f.catalog.create(second,f.actor,randomUUID()),/kalıcı barkod/);assert.equal((await f.db.query('SELECT count(*)::int AS n FROM managed_products')).rows[0].n,1);assert.equal((await f.catalog.create(body,f.actor,key)).id,p.id);
}));

test('a read interruption before dispatch retries safely; rejected or uncovered batches never open stock',{skip:!enabled},()=>isolated(async f=>{
 const p=await f.catalog.create(input(),f.actor,randomUUID());f.provider.readFailures=1;await f.worker.tick();assert.equal(f.provider.calls.filter(v=>v.method==='create').length,0);await f.drain();assert.equal(f.provider.calls.filter(v=>v.method==='create').length,1);
 const rejected=await f.catalog.create(input(randomUUID(),['Ekru','Yeşil']),f.actor,randomUUID());f.provider.batchMode='partial';await f.drain();assert.equal((await f.db.query('SELECT status FROM managed_channel_jobs WHERE product_id=$1 ORDER BY revision DESC LIMIT 1',[rejected.id])).rows[0].status,'failed');for(const v of await balance(f.db,String(rejected.id)))assert.equal(f.provider.products.get(v.barcode)!.quantity,0);
 const uncovered=await f.catalog.create(input(),f.actor,randomUUID());f.provider.batchMode='uncovered';await f.drain();assert.equal((await f.db.query('SELECT status FROM managed_channel_jobs WHERE product_id=$1 ORDER BY revision DESC LIMIT 1',[uncovered.id])).rows[0].status,'manual_review');
}));

test('channel removal and re-enable never target an uncreated variant with a remote barcode collision',{skip:!enabled},()=>isolated(async f=>{
 const p=await f.catalog.create(input(),f.actor,randomUUID());await f.drain();const old=(await balance(f.db,String(p.id)))[0],current=await f.catalog.get(String(p.id));const added=await f.catalog.addVariant(String(p.id),{version:current.version,options:{color:'Mavi',size:'L'},priceCents:10000,listPriceCents:12000,vatRate:10,origin:'TR'},f.actor,randomUUID());
 f.provider.products.set(added.variant.barcode,{barcode:added.variant.barcode,productMainId:'UNRELATED-REMOTE-MODEL',contentId:999,title:'Old external fixture',description:'Do not touch',images:[],quantity:7,salePrice:10,listPrice:12,archived:false});
 await f.catalog.publish(String(p.id),{channel:'trendyol',publish:false},f.actor,randomUUID());await f.drain();assert.equal(f.provider.products.get(old.barcode)!.archived,true);assert.equal(f.provider.products.get(added.variant.barcode)!.archived,false);
 await f.catalog.publish(String(p.id),{channel:'trendyol',publish:true},f.actor,randomUUID());await f.drain();assert.equal(f.provider.products.get(old.barcode)!.archived,false);assert.equal(f.provider.products.get(added.variant.barcode)!.quantity,7);assert.ok(f.provider.calls.filter(call=>call.method==='archive').every(call=>call.barcodes.length===1&&call.barcodes[0]===old.barcode));
}));

test('central content edit accepts equivalent provider string images and fences genuinely different images',{skip:!enabled},()=>isolated(async f=>{
 const raw=input(),p=await f.catalog.create(raw,f.actor,randomUUID());await f.drain();const edit=new ProductEditsService(f.db),current=await f.catalog.get(String(p.id));f.provider.imageMode='strings';
 await edit.update(p.id,{version:current.version,name:'Sentetik güncel elbise',brand:raw.brand,category:raw.category,description:raw.description,images:raw.images},f.actor,randomUUID());await f.drain();assert.equal((await f.db.query('SELECT status FROM managed_channel_jobs WHERE product_id=$1 ORDER BY revision DESC LIMIT 1',[p.id])).rows[0].status,'succeeded');
 const next=await f.catalog.get(String(p.id));f.provider.imageMode='mismatch';await edit.update(p.id,{version:next.version,name:'Sentetik ikinci değişiklik',brand:raw.brand,category:raw.category,description:raw.description,images:raw.images},f.actor,randomUUID());await f.drain();assert.equal((await f.db.query('SELECT status FROM managed_channel_jobs WHERE product_id=$1 ORDER BY revision DESC LIMIT 1',[p.id])).rows[0].status,'manual_review');
}));


test('immutable brand/category edits cannot be acknowledged as a successful content-only update',{skip:!enabled},()=>isolated(async f=>{const p=await f.catalog.create(input(),f.actor,randomUUID());await f.drain();const current=await f.catalog.get(String(p.id)),writes=f.provider.calls.filter(call=>['create','content','price','stock'].includes(call.method)).length;await new ProductEditsService(f.db).update(p.id,{version:current.version,brand:'Another synthetic brand'},f.actor,randomUUID());await f.drain();assert.equal((await f.db.query('SELECT status FROM managed_channel_jobs WHERE product_id=$1 ORDER BY revision DESC LIMIT 1',[p.id])).rows[0].status,'blocked');assert.equal(f.provider.calls.filter(call=>['create','content','price','stock'].includes(call.method)).length,writes);}));

test('stale poll zeroes only the reduced variant, including an intervening remote sale, and reopens only after a newly completed scan',{skip:!enabled},()=>isolated(async f=>{
 const p=await f.catalog.create(input(randomUUID(),['Siyah','Mavi']),f.actor,randomUUID());await f.drain();
 const [a,b]=await balance(f.db,String(p.id)),api=new InventoryService(f.db),remoteA=f.provider.products.get(a.barcode)!,remoteB=f.provider.products.get(b.barcode)!;
 assert.equal(remoteA.quantity,2);assert.equal(remoteB.quantity,2);
 await api.adjust(a.variant_id,{delta:-1,reason:'Synthetic shared inventory reduction'},f.actor,randomUUID());
 f.clock.now+=120000;const start=f.provider.calls.length;let intervened=false;
 const getClient=f.provider.client.bind(f.provider);f.provider.client=()=>{const c=getClient(),orig=c.updateInventory.bind(c);c.updateInventory=async items=>{if(!intervened){intervened=true;remoteA.quantity=0;}return orig(items);};return c;};
 const tick=async()=>{await f.db.query("UPDATE managed_channel_jobs SET next_attempt_at=now() WHERE status IN ('pending','polling','verifying')");await f.worker.tick();};
 await tick();assert.equal(intervened,true);assert.equal(remoteA.quantity,0);assert.equal(remoteB.quantity,2);
 await tick();await tick();assert.equal(remoteA.quantity,0);
 assert.deepEqual(f.provider.calls.slice(start).filter(c=>c.method==='stock').map(c=>c.barcodes),[[a.barcode]]);
 const progress=await f.poller.tick();assert.equal(progress.status,'window_completed');
 await tick();assert.equal(remoteA.quantity,1);assert.equal(remoteB.quantity,2);
 await tick();await tick();const state=(await f.db.query('SELECT revision,last_synced_revision FROM managed_products WHERE product_id=$1',[p.id])).rows[0];assert.equal(state.revision,state.last_synced_revision);
}));
test('cancelled row stays terminal across two quarantined order events in PostgreSQL',{skip:!enabled},()=>isolated(async f=>{
 const p=await f.catalog.create(input(),f.actor,randomUUID());await f.drain();const [v]=await balance(f.db,String(p.id)),svc=new ManagedOrderService(f.db),t=f.clock.now+1000;
 await svc.ingestProvider(order(v.barcode,t,'Created'),'123');await svc.ingestProvider(order(v.barcode,t+1,'Cancelled'),'123');
 for(const [i,state] of ['Created','Shipped'].entries())assert.equal((await svc.ingestProvider(order(v.barcode,t+2+i,state),'123')).status,'quarantined');
 const [after]=await balance(f.db,String(p.id));assert.equal(after.balance,2);assert.equal(after.reserved,0);assert.equal(after.suspended,true);
 const saved=(await f.db.query('SELECT status,needs_review FROM managed_order_lines WHERE variant_id=$1',[v.variant_id])).rows[0];assert.equal(saved.status,'Cancelled');assert.equal(saved.needs_review,true);
 assert.equal((await f.db.query("SELECT count(*)::int AS n FROM inventory_movements WHERE variant_id=$1 AND kind='trendyol_sale'",[v.variant_id])).rows[0].n,0);
}));

test('scan aging after stock prepare but before transport never sends the positive value, accounts for later order and preserves audit',{skip:!enabled},()=>isolated(async f=>{
 const p=await f.catalog.create(input(),f.actor,randomUUID());await f.drain();const [v]=await balance(f.db,String(p.id)),remote=f.provider.products.get(v.barcode)!;assert.equal(remote.quantity,2);
 await new InventoryService(f.db).adjust(v.variant_id,{delta:1,reason:'Synthetic positive balance correction'},f.actor,randomUUID());
 const original=f.runtime.withManagedClient!.bind(f.runtime);let elapsed=false;
 f.runtime.withManagedClient=async(purpose,scope,use)=>{
  const previous=scope.beforeWrite;
  if(purpose==='write')scope.beforeWrite=async()=>{
   if(!elapsed&&(await f.db.query("SELECT 1 FROM managed_channel_jobs WHERE product_id=$1 AND status='dispatching' AND dispatch_kind='stock'",[p.id])).rowCount){
    // The provider sold one item while the absolute positive write was waiting for the quota.
    remote.quantity=1;f.clock.now+=75000;f.provider.orderPages.push([order(v.barcode,f.clock.now-6000)]);elapsed=true;
   }
   await previous?.();
  };return original(purpose,scope,use);
 };
 const cursor=f.provider.calls.length;await f.worker.tick();
 assert.equal(elapsed,true);assert.equal(remote.quantity,1);assert.equal(f.provider.calls.slice(cursor).filter(c=>c.method==='stock').length,0);
 const job=(await f.db.query('SELECT id,status,dispatch_kind,dispatch_token FROM managed_channel_jobs WHERE product_id=$1 ORDER BY revision DESC LIMIT 1',[p.id])).rows[0];assert.equal(job.status,'pending');assert.equal(job.dispatch_token,null);assert.equal(job.dispatch_kind,null);
 const attempts=(await f.db.query('SELECT status,batch_id FROM managed_channel_dispatches WHERE job_id=$1',[job.id])).rows;assert.deepEqual(attempts,[{status:'not_sent_order_fence',batch_id:null}]);
 // No fresh order scan, no blind write from 1 back to 3.
 await f.db.query('UPDATE managed_channel_jobs SET next_attempt_at=now() WHERE id=$1',[job.id]);await f.worker.tick();assert.equal(remote.quantity,1);
 await f.drain();const [after]=await balance(f.db,String(p.id));assert.equal(after.balance,3);assert.equal(after.reserved,1);assert.equal(remote.quantity,2);assert.equal(f.provider.calls.slice(cursor).filter(c=>c.method==='create').length,0);
}));


test('changed provider brand ID blocks before creating a durable dispatch or calling POST',{skip:!enabled},()=>isolated(async f=>{const p=await f.catalog.create(input(),f.actor,randomUUID());f.provider.brandId=999;await f.worker.tick();const r=(await f.db.query('SELECT status,last_error,dispatch_token FROM managed_channel_jobs WHERE product_id=$1',[p.id])).rows[0];assert.equal(r.status,'blocked');assert.match(r.last_error,/marka/i);assert.equal(r.dispatch_token,null);assert.equal((await f.db.query('SELECT count(*)::int AS n FROM managed_channel_dispatches')).rows[0].n,0);assert.equal(f.provider.calls.some(c=>c.method==='create'),false);}));
