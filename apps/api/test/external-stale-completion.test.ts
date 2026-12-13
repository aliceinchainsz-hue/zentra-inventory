import 'reflect-metadata';
import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import type {INestApplication} from '@nestjs/common';
import {Db,hash} from '../src/db.js';
import {settings} from '../src/config.js';
import {ExternalProductsService} from '../src/external-products.js';
import {ZENTRA_COMPANY_ID} from '../src/company-boundary.js';
import type {Actor} from '../src/auth.js';
import {syntheticIntegration} from './fixtures/integration-binding.js';
import {approvedPage,categoryRules} from './fixtures/approved-page.js';

const enabled=process.env.ZENTRA_INTEGRATION_TEST==='true';
const actor:Actor={id:randomUUID(),email:'stale@example.invalid',name:'Synthetic stale editor',role:'admin'};
const session=randomUUID(),csrf=randomUUID();
let db:Db,app:INestApplication,service:ExternalProductsService,draftId:string,origin:string;
const headers=()=>({Cookie:'zn_session='+session,'X-CSRF-Token':csrf,Origin:origin,'Content-Type':'application/json'});
async function fingerprint(){
  const rows:Record<string,unknown>={};
  for(const table of ['external_product_drafts','audit_logs','idempotency_records','products','variants','inventory_balances','inventory_movements','sync_jobs'])
    rows[table]=(await db.query('SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text) AS rows FROM '+table+' t')).rows[0].rows;
  return JSON.stringify(rows);
}
before(async()=>{
  if(!enabled)return;
  const url=new URL(settings.databaseUrl);assert.equal(url.hostname,'127.0.0.1');assert.equal(url.port,'54332');assert.match(url.pathname,/^\/zentra_test_[0-9]+$/);assert.equal(url.password,'');
  db=new Db();await syntheticIntegration(db);
  await db.query("INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,'synthetic-no-login','admin')",[actor.id,actor.email,actor.name]);
  await db.query("INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",[hash(session),actor.id,csrf]);
  const {bootstrap}=await import('../src/main.js');app=await bootstrap(44881);
  (app as unknown as {unsubscribeFromProcessSignals():void}).unsubscribeFromProcessSignals();origin=await app.getUrl();settings.origins.push(origin);service=app.get(ExternalProductsService);
  const raw=approvedPage();raw.content[0]!.variants=raw.content[0]!.variants.slice(0,1);
  const staged=await service.stageApprovedPage({companyId:ZENTRA_COMPANY_ID,sellerId:'123',environment:'stage'},raw,categoryRules);assert.ok(staged.items[0]?.id);draftId=staged.items[0].id;
});
after(async()=>{if(!enabled)return;await app?.close();await db?.onModuleDestroy();});

test('actual stale completion HTTP rejects without effects, then reviewed edits save once against fresh version',{skip:!enabled},async()=>{
  const original=await service.detail(draftId),rejectedKey=randomUUID();
  const fresh=await service.complete(draftId,{version:original.version,costCents:12500,catalogue:{title:'Synthetic concurrent title',color:'Lacivert'}},actor,randomUUID());
  const before=await fingerprint();
  const rejected=await fetch(origin+'/api/inventory/external-drafts/'+draftId,{method:'PATCH',headers:{...headers(),'Idempotency-Key':rejectedKey},body:JSON.stringify({version:original.version,costCents:13950,catalogue:{size:'XL'}})});
  assert.equal(rejected.status,409);assert.equal((await rejected.json()).code,'EXTERNAL_DRAFT_CHANGED');assert.equal(await fingerprint(),before);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM idempotency_records WHERE key=$1',[rejectedKey])).rows[0].n,0);
  const read=await fetch(origin+'/api/inventory/external-drafts/'+draftId,{headers:headers()}),current=await read.json();assert.equal(read.status,200);assert.equal(current.version,fresh.version);
  const key=randomUUID(),body={version:current.version,costCents:13950,catalogue:{size:'XL'}};
  const send=()=>fetch(origin+'/api/inventory/external-drafts/'+draftId,{method:'PATCH',headers:{...headers(),'Idempotency-Key':key},body:JSON.stringify(body)});
  const saved=await send();assert.equal(saved.status,200);const receipt=await saved.json(),afterSave=await fingerprint();const replay=await send();assert.equal(replay.status,200);assert.deepEqual(await replay.json(),receipt);assert.equal(await fingerprint(),afterSave);
  const final=await service.detail(draftId);assert.equal(final.costCents,13950);assert.equal(final.catalogue.size,'XL');assert.equal(final.catalogue.title,'Synthetic concurrent title');assert.equal(final.catalogue.color,'Lacivert');assert.equal(final.version,current.version+1);
  console.info('STALE_COMPLETION_CHECKPOINT '+JSON.stringify({name:'typed-stale-rejection-reviewed-once',rejectionStatus:409,staleNoEffects:true,rejectedReceiptRows:0,exactReplayNoEffects:true,version:final.version,remoteTitlePreserved:true,providerCalls:0}));
});
test('actual opaque identity conflict remains generic and cannot authorize stale-version recovery',{skip:!enabled},async()=>{
  const current=await service.detail(draftId),before=await fingerprint();
  const response=await fetch(origin+'/api/inventory/external-drafts/'+draftId,{method:'PATCH',headers:{...headers(),'Idempotency-Key':randomUUID()},body:JSON.stringify({version:current.version,catalogue:{modelCode:'SYNTHETIC-WRONG-IDENTITY'}})});
  assert.equal(response.status,409);assert.notEqual((await response.json()).code,'EXTERNAL_DRAFT_CHANGED');assert.equal(await fingerprint(),before);
  console.info('STALE_COMPLETION_CHECKPOINT '+JSON.stringify({name:'opaque-identity-conflict-not-reclassified',status:409,noEffects:true,providerCalls:0}));
});
test('actual current role loss rejects before disclosing stale-version recovery',{skip:!enabled},async()=>{
  await db.query("UPDATE users SET role='operator' WHERE id=$1",[actor.id]);const before=await fingerprint();
  const response=await fetch(origin+'/api/inventory/external-drafts/'+draftId,{method:'PATCH',headers:{...headers(),'Idempotency-Key':randomUUID()},body:JSON.stringify({version:1,costCents:13950})});
  assert.equal(response.status,403);assert.notEqual((await response.json()).code,'EXTERNAL_DRAFT_CHANGED');assert.equal(await fingerprint(),before);
  console.info('STALE_COMPLETION_CHECKPOINT '+JSON.stringify({name:'fresh-role-loss-rejected-first',status:403,noEffects:true,providerCalls:0}));
});
