import 'reflect-metadata';
import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import type {INestApplication} from '@nestjs/common';
import {Db,hash} from '../src/db.js';
import {ExternalProductsService} from '../src/external-products.js';
import {ExternalReadService} from '../src/external-read-service.js';
import {ApprovedV2Adapter} from '../src/external-v2-adapter.js';
import {ZENTRA_COMPANY_ID} from '../src/company-boundary.js';
import {IntegrationOwnershipError} from '../src/company-integration.js';
import type {Actor} from '../src/auth.js';
import {syntheticIntegration} from './fixtures/integration-binding.js';
import {approvedPage,categoryRules} from './fixtures/approved-page.js';

const enabled=process.env.ZENTRA_INTEGRATION_TEST==='true',db=new Db(),drafts=new ExternalProductsService(db);
const identity={companyId:ZENTRA_COMPANY_ID,sellerId:'123',environment:'stage' as const};
const actor:Actor={id:randomUUID(),email:'v2-manager@example.invalid',name:'Synthetic V2 manager',role:'admin'};
let fixtureNumber=1000,app:INestApplication|undefined;
function page(label:string,two=false) {
  const result=approvedPage(),item=result.content[0]!;item.contentId=++fixtureNumber;item.productMainId='MODEL-'+label;
  for(const [i,v]of item.variants.entries()){v.variantId=fixtureNumber*10+i;v.barcode='BC-'+label+'-'+i;v.stockCode='SKU-'+label+'-'+i;}
  if(!two)item.variants.splice(1);return result;
}
function fake(raw:unknown,onCall?:(url:URL,init:RequestInit)=>void) {
  return (async(input:string|URL|Request,init?:RequestInit)=>{
    const url=new URL(String(input));assert.equal(url.origin,'https://stageapigw.trendyol.com');assert.equal(url.pathname,'/integration/product/sellers/123/products/approved');
    assert.equal(init?.method,'GET');assert.equal(init?.redirect,'error');assert.equal(new Headers(init?.headers).has('Authorization'),false);
    onCall?.(url,init!);return Response.json(raw);
  }) as typeof fetch;
}
function reader(raw:unknown,rules=categoryRules,onCall?:(url:URL,init:RequestInit)=>void) {
  return new ExternalReadService(db,drafts,new ApprovedV2Adapter(identity,rules,fake(raw,onCall)));
}
function deferredPort() {
  let release!:(raw:unknown)=>void,reached!:()=>void;
  const waiting=new Promise<unknown>(r=>release=r),entered=new Promise<void>(r=>reached=r);
  const transport=(async()=>{reached();return Response.json(await waiting);}) as typeof fetch;
  return {port:new ApprovedV2Adapter(identity,categoryRules,transport),release,entered};
}
async function stock() {
  const result:Record<string,unknown>={};
  for(const table of ['products','variants','inventory_balances','inventory_movements','sync_jobs'])
    result[table]=(await db.query('SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text) AS data FROM '+table+' t')).rows[0].data;
  return result;
}
async function ready(id:string) {
  const draft=await drafts.detail(id);
  return drafts.complete(id,{version:draft.version,wholesalePriceCents:18000,costCents:12000,catalogue:{color:draft.catalogue.color??'Beyaz',size:draft.catalogue.size??'M'}},actor,randomUUID());
}
function acceptance(draft:Pick<Awaited<ReturnType<typeof drafts.detail>>,'version'|'reviewHash'>,target?:{id:string;version:number}) {
  return {companyId:identity.companyId,version:draft.version,reviewHash:draft.reviewHash,catalogueReviewed:true,zeroStockConfirmed:true,
    ...(target?{mode:'existing-product',productId:target.id,productVersion:target.version}:{mode:'new-product'})};
}
before(async()=>{if(!enabled)return;await syntheticIntegration(db);await db.query("INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,'synthetic-no-login','admin')",[actor.id,actor.email,actor.name]);});
after(async()=>{await app?.close();await db.onModuleDestroy();});

test('V2 fake transport read deduplicates and same read key cannot dispatch twice or change query',{skip:!enabled},async()=>{
  const raw=page('read'),before=await stock();let calls=0;
  const service=reader(raw,categoryRules,url=>{calls++;assert.equal(url.searchParams.get('size'),'100');}),key=randomUUID();
  const one=await service.read({},actor,key,new AbortController().signal);assert.equal(one.status,'applied');
  assert.deepEqual(await service.read({},actor,key,new AbortController().signal),one);assert.equal(calls,1);
  await assert.rejects(service.read({page:1},actor,key,new AbortController().signal),/başka isteğe bağlı/);
  const again=await service.read({},actor,randomUUID(),new AbortController().signal);assert.equal(again.items[0].state,'unchanged');assert.equal(calls,2);
  assert.deepEqual(await stock(),before);
});

test('V2 wrong firm/seller binding blocks transport and recording; public default has no provider transport',{skip:!enabled},async()=>{
  const before=await drafts.list();let calls=0;
  for(const wrong of [{...identity,companyId:'b87089dd-4fcb-4f22-9795-a1caf3f1447b'},{...identity,sellerId:'456'}]){
    const service=new ExternalReadService(db,drafts,new ApprovedV2Adapter(wrong,categoryRules,(()=>{calls++;throw new Error('No foreign transport');}) as typeof fetch));
    await assert.rejects(service.read({},actor,randomUUID(),new AbortController().signal),IntegrationOwnershipError);
  }
  assert.equal(calls,0);assert.deepEqual(await drafts.list(),before);
  const absent=new ExternalReadService(db,drafts);assert.equal(await absent.available(),false);await assert.rejects(absent.read({},actor,randomUUID(),new AbortController().signal),/bu ortamda bağlı değil/);
});

test('newer read supersedes an old response even if the old transport ignores cancellation',{skip:!enabled},async()=>{
  const raw=page('ordered'),old=structuredClone(raw),newer=structuredClone(raw),deferred=deferredPort();
  old.content[0]!.variants[0]!.price.salePrice=100;newer.content[0]!.variants[0]!.price.salePrice=200;
  const first=new ExternalReadService(db,drafts,deferred.port),oldKey=randomUUID();
  const running=first.read({},actor,oldKey,new AbortController().signal);await deferred.entered;
  await assert.rejects(first.read({},actor,oldKey,new AbortController().signal),/Aynı okuma sürüyor/);
  await reader(newer).read({},actor,randomUUID(),new AbortController().signal);deferred.release(old);
  await assert.rejects(running,/Daha yeni okuma/);
  assert.equal((await first.receipt(oldKey,actor)).status,'superseded');
  assert.equal((await drafts.list()).items.find(v=>v.observation.barcode===old.content[0]!.variants[0]!.barcode)!.observation.salePriceCents,20000);
});

test('cancelled, expired and permission-revoked reads never stage a late response',{skip:!enabled},async()=>{
  for(const mode of ['cancel','expire','revoke']) {
    const raw=page(mode),before=await drafts.list(),deferred=deferredPort(),service=new ExternalReadService(db,drafts,deferred.port),controller=new AbortController(),key=randomUUID();
    const running=service.read({},actor,key,controller.signal);await deferred.entered;
    if(mode==='cancel')controller.abort();
    if(mode==='expire')await db.query("UPDATE external_read_requests SET expires_at=now()-interval '1 second' WHERE id=$1",[key]);
    if(mode==='revoke')await db.query("UPDATE users SET role='operator' WHERE id=$1",[actor.id]);
    deferred.release(raw);await assert.rejects(running);
    await db.query("UPDATE users SET role='admin' WHERE id=$1",[actor.id]);assert.deepEqual(await drafts.list(),before);
  }
});

test('stale supplier revision and partial-page identity conflict preserve all original drafts',{skip:!enabled},async()=>{
  const raw=page('revision');Object.assign(raw.content[0],{lastModifiedDate:2000});Object.assign(raw.content[0]!.variants[0],{sellerModifiedDate:2000});
  await reader(raw).read({},actor,randomUUID(),new AbortController().signal);const before=await drafts.list();
  const older=structuredClone(raw);Object.assign(older.content[0],{lastModifiedDate:1000});older.content[0]!.variants[0]!.price.salePrice=1;
  await assert.rejects(reader(older).read({},actor,randomUUID(),new AbortController().signal),/Eski sağlayıcı/);assert.deepEqual(await drafts.list(),before);
  const conflict=page('would-rollback');conflict.content.push({...structuredClone(raw.content[0]!),contentId:999999});
  await assert.rejects(reader(conflict).read({},actor,randomUUID(),new AbortController().signal),/kimliği çakışıyor/);assert.deepEqual(await drafts.list(),before);
});

test('missing completion and explicit confirmations are required; optimistic review cannot accept changed data',{skip:!enabled},async()=>{
  const raw=page('review');await reader(raw,[]).read({},actor,randomUUID(),new AbortController().signal);
  const row=(await drafts.list()).items.find(v=>v.observation.barcode===raw.content[0]!.variants[0]!.barcode)!,before=await stock();
  await assert.rejects(drafts.accept(row.id,acceptance(row),actor,randomUUID()));
  await ready(row.id);const fresh=await drafts.detail(row.id);assert.equal(fresh.readyForCatalogue,true);
  for(const change of [{companyId:'b87089dd-4fcb-4f22-9795-a1caf3f1447b'},{zeroStockConfirmed:false},{initialStock:900}])await assert.rejects(drafts.accept(row.id,{...acceptance(fresh),...change},actor,randomUUID()));
  await drafts.complete(row.id,{version:fresh.version,costCents:10000},actor,randomUUID());
  await assert.rejects(drafts.accept(row.id,acceptance(fresh),actor,randomUUID()),/Taslak değişti/);assert.deepEqual(await stock(),before);
});

test('completion and catalogue acceptance replay exact intents; duplicate accept creates one zero-stock variant and one audit',{skip:!enabled},async()=>{
  const raw=page('accept',true);raw.content[0]!.variants[0]!.stock.quantity=900;
  await reader(raw).read({},actor,randomUUID(),new AbortController().signal);
  const row=(await drafts.list()).items.find(v=>v.observation.barcode===raw.content[0]!.variants[0]!.barcode)!,completionKey=randomUUID();
  const body={version:row.version,wholesalePriceCents:18000,costCents:12000};
  const first=await drafts.complete(row.id,body,actor,completionKey);assert.deepEqual(await drafts.complete(row.id,{...body,version:first.version},actor,completionKey),first);
  await assert.rejects(drafts.complete(row.id,{...body,costCents:1},actor,completionKey),/farklı veri/);
  const reviewed=await drafts.detail(row.id),key=randomUUID(),intent=acceptance(reviewed),beforeJobs=(await db.query('SELECT count(*)::int AS n FROM sync_jobs')).rows[0].n;
  const [a,b]=await Promise.all([drafts.accept(row.id,intent,actor,key),drafts.accept(row.id,intent,actor,key)]);assert.deepEqual(a,b);
  assert.equal(a.stockBalanceAtAcceptance,0);assert.equal(a.warehouseCountPending,true);
  const variant=(await db.query('SELECT v.*,b.balance,b.allocated FROM variants v JOIN inventory_balances b ON b.variant_id=v.id WHERE v.id=$1',[a.variantId])).rows[0];
  assert.equal(variant.barcode,raw.content[0]!.variants[0]!.barcode);assert.equal(variant.sku,raw.content[0]!.variants[0]!.stockCode);assert.equal(variant.balance,0);assert.equal(variant.allocated,0);assert.equal(variant.cost_cents,12000);assert.equal(variant.wholesale_price_cents,18000);
  const product=(await db.query('SELECT status,website_published,trendyol_desired,version FROM products WHERE id=$1',[a.productId])).rows[0];assert.equal(product.status,'draft');assert.equal(product.website_published,false);assert.equal(product.trendyol_desired,false);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM audit_logs WHERE action='external_draft.accept' AND entity_id=$1",[row.id])).rows[0].n,1);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM inventory_movements WHERE variant_id=$1',[a.variantId])).rows[0].n,1);
  await assert.rejects(drafts.accept(row.id,intent,actor,randomUUID()),/zaten kabul/);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM sync_jobs')).rows[0].n,beforeJobs);
  await db.query('UPDATE inventory_balances SET balance=17,allocated=3 WHERE variant_id=$1',[a.variantId]);
  const sibling=(await drafts.list()).items.find(v=>v.observation.barcode===raw.content[0]!.variants[1]!.barcode)!;await ready(sibling.id);const siblingReady=await drafts.detail(sibling.id);
  assert.equal(siblingReady.catalogue.size,'L');assert.equal(siblingReady.variantOptionsConflict,false);
  await assert.rejects(drafts.accept(sibling.id,acceptance(siblingReady),actor,randomUUID()),/Model artık mevcut/);
  const added=await drafts.accept(sibling.id,acceptance(siblingReady,{id:a.productId,version:product.version}),actor,randomUUID());assert.equal(added.productId,a.productId);
  assert.deepEqual((await db.query('SELECT balance,allocated FROM inventory_balances WHERE variant_id=$1',[a.variantId])).rows[0],{balance:17,allocated:3});
  const before=await stock();await reader(raw).read({},actor,randomUUID(),new AbortController().signal);assert.deepEqual(await stock(),before);
});

test('duplicate colour/size is a reviewable rejection with no catalogue mutation; corrected sibling preserves source L and warehouse balances',{skip:!enabled},async()=>{
  const raw=page('options',true);await reader(raw).read({},actor,randomUUID(),new AbortController().signal);
  const rows=(await drafts.list()).items,first=rows.find(v=>v.observation.barcode===raw.content[0]!.variants[0]!.barcode)!,second=rows.find(v=>v.observation.barcode===raw.content[0]!.variants[1]!.barcode)!;
  await ready(first.id);const reviewed=await drafts.detail(first.id),receipt=await drafts.accept(first.id,acceptance(reviewed),actor,randomUUID());
  await db.query('UPDATE inventory_balances SET balance=21,allocated=4 WHERE variant_id=$1',[receipt.variantId]);
  await drafts.complete(second.id,{version:second.version,wholesalePriceCents:18000,costCents:12000,catalogue:{size:'M'}},actor,randomUUID());
  const duplicate=await drafts.detail(second.id),target=duplicate.productCandidate!;assert.equal(duplicate.variantOptionsConflict,true);assert.equal(duplicate.readyForCatalogue,false);
  const before=await stock(),auditBefore=(await db.query("SELECT count(*)::int AS n FROM audit_logs WHERE action='external_draft.accept'")).rows[0].n,rejectedKey=randomUUID();
  await assert.rejects(drafts.accept(second.id,acceptance(duplicate,{id:target.id,version:target.version}),actor,rejectedKey),error=>{
    const body=(error as {getResponse():{code:string}}).getResponse();return body.code==='EXTERNAL_VARIANT_OPTIONS_CONFLICT';
  });
  assert.deepEqual(await stock(),before);assert.equal((await db.query("SELECT count(*)::int AS n FROM audit_logs WHERE action='external_draft.accept'")).rows[0].n,auditBefore);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM idempotency_records WHERE key=$1',[rejectedKey])).rows[0].n,0);assert.equal((await drafts.detail(second.id)).accepted,null);
  const corrected=await drafts.complete(second.id,{version:duplicate.version,catalogue:{size:'L'}},actor,randomUUID()),fresh=await drafts.detail(second.id);
  assert.equal(corrected.observation.size,'L');assert.equal(fresh.variantOptionsConflict,false);assert.equal(fresh.readyForCatalogue,true);
  const accepted=await drafts.accept(second.id,acceptance(fresh,{id:target.id,version:target.version}),actor,randomUUID());
  assert.deepEqual((await db.query('SELECT balance,allocated FROM inventory_balances WHERE variant_id=$1',[receipt.variantId])).rows[0],{balance:21,allocated:4});
  const variant=(await db.query('SELECT v.sku,v.barcode,v.options,b.balance FROM variants v JOIN inventory_balances b ON b.variant_id=v.id WHERE v.id=$1',[accepted.variantId])).rows[0];
  assert.deepEqual(variant,{sku:raw.content[0]!.variants[1]!.stockCode,barcode:raw.content[0]!.variants[1]!.barcode,options:{color:'Beyaz',size:'L'},balance:0});
});

test('actual fake-port HTTP reads, completes and accepts; session/CSRF/role and foreign selectors remain bounded',{skip:!enabled},async()=>{
  const raw=page('http',true),token=randomUUID()+randomUUID();let calls=0;
  await db.query("INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES($1,$2,'synthetic-v2-csrf',now()+interval '1 hour')",[hash(token),actor.id]);
  process.env.ZENTRA_NO_LISTEN='true';const {bootstrap}=await import('../src/main.js');app=await bootstrap(0,{approvedReadPort:new ApprovedV2Adapter(identity,categoryRules,fake(raw,()=>calls++))});
  const base=(await app.getUrl())+'/api/inventory/external-drafts',headers={Cookie:'zn_session='+token,'Content-Type':'application/json','X-CSRF-Token':'synthetic-v2-csrf','X-Company-Id':'b87089dd-4fcb-4f22-9795-a1caf3f1447b','Idempotency-Key':randomUUID()};
  assert.equal((await fetch(base+'/read',{method:'POST',body:'{}',headers:{'Content-Type':'application/json'}})).status,401);
  assert.equal((await fetch(base+'/read',{method:'POST',body:'{}',headers:{Cookie:headers.Cookie,'Content-Type':'application/json'}})).status,403);
  const read=await fetch(base+'/read',{method:'POST',body:'{}',headers});assert.equal(read.status,201);assert.equal((await read.json()).companyId,identity.companyId);assert.equal(calls,1);
  const list=await(await fetch(base,{headers})).json();assert.equal(list.readAvailable,true);assert.equal(list.companyId,identity.companyId);
  const row=list.items.find((v:any)=>v.observation.barcode===raw.content[0]!.variants[0]!.barcode);assert.equal((await fetch(base+'/'+randomUUID(),{headers})).status,404);
  const complete=await fetch(base+'/'+row.id,{method:'PATCH',headers:{...headers,'Idempotency-Key':randomUUID()},body:JSON.stringify({version:row.version,wholesalePriceCents:18000,costCents:12000})});assert.equal(complete.status,200);
  const reviewed=await(await fetch(base+'/'+row.id,{headers})).json();
  const accept=await fetch(base+'/'+row.id+'/accept',{method:'POST',headers:{...headers,'Idempotency-Key':randomUUID()},body:JSON.stringify(acceptance(reviewed))});assert.equal(accept.status,201);const accepted=await accept.json();assert.equal(accepted.stockBalanceAtAcceptance,0);
  const sibling=list.items.find((v:any)=>v.observation.barcode===raw.content[0]!.variants[1]!.barcode);
  const duplicateComplete=await fetch(base+'/'+sibling.id,{method:'PATCH',headers:{...headers,'Idempotency-Key':randomUUID()},body:JSON.stringify({version:sibling.version,wholesalePriceCents:18000,costCents:12000,catalogue:{size:'M'}})});assert.equal(duplicateComplete.status,200);
  const duplicate=await(await fetch(base+'/'+sibling.id,{headers})).json();assert.equal(duplicate.variantOptionsConflict,true);assert.equal(duplicate.readyForCatalogue,false);
  const rejected=await fetch(base+'/'+sibling.id+'/accept',{method:'POST',headers:{...headers,'Idempotency-Key':randomUUID()},body:JSON.stringify(acceptance(duplicate,{id:accepted.productId,version:duplicate.productCandidate.version}))});assert.equal(rejected.status,409);assert.equal((await rejected.json()).code,'EXTERNAL_VARIANT_OPTIONS_CONFLICT');
  await db.query("UPDATE users SET role='operator' WHERE id=$1",[actor.id]);
  assert.equal((await fetch(base+'/read',{method:'POST',headers:{...headers,'Idempotency-Key':randomUUID()},body:'{}'})).status,403);assert.equal(calls,1);
  await db.query("UPDATE users SET role='admin' WHERE id=$1",[actor.id]);
});
