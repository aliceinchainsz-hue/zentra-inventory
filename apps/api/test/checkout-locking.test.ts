import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Db} from '../src/db.js';
import {settings} from '../src/config.js';
import {CatalogService} from '../src/catalog.js';
import {CheckoutService} from '../src/checkout.js';
import {WEBSITE_PUBLICATION_REVISION_KEY} from '../src/website-publication.js';
import type {Actor} from '../src/auth.js';

const enabled=process.env.ZENTRA_INTEGRATION_TEST==='true',db=new Db(),catalog=new CatalogService(db),checkout=new CheckoutService(db);
const actor:Actor={id:randomUUID(),email:randomUUID()+'@example.invalid',name:'Synthetic checkout locking',role:'admin'};
before(async()=>{if(!enabled)return;const url=new URL(settings.databaseUrl);assert.match(url.pathname,/^\/zentra_test_[0-9]+$/);assert.equal(url.hostname,'127.0.0.1');assert.ok([54332,54339].includes(Number(url.port)));await db.query("INSERT INTO users(id,email,name,password_hash,role)VALUES($1,$2,$3,'synthetic-no-login','admin')",[actor.id,actor.email,actor.name]);});
after(async()=>db.onModuleDestroy());
async function fixture(){const id=randomUUID(),product=await catalog.create({name:'Synthetic cohort '+id,description:'Synthetic only',brand:'Synthetic',category:'Synthetic',modelCode:id,images:['/images/synthetic-checkout-lock.jpg'],publication:{website:true,trendyol:false},variants:[0,1].map(n=>({sku:id+'-'+n,barcode:id+'-'+n,options:{size:String(36+n*2)},priceCents:1000,initialStock:5}))},actor,randomUUID());return (product.variants as Array<{id:string}>).map(v=>v.id).sort();}
const balances=async(ids:string[])=>(await db.query('SELECT variant_id,balance,reserved FROM inventory_balances WHERE variant_id=ANY($1::uuid[]) ORDER BY variant_id',[ids])).rows;
const websiteCount=async()=>(await db.query("SELECT count(*)::int AS n FROM sync_jobs WHERE channel='website'")).rows[0].n;

/** Hold the real shared outbox revision row, then observe the blocked writer in
 * PostgreSQL. A later balance must already be held, before any rival can create
 * the balance -> revision / revision -> balance lock cycle. No test SQL changes
 * the implementation's lock acquisition or calls a payment/provider service. */
async function whileRevisionHeld<T>(laterVariant:string,start:()=>Promise<T>):Promise<T>{
 const gate=await db.pool.connect(),probe=await db.pool.connect();let outcome:Promise<{value:T}|{error:unknown}>|undefined;
 try{
  await gate.query('BEGIN');const gatePid=(await gate.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  await gate.query('SELECT value FROM system_state WHERE key=$1 FOR UPDATE',[WEBSITE_PUBLICATION_REVISION_KEY]);
  outcome=start().then(value=>({value}),error=>({error}));let blocked=false;
  for(let i=0;i<200;i++){if((await probe.query('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND $1::int=ANY(pg_blocking_pids(pid))) AS blocked',[gatePid])).rows[0].blocked){blocked=true;break;}await new Promise(resolve=>setTimeout(resolve,10));}
  assert.equal(blocked,true,'writer must reach the retained website revision lock');
  await probe.query('BEGIN');await assert.rejects(()=>probe.query('SELECT variant_id FROM inventory_balances WHERE variant_id=$1 FOR UPDATE NOWAIT',[laterVariant]),error=>(error as {code?:string}).code==='55P03');await probe.query('ROLLBACK');
  await gate.query('COMMIT');const result=await outcome;if('error' in result)throw result.error;return result.value;
 }finally{await probe.query('ROLLBACK');probe.release();await gate.query('ROLLBACK');gate.release();await outcome;}
}

for(const paymentOutcome of ['success','failure'] as const)test('retained test checkout '+paymentOutcome+' prelocks every balance before website outbox; repeat preserves one outcome',{skip:!enabled},async()=>{
 const ids=await fixture(),sale=await checkout.create({items:ids.map(variantId=>({variantId,quantity:1}))},randomUUID()),key=randomUUID(),body={token:sale.token,outcome:paymentOutcome};
 const result=await whileRevisionHeld(ids[1]!,()=>checkout.complete(sale.id,body,key));assert.equal(result.status,paymentOutcome==='success'?'paid':'failed');
 assert.deepEqual(await balances(ids),ids.map(variant_id=>({variant_id,balance:paymentOutcome==='success'?4:5,reserved:0})));
 const published=await websiteCount();await checkout.complete(sale.id,body,key);assert.equal(await websiteCount(),published);
 assert.equal((await db.query("SELECT count(*)::int AS n FROM inventory_movements WHERE reference=$1 AND kind=$2",[sale.id,paymentOutcome==='success'?'website_sale':'web_release'])).rows[0].n,2);
});

test('reservation expiry prelocks the whole selected sale batch before website outbox, releases once and retains balances',{skip:!enabled},async()=>{
 const ids=await fixture(),sales=[];for(const variantId of ids){const sale=await checkout.create({items:[{variantId,quantity:1}]},randomUUID());sales.push({id:sale.id,variantId});}
 sales.sort((a,b)=>a.id.localeCompare(b.id));await db.query("UPDATE sales SET expires_at=now()-interval '1 minute' WHERE id=ANY($1::uuid[])",[sales.map(sale=>sale.id)]);
 const result=await whileRevisionHeld(sales[1]!.variantId,()=>checkout.expireTestReservations());assert.equal(result,2);
 assert.deepEqual(await balances(ids),ids.map(variant_id=>({variant_id,balance:5,reserved:0})));const published=await websiteCount();assert.equal(await checkout.expireTestReservations(),0);assert.equal(await websiteCount(),published);
 assert.equal((await db.query("SELECT count(*)::int AS n FROM inventory_movements WHERE reference=ANY($1::text[]) AND kind='web_expire'",[sales.map(sale=>sale.id)])).rows[0].n,2);assert.equal((await db.query("SELECT count(*)::int AS n FROM sales WHERE id=ANY($1::uuid[]) AND status='expired'",[sales.map(sale=>sale.id)])).rows[0].n,2);
});
