import 'reflect-metadata';
import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {buildPublicSiteStatus,PublicSiteStatusService,type PublicSiteAckRow,type PublicSiteIntentRow} from '../src/public-site-status.js';
import {Db} from '../src/db.js';
import {settings} from '../src/config.js';
import {CompanyBoundaryError,ZENTRA_COMPANY_ID} from '../src/company-boundary.js';
import {canonicalBytes,sha256,validateManifest,type PublicManifest} from '../../../packages/publication-contract/contract.mjs';
const company=ZENTRA_COMPANY_ID,productId='00000000-0000-4000-8000-000000000001',otherId='00000000-0000-4000-8000-000000000002',publicationId='00000000-0000-4000-8000-000000000003';
const now=Date.parse('2026-10-26T01:00:00.000Z'),at=(ms:number)=>new Date(now-ms).toISOString(),product={id:productId,websitePublished:true};
const ack=(revision=10,productIds=[productId]):PublicSiteAckRow=>({jobId:randomUUID(),revision,finishedAt:at(500),intentFormat:'zn-website-publication-intent-v1',intentRevision:revision,manifestFormat:'zentra-public-catalog-v1',companyId:company,publicationId,manifestRevision:revision,generatedAt:at(1000),capturedAt:at(1000),productIds,digest:'a'.repeat(64),resultFormat:'zn-website-publication-result-v1',resultState:'succeeded',resultRevision:revision,resultDigest:'a'.repeat(64),resultCapturedAt:at(1000),providerContacted:true});
const intent=(revision=9,state='superseded'):PublicSiteIntentRow=>({productId,jobId:randomUUID(),revision,state,reason:null,createdAt:at(3000),updatedAt:at(2000),format:'zn-website-publication-intent-v1',payloadRevision:revision,causeProductIds:[productId]});
test('local selection alone and absent selection never claim a public publication',()=>{
 assert.equal(buildPublicSiteStatus(product,company,null,null,now).state,'local_only');assert.equal(buildPublicSiteStatus({...product,websitePublished:false},company,null,null,now).state,'not_selected');assert.equal(buildPublicSiteStatus(product,company,null,null,now).providerContacted,false);
});
test('exact ACK membership covers older superseded causes but a larger revision alone cannot invent membership',()=>{
 const result=buildPublicSiteStatus(product,company,ack(),intent(),now);assert.equal(result.state,'published');assert.equal(result.latestIntent?.state,'superseded');assert.equal(result.lastAcknowledged?.includesProduct,true);
 const absent=buildPublicSiteStatus(product,company,ack(10,[otherId]),intent(),now);assert.equal(absent.state,'local_only');assert.equal(absent.lastAcknowledged?.includesProduct,false);
});
test('stock freshness uses original capture, never local read time or a later acknowledgement',()=>{
 const a=ack();a.capturedAt=a.generatedAt=a.resultCapturedAt=at(300000);assert.equal(buildPublicSiteStatus(product,company,a,intent(),now).state,'published');a.capturedAt=a.generatedAt=a.resultCapturedAt=at(300001);const result=buildPublicSiteStatus(product,company,a,intent(),now);assert.equal(result.state,'stale');assert.equal(result.readAt,at(0));assert.equal(result.lastAcknowledged?.acknowledgedAt,at(500));
});
test('new relevant pending, failed, unknown and unconfigured intents remain distinct without an ACK',()=>{
 for(const [state,wanted] of [['pending','pending'],['dispatching','pending'],['superseded','pending'],['failed','failed'],['blocked','failed'],['unknown','unknown'],['manual_review','unknown'],['cancelled','unknown']])assert.equal(buildPublicSiteStatus(product,company,null,intent(11,state),now).state,wanted);
 const disabled=intent(11,'blocked');disabled.reason='WEBSITE_PUBLICATION_UNCONFIGURED';assert.equal(buildPublicSiteStatus(product,company,null,disabled,now).state,'unconfigured');
});
test('newer relevant intent prevents historical ACK from claiming the current product is published',()=>{
 for(const [state,wanted] of [['pending','pending'],['failed','failed'],['unknown','unknown']])assert.equal(buildPublicSiteStatus(product,company,ack(),intent(11,state),now).state,wanted);
 assert.equal(buildPublicSiteStatus(product,company,ack(20),intent(11,'unknown'),now).state,'published');
});
test('local unselection remains removal_pending while last ACK still contains the product, even if removal fails',()=>{
 const p={...product,websitePublished:false};assert.equal(buildPublicSiteStatus(p,company,ack(),intent(11,'pending'),now).state,'removal_pending');assert.equal(buildPublicSiteStatus(p,company,ack(),intent(11,'failed'),now).reason,'REMOVAL_INTENT_FAILED');assert.equal(buildPublicSiteStatus(p,company,ack(20,[]),intent(11,'superseded'),now).state,'not_selected');
});
test('malformed or foreign ACK identity, timestamp, result and duplicate membership never silently use an older success',()=>{
 for(const patch of [{companyId:otherId},{publicationId:'bad'},{manifestRevision:9},{resultRevision:11},{resultDigest:'b'.repeat(64)},{resultState:'unknown'},{providerContacted:false},{capturedAt:at(-1)},{finishedAt:null},{productIds:[productId,productId]},{productIds:[null]},{intentRevision:'10'},{resultCapturedAt:at(2000)}]){const result=buildPublicSiteStatus(product,company,{...ack(),...patch},intent(),now);assert.equal(result.state,'unknown');assert.equal(result.lastAcknowledged,null);}
});
test('malformed relevant cause/revision/time cannot be attributed to the displayed product',()=>{
 for(const patch of [{causeProductIds:[otherId]},{productId:otherId},{payloadRevision:8},{state:'not-a-state'},{updatedAt:at(-1)}])assert.equal(buildPublicSiteStatus(product,company,ack(),{...intent(),...patch},now).reason,'INTENT_INVALID');
});

const enabled=process.env.ZENTRA_INTEGRATION_TEST==='true',db=new Db(),service=new PublicSiteStatusService(db);let revision=1000;
before(async()=>{if(!enabled)return;const url=new URL(settings.databaseUrl);assert.equal(url.hostname,'127.0.0.1');assert.ok(['54329','54332','54339'].includes(url.port));assert.match(url.pathname,/^\/zentra_test_[0-9]+$/);});
after(async()=>{await db.onModuleDestroy();});
async function local(selected=true){const id=randomUUID();await db.query("INSERT INTO products(id,name,brand,category,model_code,status,website_published) VALUES($1,'Synthetic public status','TEST','TEST',$2,'active',$3)",[id,id,selected]);return {id,websitePublished:selected};}
async function durableAck(ids:string[],rev:number,causes=ids){
 const capture=new Date(Date.now()-1000).toISOString(),manifest:PublicManifest={format:'zentra-public-catalog-v1',companyId:company,publicationId,revision:rev,generatedAt:capture,contact:{mode:'disabled'},media:[],products:ids.map(id=>({id,name:'Synthetic acknowledged product',description:'Synthetic',brand:'TEST',category:'TEST',modelCode:'TEST-'+id.slice(0,8),status:'active',websitePublished:true,images:[],variants:[{id:randomUUID(),sku:'SYN-'+id,barcode:'SYN-'+id.slice(0,8),options:{size:'M'},priceCents:1000,listPriceCents:1000,vatRate:10,origin:'TR',available:0}]}))};
 validateManifest(manifest,{companyId:company,publicationId});const digest=sha256(canonicalBytes(manifest)),id=randomUUID();
 const payload={format:'zn-website-publication-intent-v1',operationId:id,causeProductIds:causes,initiatorId:null,revision:rev,snapshot:{manifest,digest,capturedAt:capture,mediaSources:[]}},result={format:'zn-website-publication-result-v1',state:'succeeded',revision:rev,digest,capturedAt:capture,providerContacted:true};
 await db.query("INSERT INTO sync_jobs(id,channel,kind,target_version,payload,status,result,finished_at) VALUES($1,'website','catalog_snapshot',$2,$3,'succeeded',$4,now())",[id,rev,JSON.stringify(payload),JSON.stringify(result)]);return id;
}
async function recordIntent(id:string,rev:number,status='pending') {const jobId=randomUUID();await db.query("INSERT INTO sync_jobs(id,channel,kind,target_version,payload,status) VALUES($1,'website','catalog_snapshot',$2,$3,$4)",[jobId,rev,JSON.stringify({format:'zn-website-publication-intent-v1',operationId:jobId,causeProductIds:[id],initiatorId:null,revision:rev}),status]);return jobId;}
test('actual PostgreSQL status uses exact durable ACK membership, preserved superseded causes and read-only queries',{skip:!enabled},async()=>{
 const p=await local(),other=await local();revision+=10;await recordIntent(p.id,revision-1,'superseded');await durableAck([p.id],revision,[other.id]);
 const before=(await db.query('SELECT (SELECT count(*)::int FROM sync_jobs) AS jobs,(SELECT count(*)::int FROM audit_logs) AS audits')).rows[0];
 const values=await service.forProducts([p,other]);assert.equal(values.get(p.id)?.state,'published');assert.equal(values.get(p.id)?.latestIntent?.state,'superseded');assert.equal(values.get(other.id)?.state,'local_only');assert.equal(values.get(p.id)?.companyId,company);assert.deepEqual((await db.query('SELECT (SELECT count(*)::int FROM sync_jobs) AS jobs,(SELECT count(*)::int FROM audit_logs) AS audits')).rows[0],before);
 await db.query('UPDATE products SET inventory_archived=true WHERE id=$1',[p.id]);assert.equal((await service.forProducts([p])).get(p.id)?.state,'published');assert.equal((await db.query('SELECT website_published FROM products WHERE id=$1',[p.id])).rows[0].website_published,true);
});
test('actual newer failed intent and removal retain historical ACK without claiming latest publication',{skip:!enabled},async()=>{
 const p=await local();revision+=10;await durableAck([p.id],revision);await recordIntent(p.id,revision+1,'failed');assert.equal((await service.forProducts([p])).get(p.id)?.state,'failed');await db.query('UPDATE products SET website_published=false WHERE id=$1',[p.id]);assert.equal((await service.forProducts([{...p,websitePublished:false}])).get(p.id)?.state,'removal_pending');
});
test('malformed latest ACK products object, scalar and null are safely unknown without SQL error or older-ACK fallback',{skip:!enabled},async()=>{
 const p=await local();revision+=10;await durableAck([p.id],revision);const bad=await durableAck([p.id],revision+1);for(const malformed of [{},'not-an-array',null]){await db.query("UPDATE sync_jobs SET payload=jsonb_set(payload,'{snapshot,manifest,products}',$2::jsonb) WHERE id=$1",[bad,JSON.stringify(malformed)]);assert.equal((await service.forProducts([p])).get(p.id)?.reason,'ACK_INVALID');}
});
test('a recovery copy cannot turn even a fresh valid copied ACK into published state',{skip:!enabled},async()=>{
 const p=await local();revision+=10;await durableAck([p.id],revision);const previous=(await db.query("SELECT value FROM system_state WHERE key='recovery_mode'")).rows[0]?.value??false;
 try{await db.query("INSERT INTO system_state(key,value) VALUES('recovery_mode','true') ON CONFLICT(key) DO UPDATE SET value='true'");const result=(await service.forProducts([p])).get(p.id)!;assert.equal(result.state,'unknown');assert.equal(result.reason,'RECOVERY_MODE');assert.equal(result.lastAcknowledged?.includesProduct,true);assert.ok(result.lastAcknowledged!.ageSeconds<300);assert.equal(result.providerContacted,false);}finally{await db.query("UPDATE system_state SET value=$1 WHERE key='recovery_mode'",[JSON.stringify(previous)]);}
});
test('fresh company guard and concurrent local-selection mismatch prevent false publication',{skip:!enabled},async()=>{
 const p=await local();revision+=10;await durableAck([p.id],revision);await db.query('UPDATE products SET website_published=false WHERE id=$1',[p.id]);assert.equal((await service.forProducts([p])).get(p.id)?.reason,'LOCAL_SELECTION_CHANGED_DURING_READ');
 const wrong=Object.create(Db.prototype) as Db;Object.defineProperty(wrong,'pool',{value:new pg.Pool({connectionString:settings.databaseUrl})});Object.defineProperty(wrong,'companyId',{value:randomUUID()});try{await assert.rejects(new PublicSiteStatusService(wrong).forProducts([p]),error=>error instanceof CompanyBoundaryError);}finally{await wrong.onModuleDestroy();}
});
