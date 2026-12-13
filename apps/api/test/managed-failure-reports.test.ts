import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import pg from 'pg';
import {unzipSync,strFromU8} from 'fflate';
import {BadRequestException,ConflictException,ForbiddenException,NotFoundException} from '@nestjs/common';
import {Db,type Tx} from '../src/db.js';
import {settings} from '../src/config.js';
import type {Actor} from '../src/auth.js';
import {SyncFailureReportsService,SAFE_FAILURE_ERRORS,projectFailureRow} from '../src/sync-failure-reports.js';
import {testDatabasePort} from './integration-test-port.js';

const enabled=process.env.ZENTRA_INTEGRATION_TEST==='true',privateMarker='SYNTHETIC-PRIVATE-MANAGED-ERROR';
globalThis.fetch=async()=>{throw Error('No provider/network calls in managed failure report tests');};
async function isolated(run:(db:Db,reports:SyncFailureReportsService,actor:Actor)=>Promise<void>){
 const url=new URL(settings.databaseUrl);assert.equal(url.hostname,'127.0.0.1');assert.equal(Number(url.port),testDatabasePort());assert.match(url.pathname,/^\/zentra_test_[0-9]+$/);assert.equal(process.env.INVENTORY_MANAGED_CHANNELS_MODE,'new-products');
 const owner=new pg.Pool({connectionString:url.href}),schema='zn_managed_report_'+randomUUID().replaceAll('-','');let db:Db|undefined;
 try{await owner.query('CREATE SCHEMA '+schema);db=Object.create(Db.prototype) as Db;Object.defineProperty(db,'pool',{value:new pg.Pool({connectionString:url.href,max:10,options:'-c search_path='+schema})});const dir=new URL('../migrations/',import.meta.url);for(const name of(await readdir(dir)).filter(v=>v.endsWith('.sql')).sort())await db.query(await readFile(new URL(name,dir),'utf8'));
  const actor:Actor={id:randomUUID(),email:randomUUID()+'@synthetic.invalid',name:'Synthetic report operator',role:'operator'};await db.query("INSERT INTO users(id,email,name,password_hash,role,capability_overrides) VALUES($1,$2,$3,'not-a-login-hash','operator','{\"channel.publish\":false}')",[actor.id,actor.email,actor.name]);await run(db,new SyncFailureReportsService(db),actor);
 }finally{await db?.onModuleDestroy();assert.match(schema,/^zn_managed_report_[a-f0-9]{32}$/);await owner.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await owner.end();}
}
async function managed(db:Db,actor:Actor,status='failed',company=settings.companyId,id=randomUUID()){
 const product=randomUUID();await db.query("INSERT INTO products(id,name,brand,category,model_code) VALUES($1,'=SYNTHETIC-MANAGED-NAME','TEST','TEST',$2)",[product,'+MANAGED-'+product]);await db.query('INSERT INTO managed_products(product_id,company_id,admitted_by) VALUES($1,$2,$3)',[product,company,actor.id]);await db.query('INSERT INTO managed_channel_jobs(id,product_id,revision,status,last_error,dispatch_payload,result) VALUES($1,$2,1,$3,$4,$5,$5)',[id,product,status,privateMarker,JSON.stringify({credential:privateMarker,customer:privateMarker})]);return{id,product};
}
async function legacy(db:Db,status='failed',id=randomUUID()){await db.query("INSERT INTO sync_jobs(id,kind,target_version,status,last_error,payload,result) VALUES($1,'publish',1,$2,$3,$4,$4)",[id,status,SAFE_FAILURE_ERRORS[0],JSON.stringify({credential:privateMarker})]);return id;}
async function snapshot(db:Db){const value:Record<string,unknown>={};for(const table of ['products','managed_products','managed_channel_jobs','managed_channel_dispatches','sync_jobs','audit_logs','idempotency_records'])value[table]=(await db.query(`SELECT row_to_json(t)::text AS value FROM ${table} t ORDER BY row_to_json(t)::text COLLATE "C"`)).rows.map(row=>row.value);return value;}

test('managed report operation kind requires trusted SQL origin rather than arbitrary queue kind',()=>{
 const date='2026-10-28T22:00:00.000Z',row={id:randomUUID(),channel:'trendyol',kind:'managed_product',status:'failed',product_id:null,variant_id:null,attempts:0,created_at:date,updated_at:date,finished_at:date,next_attempt_at:date,safe_error:null,model_code:null,product_name:null,sku:null,barcode:null,identity_mismatch:false};
 assert.equal(projectFailureRow(row).kind,'unknown_operation');assert.equal(projectFailureRow({...row,managed_origin:true}).kind,'managed_product');
});

test('managed failures join legacy CSV/XLSX safely without executing or changing jobs',{skip:!enabled},()=>isolated(async(db,reports,actor)=>{
 const managedIds=[];for(const status of ['failed','blocked','unknown','manual_review'])managedIds.push((await managed(db,actor,status)).id);const old=await legacy(db,'failed');await managed(db,actor,'pending');await managed(db,actor,'succeeded');const foreign=await managed(db,actor,'failed',randomUUID()),before=await snapshot(db);
 const list=await reports.list(actor);assert.equal(list.total,5);assert.equal(list.items.length,5);assert.equal(list.items.filter(row=>row.kind==='managed_product').length,4);assert.ok(!list.items.some(row=>row.id===foreign.id));assert.ok(list.items.filter(row=>managedIds.includes(row.id)).every(row=>row.catalogIdentity==='product-level'&&row.variantId===null&&row.barcode===''&&row.errorDetailSource==='classified_status_only'));assert.equal(JSON.stringify(list).includes(privateMarker),false);
 const all=await reports.export({selection:{mode:'all-failed'},format:'csv'},actor);assert.equal(all.rows,5);assert.deepEqual(all.counts,{FAILED:2,PARTIAL_FAILED:0,BLOCKED:1,UNKNOWN:1,MANUAL_REVIEW:1,SAFETY_STOPPED:0});assert.equal(all.recordsChanged,false);assert.equal(all.providerContacted,false);assert.equal(all.rowUnit,'sync_job');assert.ok('csv'in all);if('csv'in all){assert.ok(all.csv.includes('managed_product'));assert.ok(all.csv.includes('"\'=SYNTHETIC-MANAGED-NAME"'));assert.ok(all.csv.includes('"\'+MANAGED-'));assert.equal(all.csv.includes(privateMarker),false);}
 const selected=await reports.export({selection:{mode:'selected',jobIds:[old,managedIds[2].toUpperCase()]},format:'xlsx'},actor);assert.equal(selected.rows,2);assert.deepEqual(selected.selection,{mode:'selected',jobIds:[old,managedIds[2]].sort()});assert.ok('base64'in selected);if('base64'in selected){const xml=Object.values(unzipSync(Buffer.from(selected.base64,'base64'))).map(strFromU8).join('\n');assert.ok(xml.includes('managed_product'));assert.ok(xml.includes('outcome_unknown'));assert.equal(xml.includes(privateMarker),false);assert.equal(/<f[ >]/.test(xml),false);}assert.deepEqual(await snapshot(db),before);
}));

test('mixed selected export rejects foreign, missing, cancelled or changed managed jobs atomically',{skip:!enabled},()=>isolated(async(db,reports,actor)=>{
 const one=await managed(db,actor,'failed'),old=await legacy(db),foreign=await managed(db,actor,'failed',randomUUID());await assert.rejects(reports.export({selection:{mode:'selected',jobIds:[old,foreign.id]},format:'csv'},actor),NotFoundException);await assert.rejects(reports.export({selection:{mode:'selected',jobIds:[old,randomUUID()]},format:'xlsx'},actor),NotFoundException);
 await db.query("UPDATE managed_channel_jobs SET status='cancelled' WHERE id=$1",[one.id]);const before=await snapshot(db);await assert.rejects(reports.export({selection:{mode:'selected',jobIds:[old,one.id]},format:'csv'},actor),ConflictException);assert.deepEqual(await snapshot(db),before);assert.equal((await reports.list(actor)).total,1);
 await db.query('UPDATE users SET active=false WHERE id=$1',[actor.id]);await assert.rejects(reports.list({...actor,role:'admin'}),ForbiddenException);
}));

test('managed report count, job state and product name share one repeatable-read snapshot',{skip:!enabled},()=>isolated(async(db,_reports,actor)=>{
 const one=await managed(db,actor,'unknown');let interleaved=false;const wrapper=Object.create(db) as Db;Object.defineProperty(wrapper,'tx',{value:async<T>(fn:(c:Tx)=>Promise<T>)=>db.tx(async c=>{const original=c.query.bind(c);c.query=(async(text:string,values:unknown[])=>{const result=await original(text,values);if(!interleaved&&text.startsWith('SELECT count(*)::text AS total,count(*) FILTER')){interleaved=true;await db.query("UPDATE managed_channel_jobs SET status='succeeded' WHERE id=$1",[one.id]);await db.query("UPDATE products SET name='AFTER-MANAGED-SNAPSHOT' WHERE id=$1",[one.product]);await legacy(db);}return result;}) as typeof c.query;try{return await fn(c);}finally{c.query=original;}})});
 const result=await new SyncFailureReportsService(wrapper).export({selection:{mode:'all-failed'},format:'csv'},actor);assert.equal(interleaved,true);assert.equal(result.rows,1);assert.equal(result.counts.UNKNOWN,1);assert.equal(result.counts.FAILED,0);assert.ok('csv'in result);if('csv'in result){assert.ok(result.csv.includes(one.id));assert.equal(result.csv.includes('AFTER-MANAGED-SNAPSHOT'),false);}const fresh=await new SyncFailureReportsService(db).list(actor);assert.equal(fresh.total,1);assert.equal(fresh.items[0].kind,'publish');
}));

test('cross-source duplicate IDs refuse an ambiguous report without modifying either job',{skip:!enabled},()=>isolated(async(db,reports,actor)=>{
 const id=randomUUID();await legacy(db,'failed',id);await managed(db,actor,'unknown',settings.companyId,id);const before=await snapshot(db);await assert.rejects(reports.list(actor),ConflictException);await assert.rejects(reports.export({selection:{mode:'selected',jobIds:[id]},format:'csv'},actor),ConflictException);assert.deepEqual(await snapshot(db),before);
}));

test('combined 10,001 job limit is exact and a selected mixed subset still exports',{skip:!enabled},()=>isolated(async(db,reports,actor)=>{
 const one=await managed(db,actor);await db.query("INSERT INTO managed_channel_jobs(id,product_id,revision,status) SELECT gen_random_uuid(),$1,g,'failed' FROM generate_series(2,5000) g",[one.product]);await db.query("INSERT INTO sync_jobs(id,kind,target_version,status) SELECT gen_random_uuid(),'publish',1,'failed' FROM generate_series(1,5001)");const old=(await db.query('SELECT id FROM sync_jobs LIMIT 1')).rows[0].id;
 const list=await reports.list(actor);assert.equal(list.total,10001);assert.equal(list.items.length,300);assert.equal(list.hasMore,true);await assert.rejects(reports.export({selection:{mode:'all-failed'},format:'csv'},actor),BadRequestException);const selected=await reports.export({selection:{mode:'selected',jobIds:[one.id,old]},format:'xlsx'},actor);assert.equal(selected.rows,2);assert.equal(selected.counts.FAILED,2);
}));

test('mode off preserves legacy report output and never queries the managed queue',{skip:!enabled},()=>isolated(async(db,_reports,actor)=>{
 const one=await managed(db,actor),old=await legacy(db);const previous=process.env.INVENTORY_MANAGED_CHANNELS_MODE;process.env.INVENTORY_MANAGED_CHANNELS_MODE='';
 try{let managedQuery=false;const wrapper=Object.create(db) as Db;Object.defineProperty(wrapper,'tx',{value:async<T>(fn:(c:Tx)=>Promise<T>)=>db.tx(async c=>{const original=c.query.bind(c);c.query=(async(text:string,values:unknown[])=>{if(text.includes('managed_channel_jobs')||text.includes('managed_products'))managedQuery=true;return original(text,values);}) as typeof c.query;try{return await fn(c);}finally{c.query=original;}})});const reports=new SyncFailureReportsService(wrapper),list=await reports.list(actor);assert.equal(list.total,1);assert.equal(list.items[0].id,old);const selected=await reports.export({selection:{mode:'all-failed'},format:'csv'},actor);assert.equal(selected.rows,1);assert.equal(selected.rowUnit,'sync_job');assert.equal(selected.source,'stored_queue_snapshot');assert.equal(managedQuery,false);assert.ok('csv'in selected);if('csv'in selected)assert.equal(selected.csv.includes(one.id),false);
 }finally{process.env.INVENTORY_MANAGED_CHANNELS_MODE=previous;}
}));
