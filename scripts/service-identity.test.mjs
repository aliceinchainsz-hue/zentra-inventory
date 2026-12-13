import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {assertServiceIdentity,assertBundleApiTarget} from './service-identity.mjs';
test('HTTP success is insufficient: app, run, API target, source digest and test DB scope must match',()=>{
 const expected={app:'zentra-store',runId:'this-run',apiBase:'http://127.0.0.1:4101/api',sourceDigest:'snapshot'};
 assert.doesNotThrow(()=>assertServiceIdentity({...expected,extra:true},expected));
 for(const field of Object.keys(expected))assert.throws(()=>assertServiceIdentity({...expected,[field]:'other'},expected));
 for(const value of [null,[],{},'ok'])assert.throws(()=>assertServiceIdentity(value,expected));
 const api={app:'zentra-api',acceptanceRunId:'this-run',databaseScope:'isolated-test',paymentMode:'test',ok:true};
 assert.throws(()=>assertServiceIdentity({...api,databaseScope:'non-test'},api));assert.throws(()=>assertServiceIdentity({...api,paymentMode:'live'},api));
});
test('stale or wrongly targeted frontend bundles cannot be labeled as the new API build',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'zentra-bundle-'));
 try{await fs.writeFile(path.join(root,'app.js'),'const api="http://127.0.0.1:4100/api"');await assert.rejects(()=>assertBundleApiTarget(root,'http://127.0.0.1:4101/api'),/selected isolated API/);await fs.writeFile(path.join(root,'app.js'),'const api="http://127.0.0.1:4101/api"');await assertBundleApiTarget(root,'http://127.0.0.1:4101/api');}
 finally{assert.equal(path.dirname(root),path.resolve(os.tmpdir()));assert.ok(path.basename(root).startsWith('zentra-bundle-'));await fs.rm(root,{recursive:true});}
});
