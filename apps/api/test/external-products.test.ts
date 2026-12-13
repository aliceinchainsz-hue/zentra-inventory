import 'reflect-metadata';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Db, hash } from '../src/db.js';
import type { INestApplication } from '@nestjs/common';
import { ExternalProductsService } from '../src/external-products.js';
import { ZENTRA_COMPANY_ID } from '../src/company-boundary.js';
import { IntegrationOwnershipError } from '../src/company-integration.js';
import type { Actor } from '../src/auth.js';
import { syntheticIntegration } from './fixtures/integration-binding.js';
import { approvedPage, categoryRules } from './fixtures/approved-page.js';

const enabled=process.env.ZENTRA_INTEGRATION_TEST==='true', db=new Db(), service=new ExternalProductsService(db);
const identity={companyId:ZENTRA_COMPANY_ID,sellerId:'123',environment:'stage' as const};
const actor:Actor={id:randomUUID(),email:'draft-admin@example.invalid',name:'Synthetic admin',role:'admin'};
let firstId:string;
let app:INestApplication|undefined;
before(async()=>{
  if(!enabled)return;
  await syntheticIntegration(db);
  await db.query("INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,'synthetic-no-login','admin')",[actor.id,actor.email,actor.name]);
});
after(async()=>{await app?.close();await db.onModuleDestroy();});
async function warehouse() {
  const snapshot:Record<string,unknown>={};
  for(const table of ['products','variants','inventory_balances','inventory_movements','channel_listings','sync_jobs'])
    snapshot[table]=(await db.query('SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text) AS rows FROM '+table+' t')).rows[0].rows;
  return snapshot;
}

test('external drafts reject wrong firm/seller/environment and foreign supplier before recording anything',{skip:!enabled},async()=>{
  const before=await warehouse();
  for(const wrong of [{...identity,companyId:'b87089dd-4fcb-4f22-9795-a1caf3f1447b'},{...identity,sellerId:'456'},{...identity,environment:'production' as const}])
    await assert.rejects(service.stageApprovedPage(wrong,approvedPage(),categoryRules),IntegrationOwnershipError);
  const page=approvedPage();page.content[0]!.variants[1]!.supplierId=456;
  await assert.rejects(service.stageApprovedPage(identity,page,categoryRules),/EXTERNAL_SELLER_MISMATCH/);
  assert.equal((await service.list()).items.length,0);assert.deepEqual(await warehouse(),before);
});

test('concurrent V2 ingestion deduplicates and records observations without creating stock, price defaults or jobs',{skip:!enabled},async()=>{
  const before=await warehouse();
  const results=await Promise.all([service.stageApprovedPage(identity,approvedPage(),categoryRules),service.stageApprovedPage(identity,approvedPage(),categoryRules)]);
  assert.deepEqual(results.map(r=>r.items[0]!.state).sort(),['staged','unchanged']);
  const list=await service.list();assert.equal(list.items.length,2);
  const first=list.items.find(v=>v.observation.barcode==='000Opaque-AbC')!;firstId=first.id;
  assert.equal(first.state,'incomplete');assert.equal(first.observation.modelCode,'990338');assert.equal(first.observation.stockCode,'MiXeD-SKU');
  assert.equal(first.observation.channelQuantity,0);assert.equal(list.items.find(v=>v.observation.barcode==='000Opaque-AbD')!.observation.channelQuantity,null);
  assert.equal(first.warehouseQuantity,null);assert.equal(first.wholesalePriceCents,null);assert.equal(first.costCents,null);
  assert.ok(first.missing.includes('wholesalePrice')&&first.missing.includes('cost')&&first.missing.includes('warehouseCount'));
  assert.doesNotMatch(JSON.stringify(list),/private-operator|lastModifiedBy|apiSecret/);assert.deepEqual(await warehouse(),before);
});

test('draft completion checks the current admin role/version; new observations preserve entered costs',{skip:!enabled},async()=>{
  const before=await warehouse(),body={version:1,wholesalePriceCents:18000,costCents:12000};
  await db.query("UPDATE users SET role='operator' WHERE id=$1",[actor.id]);await assert.rejects(service.complete(firstId,body,actor));
  await db.query("UPDATE users SET role='admin',active=false WHERE id=$1",[actor.id]);await assert.rejects(service.complete(firstId,body,actor));
  await db.query('UPDATE users SET active=true WHERE id=$1',[actor.id]);
  const done=await service.complete(firstId,body,actor);assert.equal(done.version,2);assert.equal(done.state,'incomplete');
  await assert.rejects(service.complete(firstId,body,actor));
  const page=approvedPage();page.content[0]!.variants[0]!.price.salePrice=221;
  await service.stageApprovedPage(identity,page,categoryRules);
  const updated=(await service.list()).items.find(v=>v.id===firstId)!;
  assert.equal(updated.version,3);assert.equal(updated.wholesalePriceCents,18000);assert.equal(updated.costCents,12000);assert.equal(updated.warehouseQuantity,null);
  assert.equal(updated.observation.salePriceCents,22100);assert.deepEqual(await warehouse(),before);
});

test('conflicting external identity and immutable identity updates leave the original draft intact',{skip:!enabled},async()=>{
  const before=await service.list();
  for(const mode of ['content','barcode','model'] as const){
    const page=approvedPage();page.content[0]!.variants[0]!.price.salePrice=221;
    if(mode==='content')page.content[0]!.contentId=999;
    if(mode==='barcode')page.content[0]!.variants[0]!.barcode='OTHER-BARCODE';
    if(mode==='model')page.content[0]!.productMainId='OTHER-MODEL';
    await assert.rejects(service.stageApprovedPage(identity,page,categoryRules),/kimliği çakışıyor/);
    assert.deepEqual(await service.list(),before);
  }
  await assert.rejects(db.query("UPDATE external_product_drafts SET seller_id='456' WHERE id=$1",[firstId]),/EXTERNAL_DRAFT_IDENTITY_IMMUTABLE/);
  await assert.rejects(db.query(`INSERT INTO external_product_drafts(id,company_id,environment,seller_id,external_content_id,external_variant_id,barcode,observation,observation_hash)
    VALUES($1,$2,'production','123','999','999','WRONG-ACCOUNT','{}','synthetic')`,[randomUUID(),ZENTRA_COMPANY_ID]),(error:unknown)=>(error as {code?:string}).code==='23503');
  assert.deepEqual(await service.list(),before);
});

test('existing local barcode is never overwritten, re-created or fed back into sync',{skip:!enabled},async()=>{
  const product=randomUUID(),variant=randomUUID();
  await db.query("INSERT INTO products(id,name,brand,category,model_code) VALUES($1,'Existing local','Fixture','Fixture','990338')",[product]);
  await db.query("INSERT INTO variants(id,product_id,sku,barcode,price_cents,list_price_cents,vat_rate,origin) VALUES($1,$2,'MiXeD-SKU','000Opaque-AbC',10000,12000,10,'TR')",[variant,product]);
  await db.query('INSERT INTO inventory_balances(variant_id,balance,allocated) VALUES($1,17,3)',[variant]);
  const before=await warehouse(), page=approvedPage();page.content[0]!.variants[0]!.stock.quantity=900;
  for(const mode of ['model','sku']) {
    const foreign=approvedPage();
    if(mode==='model')foreign.content[0]!.productMainId='OTHER-MODEL';
    else foreign.content[0]!.variants[0]!.stockCode='OTHER-SKU';
    await assert.rejects(service.stageApprovedPage(identity,foreign,categoryRules),/model\/SKU kimliği/);
    assert.deepEqual(await warehouse(),before);
  }
  assert.equal((await service.stageApprovedPage(identity,page,categoryRules)).items[0]!.state,'already-local');
  assert.equal((await service.list()).items.find(v=>v.id===firstId)!.state,'already-local');
  await assert.rejects(service.complete(firstId,{version:3,costCents:1},actor),/yerel varyanta bağlı/);
  assert.deepEqual(await warehouse(),before);
  await db.query("UPDATE products SET model_code='different-local' WHERE id=$1",[product]);
  assert.equal((await service.list()).items.find(v=>v.id===firstId)!.state,'identity-conflict');
  await db.query("UPDATE products SET model_code='990338' WHERE id=$1",[product]);
});

test('actual draft HTTP requires a session/CSRF and ignores foreign selectors; there is no public ingestion route',{skip:!enabled},async()=>{
  const before=await warehouse(),token=randomUUID()+randomUUID();
  await db.query("INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES($1,$2,'synthetic-draft-csrf',now()+interval '1 hour')",[hash(token),actor.id]);
  process.env.ZENTRA_NO_LISTEN='true';const {bootstrap}=await import('../src/main.js');app=await bootstrap(0);
  const base=(await app.getUrl())+'/api/inventory/external-drafts',headers={Cookie:'zn_session='+token,'X-Company-Id':'b87089dd-4fcb-4f22-9795-a1caf3f1447b'};
  assert.equal((await fetch(base)).status,401);
  assert.equal((await fetch(base,{headers:{Cookie:'zn_session=foreign-synthetic-token'}})).status,401);
  const read=await fetch(base+'?companyId=foreign',{headers});assert.equal(read.status,200);assert.equal((await read.json()).items.length,2);
  const second=(await service.list()).items.find(v=>v.observation.barcode==='000Opaque-AbD')!;
  const patch={version:second.version,costCents:100};
  assert.equal((await fetch(base+'/'+second.id,{method:'PATCH',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(patch)})).status,403);
  const changed=await fetch(base+'/'+second.id,{method:'PATCH',headers:{...headers,'Content-Type':'application/json','X-CSRF-Token':'synthetic-draft-csrf'},body:JSON.stringify(patch)});
  assert.equal(changed.status,200);const result=await changed.json();assert.equal(result.state,'incomplete');assert.equal(result.warehouseQuantity,null);assert.equal(result.wholesalePriceCents,null);
  assert.equal((await fetch(base,{method:'POST',headers:{...headers,'Content-Type':'application/json','X-CSRF-Token':'synthetic-draft-csrf'},body:JSON.stringify(approvedPage())})).status,404);
  assert.deepEqual(await warehouse(),before);
});
