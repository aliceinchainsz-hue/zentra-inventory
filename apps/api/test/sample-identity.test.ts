import test from 'node:test';
import assert from 'node:assert/strict';
import type { Db } from '../src/db.js';
import { sampleServiceIdentity } from '../src/sample-identity.js';

const environmentId='10000000-0000-4000-8000-000000000001',buildRunId='20000000-0000-4000-8000-000000000002',sourceDigest='a'.repeat(64);
async function withEnvironment(values: Record<string,string|undefined>, run:()=>Promise<void>){
 const keys=['ZENTRA_SAMPLE_ENVIRONMENT_ID','ZENTRA_SAMPLE_BUILD_RUN_ID','ZENTRA_SAMPLE_SOURCE_DIGEST'];
 const before=keys.map(key=>process.env[key]);
 try{for(const key of keys){if(values[key]===undefined)delete process.env[key];else process.env[key]=values[key];}await run();}
 finally{keys.forEach((key,index)=>{if(before[index]===undefined)delete process.env[key];else process.env[key]=before[index];});}
}
const validEnvironment={ZENTRA_SAMPLE_ENVIRONMENT_ID:environmentId,ZENTRA_SAMPLE_BUILD_RUN_ID:buildRunId,ZENTRA_SAMPLE_SOURCE_DIGEST:sourceDigest};

test('ordinary and acceptance databases cannot become synthetic through inherited environment labels',async()=>{
 const db={query(){throw new Error('Non-sample databases must not inspect or require a sample marker.');}} as unknown as Db;
 await withEnvironment({},async()=>{assert.deepEqual(await sampleServiceIdentity(db,'zentra','test'),{});});
 await withEnvironment(validEnvironment,async()=>{
  for(const name of ['zentra','zentra_test_123','other'])assert.equal((await sampleServiceIdentity(db,name,'test')).databaseScope,'non-sample');
  assert.equal((await sampleServiceIdentity(db,'zentra_synthetic_preview_v1','live')).databaseScope,'non-sample');
 });
});

test('missing or incomplete synthetic ownership cannot report a ready sample API',async()=>{
 await withEnvironment(validEnvironment,async()=>{
  const absent={async query(){return{rows:[{marker:null}]};}} as unknown as Db;
  assert.equal((await sampleServiceIdentity(absent,'zentra_synthetic_preview_v1','test')).databaseScope,'non-sample');
  const incomplete={async query(sql:string){return{rows:[sql.includes('to_regclass')?{marker:'zentra_synthetic_environment'}:{count:0}]};}} as unknown as Db;
  assert.equal((await sampleServiceIdentity(incomplete,'zentra_synthetic_preview_v1','test')).databaseScope,'non-sample');
 });
});

test('sample API identity requires the exact ready marker for its configured environment',async()=>{
 await withEnvironment(validEnvironment,async()=>{
  const calls:Array<{sql:string;values:unknown}> = [];
  const owned={async query(sql:string,values:unknown){calls.push({sql,values});return{rows:[sql.includes('to_regclass')?{marker:'zentra_synthetic_environment'}:{count:1}]};}} as unknown as Db;
  assert.deepEqual(await sampleServiceIdentity(owned,'zentra_synthetic_preview_v1','test'),{sampleEnvironmentId:environmentId,sampleBuildRunId:buildRunId,sourceDigest,databaseScope:'isolated-synthetic'});
  assert.equal(calls.length,2);assert.deepEqual(calls[1].values,[environmentId]);
  assert.match(calls[1].sql,/seed_status='ready'/);assert.match(calls[1].sql,/scope='isolated-synthetic'/);
 });
});
