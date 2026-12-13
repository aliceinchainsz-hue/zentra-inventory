import 'reflect-metadata';
import test, {before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Db,enqueue} from '../src/db.js';
import {CatalogService} from '../src/catalog.js';
import {InventoryService} from '../src/inventory.js';
import {OrderService} from '../src/orders.js';
import {SyncService} from '../src/sync.js';
import {AmbiguousWriteError,type TrendyolClient,type BatchResult} from '../src/channels/index.js';
import type {Actor} from '../src/auth.js';
import type {ChannelRuntimePort,ChannelRuntimeState} from '../src/channel-runtime-port.js';
import {ZENTRA_COMPANY_ID} from '../src/company-boundary.js';
import {syntheticIntegration} from './fixtures/integration-binding.js';
const enabled=process.env.ZENTRA_INTEGRATION_TEST==='true',db=new Db(),cutoff=Date.now()-3600000;
const actor:Actor={id:randomUUID(),email:'safe-zero@example.invalid',name:'Synthetic safe zero',role:'admin'};
const state:ChannelRuntimeState={environment:'stage',sellerId:'123',credentialsConfigured:true,authorized:true,readsEnabled:true,writesEnabled:true,ordersEnabled:true,paused:false,productionConfirmed:false,version:1,reason:null};
let barcode='',quantity=2,batch=0,interleave=false,ambiguous=false;const writes:number[]=[];
const client={
 async getProduct(value:string){return{barcode:value,approved:true,archived:false,contentId:1,listingId:'synthetic',state:'ON_SALE'};},
 async getInventoryAndPrice(){return{content:[{variants:[{barcode,quantity}]}]};},
 async updateInventory(items:{barcode:string;quantity:number}[]){const next=items[0]!.quantity;writes.push(next);if(interleave&&next>0){interleave=false;await new OrderService(db).ingest({sellerId:'123',orderNumber:'SYNTHETIC-RACE-'+barcode,packageId:'SYNTHETIC-PACKAGE-'+barcode,status:'Created',lastModifiedAt:Date.now(),orderDate:Date.now(),createdBy:'order-creation',originPackageIds:[],lines:[{lineId:'line-'+barcode,barcode,quantity:1,status:'Created',unitPriceCents:1000}]});}quantity=next;if(ambiguous)throw new AmbiguousWriteError();return{batchRequestId:'synthetic-stock-'+(++batch)};},
 async getBatch(id:string){return{batchRequestId:id,state:'SUCCEEDED',terminal:true,status:'COMPLETED',items:[{barcode,state:'SUCCESS',failureReasons:[]}],failedItemCount:0,itemCount:1}as BatchResult;},
}as unknown as TrendyolClient;
const runtime:ChannelRuntimePort={identity:{companyId:ZENTRA_COMPANY_ID,environment:'stage',sellerId:'123'},status:async()=>({...state}),withClient:async(_purpose,use)=>use(client,{...state}),authorize:async()=>{throw new Error('not-used');},pause:async()=>{throw new Error('not-used');}};
before(async()=>{if(!enabled)return;await syntheticIntegration(db);await db.query("INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,'synthetic-no-login','admin')",[actor.id,actor.email,actor.name]);await db.query('INSERT INTO system_state(key,value) VALUES($1,$2)', ['trendyol_order_cutover:123',JSON.stringify(cutoff)]);});
after(async()=>{await db.onModuleDestroy();});
async function fresh(){await db.query('INSERT INTO system_state(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value',['trendyol_order_poll:stage:123',JSON.stringify({version:1,baselineAt:cutoff,completedThrough:Date.now(),window:null,failures:0,lastError:null})]);}
async function due(id:string){await db.query('UPDATE sync_jobs SET next_attempt_at=now() WHERE id=$1',[id]);}
async function job(id:string){return(await db.query('SELECT * FROM sync_jobs WHERE id=$1',[id])).rows[0];}
async function fixture(){barcode='ZERO-'+randomUUID().slice(0,12);quantity=2;interleave=false;ambiguous=false;state.ordersEnabled=true;writes.length=0;
 const product=await new CatalogService(db).create({name:'Synthetic safety dress',description:'Synthetic only',brand:'ZN',category:'Elbise',modelCode:barcode,images:['https://images.example.com/synthetic.jpg'],variants:[{sku:barcode,barcode,priceCents:1000,initialStock:20}]},actor,randomUUID());
 const variantId=String((product.variants as{id:string}[])[0]!.id),productId=String(product.id);await db.query("UPDATE products SET status='active',trendyol_desired=true WHERE id=$1",[productId]);
 await new InventoryService(db).allocate(variantId,{quantity:2,reason:'Synthetic previously held capacity'},actor,randomUUID());await db.query("UPDATE sync_jobs SET status='succeeded',finished_at=now() WHERE variant_id=$1",[variantId]);await db.query("UPDATE channel_listings SET observed_quantity=2,observed_state='on_sale',verified_at=now() WHERE variant_id=$1",[variantId]);return{variantId,productId};}
test('order during an absolute stock write triggers one distinct verified zero stop and never releases the physical hold',{skip:!enabled},async()=>{
 const f=await fixture(),sync=new SyncService(db,undefined,runtime);await fresh();await new InventoryService(db).allocate(f.variantId,{quantity:5,reason:'Synthetic replenish race'},actor,randomUUID());
 const id=String((await db.query("SELECT id FROM sync_jobs WHERE variant_id=$1 AND status='pending'",[f.variantId])).rows[0].id);interleave=true;
 await sync.tick();assert.deepEqual(writes,[5]);await due(id);await sync.tick();await fresh();await due(id);await sync.tick();
 assert.equal((await job(id)).status,'pending');assert.equal((await job(id)).payload.safetyStop,true);
 await due(id);await sync.tick();assert.deepEqual(writes,[5,0]);await due(id);await sync.tick();await due(id);await sync.tick();
 assert.equal((await job(id)).status,'safety_stopped');assert.equal(quantity,0);
 assert.deepEqual((await db.query('SELECT balance,allocated,suspended FROM inventory_balances WHERE variant_id=$1',[f.variantId])).rows[0],{balance:19,allocated:4,suspended:true});
 assert.equal((await db.query('SELECT count(*)::int AS n FROM sync_dispatches WHERE job_id=$1',[id])).rows[0].n,2);assert.equal((await db.query("SELECT count(*)::int AS n FROM inventory_movements WHERE variant_id=$1 AND kind='trendyol_sale'",[f.variantId])).rows[0].n,1);
 const issueId=String((await db.query("SELECT id FROM stock_issues WHERE variant_id=$1 AND kind='channel_stock_conflict' AND resolved_at IS NULL",[f.variantId])).rows[0].id),inventory=new InventoryService(db);
 const verifiedAt=(await db.query('SELECT verified_at FROM channel_listings WHERE variant_id=$1',[f.variantId])).rows[0].verified_at;
 await db.query('UPDATE system_state SET value=$2 WHERE key=$1',['trendyol_order_poll:stage:123',JSON.stringify({version:1,baselineAt:cutoff,completedThrough:new Date(verifiedAt).getTime()-1,window:null,failures:0,lastError:null})]);
 await assert.rejects(inventory.resolveIssue(issueId,{reason:'Synthetic inspection before post-zero catchup'},actor));
 await fresh();const unknown=await db.tx(c=>enqueue(c,'stock_reconcile',f.productId,f.variantId,1,{syntheticNoUpstreamRequest:true}));await db.query("UPDATE sync_jobs SET status='unknown' WHERE id=$1",[unknown]);
 await assert.rejects(inventory.resolveIssue(issueId,{reason:'Synthetic inspection while unknown request remains'},actor));await db.query("UPDATE sync_jobs SET status='superseded' WHERE id=$1",[unknown]);
 const otherIssue=randomUUID();await db.query("INSERT INTO stock_issues(id,variant_id,reference,kind,detail) VALUES($1,$2,$3,'count_shortfall','Synthetic independent review')",[otherIssue,f.variantId,otherIssue]);
 const before=(await db.query('SELECT balance,allocated,version FROM inventory_balances WHERE variant_id=$1',[f.variantId])).rows[0],ledgerBefore=(await db.query('SELECT count(*)::int AS n FROM inventory_movements WHERE variant_id=$1',[f.variantId])).rows[0].n;
 await fresh();await inventory.resolveIssue(issueId,{reason:'Synthetic human inspection after verified zero and complete order catchup'},actor);
 assert.deepEqual((await db.query('SELECT balance,allocated,version,suspended FROM inventory_balances WHERE variant_id=$1',[f.variantId])).rows[0],{...before,version:before.version+1,suspended:true});
 await inventory.resolveIssue(otherIssue,{reason:'Synthetic remaining count review completed'},actor);
 assert.deepEqual((await db.query('SELECT balance,allocated,version,suspended FROM inventory_balances WHERE variant_id=$1',[f.variantId])).rows[0],{...before,version:before.version+2,suspended:false});
 assert.equal((await db.query('SELECT count(*)::int AS n FROM inventory_movements WHERE variant_id=$1',[f.variantId])).rows[0].n,ledgerBefore);
 await inventory.resolveIssue(issueId,{reason:'Synthetic duplicate resolution keeps exact state'},actor);assert.equal((await db.query('SELECT version FROM inventory_balances WHERE variant_id=$1',[f.variantId])).rows[0].version,before.version+2);
 const resumed=String((await db.query("SELECT id FROM sync_jobs WHERE variant_id=$1 AND kind='stock_reconcile' AND payload->>'source'='stock_issue_resolution'",[f.variantId])).rows[0].id);await fresh();await sync.tick();assert.deepEqual(writes,[5,0,4]);await due(resumed);await sync.tick();await fresh();await due(resumed);await sync.tick();assert.equal((await job(resumed)).status,'succeeded');assert.deepEqual((await db.query('SELECT balance,allocated,suspended FROM inventory_balances WHERE variant_id=$1',[f.variantId])).rows[0],{balance:19,allocated:4,suspended:false});await sync.tick();assert.deepEqual(writes,[5,0,4]);
});
test('suspended physical shortage can send only zero even when order ingestion is disabled, with no allocation release',{skip:!enabled},async()=>{
 const f=await fixture(),sync=new SyncService(db,undefined,runtime),key=randomUUID(),inventory=new InventoryService(db),beforeVersion=(await db.query('SELECT version FROM inventory_balances WHERE variant_id=$1',[f.variantId])).rows[0].version;assert.equal((await db.query("SELECT count(*)::int AS n FROM sync_jobs WHERE variant_id=$1 AND status='pending'",[f.variantId])).rows[0].n,0);await inventory.adjust(f.variantId,{delta:-19,reason:'Synthetic physical count shortage'},actor,key);await inventory.adjust(f.variantId,{delta:-19,reason:'Synthetic physical count shortage'},actor,key);assert.equal((await db.query('SELECT version FROM inventory_balances WHERE variant_id=$1',[f.variantId])).rows[0].version,beforeVersion+2);state.ordersEnabled=false;
 const pending=(await db.query("SELECT id,payload FROM sync_jobs WHERE variant_id=$1 AND status='pending'",[f.variantId])).rows;assert.equal(pending.length,1);assert.equal(pending[0].payload.safetyStop,true);const id=String(pending[0].id);await sync.tick();assert.deepEqual(writes,[0]);await due(id);await sync.tick();await due(id);await sync.tick();
 assert.equal((await job(id)).status,'safety_stopped');assert.deepEqual((await db.query('SELECT balance,allocated,suspended FROM inventory_balances WHERE variant_id=$1',[f.variantId])).rows[0],{balance:1,allocated:2,suspended:true});
});
test('unknown stock writes remain fenced and never become a blind zero retry',{skip:!enabled},async()=>{
 const f=await fixture(),sync=new SyncService(db,undefined,runtime);await fresh();await new InventoryService(db).allocate(f.variantId,{quantity:5,reason:'Synthetic ambiguous transport'},actor,randomUUID());const id=String((await db.query("SELECT id FROM sync_jobs WHERE variant_id=$1 AND status='pending'",[f.variantId])).rows[0].id);ambiguous=true;
 await sync.tick();assert.equal((await job(id)).status,'unknown');await new InventoryService(db).adjust(f.variantId,{delta:-19,reason:'Synthetic count after unknown external write'},actor,randomUUID());const zero=(await db.query("SELECT id FROM sync_jobs WHERE variant_id=$1 AND payload->>'safetyStop'='true' AND status='pending'",[f.variantId])).rows;assert.equal(zero.length,1);assert.deepEqual(await sync.tick(),{processed:0});assert.deepEqual(writes,[5]);assert.equal((await db.query('SELECT allocated FROM inventory_balances WHERE variant_id=$1',[f.variantId])).rows[0].allocated,5);ambiguous=false;
});
