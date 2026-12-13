import 'reflect-metadata';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Db } from '../src/db.js';
import { DatabaseCredentialVault } from '../src/database-credential-vault.js';
import { CredentialEntryService } from '../src/credential-entry.js';
import { ZENTRA_COMPANY_ID } from '../src/company-boundary.js';
import { syntheticIntegration } from './fixtures/integration-binding.js';
import type { Actor } from '../src/auth.js';
import type { Request } from 'express';
import {mkdtemp,readFile,chmod,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import https from 'node:https';
import {hash} from '../src/db.js';
const enabled=process.env.ZENTRA_INTEGRATION_TEST==='true',db=new Db(),binding={companyId:ZENTRA_COMPANY_ID,sellerId:'123',environment:'stage' as const};
const actor:Actor={id:randomUUID(),email:'vault@example.invalid',name:'Synthetic vault owner',role:'admin'},other:Actor={...actor,id:randomUUID(),email:'other-vault@example.invalid'};
const request={} as Request,key1=Buffer.alloc(32,17),key2=Buffer.alloc(32,18);
const vault=()=>new DatabaseCredentialVault(db,{identity:binding,activeKeyId:'synthetic-v1',keys:new Map([['synthetic-v1',key1]]),verifiedHttps:()=>true});
const payload=(c:{challengeId:string;version:number},apiKey='synthetic-key')=>({...binding,challengeId:c.challengeId,version:c.version,action:'store' as const,apiKey,apiSecret:'synthetic-secret'});
before(async()=>{if(!enabled)return;await syntheticIntegration(db);for(const user of [actor,other])await db.query("INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,'synthetic-no-login','admin')",[user.id,user.email,user.name]);});
after(async()=>{await db.onModuleDestroy();});
test('real PostgreSQL vault stores only encrypted envelope and safe audit; restart recovers with keyring', {skip:!enabled},async()=>{
  const v=vault(),service=new CredentialEntryService(db,v),c=await service.prepare({...binding,version:0},request,actor);
  const receipt=await service.submit(payload(c),request,actor);assert.equal(receipt.version,1);
  const stored=(await db.query('SELECT key_id,nonce,ciphertext,auth_tag FROM integration_secret_vault')).rows[0];assert.equal(stored.nonce.length,12);assert.equal(stored.auth_tag.length,16);assert.equal(stored.ciphertext.includes(Buffer.from('synthetic-key')),false);
  const metadata=JSON.stringify((await db.query('SELECT receipt,intent_mac FROM integration_secret_challenges')).rows);assert.equal(metadata.includes('synthetic-secret'),false);
  const audit=JSON.stringify((await db.query('SELECT detail FROM audit_logs')).rows);assert.equal(audit.includes('synthetic-key'),false);assert.equal(audit.includes('synthetic-secret'),false);
  v.destroy();const restarted=vault();await restarted.withCredentials(actor.id,async secrets=>{assert.equal(secrets.apiKey,'synthetic-key');assert.equal(secrets.apiSecret,'synthetic-secret');});restarted.destroy();
});
test('same challenge duplicate is exactly once, changed secret intent rejected, receipt needs owner actor', {skip:!enabled},async()=>{
  const v=vault(),c=await v.prepare(actor.id,1,'store');const input={...payload(c),actorId:actor.id};
  const [a,b]=await Promise.all([v.submit(input),v.submit(input)]);assert.deepEqual(a,b);
  await assert.rejects(v.submit({...input,apiKey:'changed-synthetic-key'}),/INTENT_CONFLICT/);
  assert.equal(await v.receipt(other.id,c.challengeId),null);assert.deepEqual(await v.receipt(actor.id,c.challengeId),a);assert.equal((await v.status(actor.id)).version,2);v.destroy();
});
test('stale, cancelled, superseded, expired, foreign and wrong-actor requests cannot alter vault', {skip:!enabled},async()=>{
  const v=vault();await assert.rejects(v.prepare(actor.id,1,'store'),/VERSION_CHANGED/);
  let c=await v.prepare(actor.id,2,'store');await v.cancel(actor.id,c.challengeId);await assert.rejects(v.submit({...payload(c),actorId:actor.id}),/EXPIRED/);
  c=await v.prepare(actor.id,2,'store');await v.prepare(actor.id,2,'store');await assert.rejects(v.submit({...payload(c),actorId:actor.id}),/EXPIRED/);
  c=await v.prepare(actor.id,2,'store');await db.query("UPDATE integration_secret_challenges SET expires_at=now()-interval '1 second' WHERE id=$1",[c.challengeId]);await assert.rejects(v.submit({...payload(c),actorId:actor.id}),/EXPIRED/);
  c=await v.prepare(actor.id,2,'store');await assert.rejects(v.submit({...payload(c),actorId:other.id}),/CHALLENGE_INVALID/);
  await assert.rejects(v.submit({...payload(c),companyId:randomUUID(),actorId:actor.id}),/BINDING_INVALID/);assert.equal((await v.status(actor.id)).version,2);v.destroy();
});
test('synthetic provider credential replacement advances version and leaves catalogue/stock/jobs untouched', {skip:!enabled},async()=>{
  const v=vault(),before=(await db.query('SELECT (SELECT count(*) FROM variants)::int AS variants,(SELECT count(*) FROM sync_jobs)::int AS jobs,(SELECT count(*) FROM inventory_movements)::int AS movements')).rows[0];
  const c=await v.prepare(actor.id,2,'store');await v.submit({...payload(c,'replacement-synthetic-key'),actorId:actor.id});await v.withCredentials(actor.id,async s=>{assert.equal(s.apiKey,'replacement-synthetic-key');});
  assert.deepEqual((await db.query('SELECT (SELECT count(*) FROM variants)::int AS variants,(SELECT count(*) FROM sync_jobs)::int AS jobs,(SELECT count(*) FROM inventory_movements)::int AS movements')).rows[0],before);v.destroy();
});
test('master-key rewrap preserves revision and existing receipts, and foreign/wrong key fails closed', {skip:!enabled},async()=>{
  const v=new DatabaseCredentialVault(db,{identity:binding,activeKeyId:'synthetic-v2',keys:new Map([['synthetic-v1',key1],['synthetic-v2',key2]]),verifiedHttps:()=>true});
  assert.deepEqual(await v.rewrap(actor.id),{version:3,keyId:'synthetic-v2'});await v.withCredentials(actor.id,async s=>{assert.equal(s.apiKey,'replacement-synthetic-key');});
  const wrong=vault();await assert.rejects(wrong.withCredentials(actor.id,async()=>{}),/UNAVAILABLE/);wrong.destroy();
  const foreign=new DatabaseCredentialVault(db,{identity:{...binding,sellerId:'456'},activeKeyId:'synthetic-v2',keys:new Map([['synthetic-v2',key2]])});await assert.rejects(foreign.status(actor.id),/firma\/hesap/);foreign.destroy();v.destroy();
});
test('tampering and revision substitution cannot decrypt; original encrypted row restored synthetically', {skip:!enabled},async()=>{
  const v=new DatabaseCredentialVault(db,{identity:binding,activeKeyId:'synthetic-v2',keys:new Map([['synthetic-v2',key2]])});const original=(await db.query('SELECT * FROM integration_secret_vault')).rows[0];
  await db.query('UPDATE integration_secret_vault SET version=version+1');await assert.rejects(v.withCredentials(actor.id,async()=>{}),/ENVELOPE_INVALID/);await db.query('UPDATE integration_secret_vault SET version=$1',[original.version]);
  const corrupted=Buffer.from(original.ciphertext);corrupted[0]^=1;await db.query('UPDATE integration_secret_vault SET ciphertext=$1',[corrupted]);await assert.rejects(v.withCredentials(actor.id,async()=>{}),/ENVELOPE_INVALID/);await db.query('UPDATE integration_secret_vault SET ciphertext=$1',[original.ciphertext]);v.destroy();
});
test('revocation deletes active ciphertext atomically and duplicates cannot repeat; stored operation cannot claim cancelled', {skip:!enabled},async()=>{
  const v=new DatabaseCredentialVault(db,{identity:binding,activeKeyId:'synthetic-v2',keys:new Map([['synthetic-v2',key2]]),verifiedHttps:()=>true}),service=new CredentialEntryService(db,v),c=await service.prepare({...binding,version:3,action:'revoke'},request,actor),input={...binding,challengeId:c.challengeId,version:3,action:'revoke' as const};
  const [a,b]=await Promise.all([service.revoke(input,request,actor),service.revoke(input,request,actor)]);assert.deepEqual(a,b);assert.equal(a.configured,false);assert.equal(a.providerContacted,false);
  assert.equal((await v.cancel(actor.id,c.challengeId)).state,'settled');await assert.rejects(v.withCredentials(actor.id,async()=>{}),/NOT_CONFIGURED/);
  const row=(await db.query('SELECT key_id,nonce,ciphertext,auth_tag,version FROM integration_secret_vault')).rows[0];assert.deepEqual(row,{key_id:null,nonce:null,ciphertext:null,auth_tag:null,version:4});v.destroy();
});
test('role revocation and malformed partial envelope cannot bypass encrypted store boundary', {skip:!enabled},async()=>{
  const v=vault();await db.query("UPDATE users SET role='operator' WHERE id=$1",[actor.id]);await assert.rejects(v.status(actor.id),/ACCESS_DENIED/);await db.query("UPDATE users SET role='admin' WHERE id=$1",[actor.id]);
  await assert.rejects(db.query("UPDATE integration_secret_vault SET nonce=decode('abcd','hex')"),e=>(e as {code:string}).code==='23514');v.destroy();
});
test('actual synthetic HTTPS + PostgreSQL pipeline stores and reconciles encrypted secrets with secure session cookie policy', {skip:!enabled},async()=>{
  const directory=await mkdtemp(join(tmpdir(),'zentra-synthetic-tls-'));let app:Awaited<ReturnType<typeof import('../src/main.js')['bootstrap']>>|undefined;
  const v=new DatabaseCredentialVault(db,{identity:binding,activeKeyId:'synthetic-v2',keys:new Map([['synthetic-v2',key2]])});
  try{
    const certDirectory=process.platform==='win32'?join(directory,'native'):directory;
    if(process.platform==='win32')await promisify(execFile)('pwsh',['-NoProfile','-File',fileURLToPath(new URL('../../../scripts/local/create-synthetic-certificate.ps1',import.meta.url)),'-Directory',certDirectory],{timeout:10_000,maxBuffer:32_768,windowsHide:true});
    else await promisify(execFile)('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',join(certDirectory,'key.pem'),'-out',join(certDirectory,'cert.pem'),'-days','1','-subj','/CN=127.0.0.1','-addext','subjectAltName=IP:127.0.0.1'],{timeout:10_000,maxBuffer:32_768});await chmod(join(certDirectory,'key.pem'),0o600);
    const cert=await readFile(join(certDirectory,'cert.pem')),key=await readFile(join(certDirectory,'key.pem'));
    const token=randomUUID(),csrf=randomUUID();await db.query("INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",[hash(token),actor.id,csrf]);
    const {bootstrap}=await import('../src/main.js');app=await bootstrap(0,{credentialEntryPort:v,httpsOptions:{key,cert}});key.fill(0);
    const base=(await app.getUrl())+'/api/settings/trendyol/credential-entry';assert.ok(base.startsWith('https:'));
    const call=(path:string,body?:unknown)=>new Promise<{status:number;value:Record<string,unknown>;headers:https.IncomingHttpHeaders}>((resolve,reject)=>{
      const req=https.request(base+path,{ca:cert,method:body===undefined?'GET':'POST',headers:{Cookie:'zn_session='+token,'X-CSRF-Token':csrf,'Content-Type':'application/json'}},res=>{const chunks:Buffer[]=[];res.on('data',c=>chunks.push(c));res.on('end',()=>resolve({status:res.statusCode!,value:JSON.parse(Buffer.concat(chunks).toString()),headers:res.headers}));});req.on('error',reject);req.setTimeout(5000,()=>req.destroy(new Error('synthetic TLS timeout')));req.end(body===undefined?undefined:JSON.stringify(body));
    });
    const status=await call('');assert.equal(status.status,200);assert.equal(status.value.available,true);assert.equal(status.value.configured,false);
    const prepared=await call('/prepare',{...binding,version:4,action:'store'});assert.equal(prepared.status,201);
    const sent=await call('/submit',payload(prepared.value as unknown as {challengeId:string;version:number}));assert.equal(sent.status,201);assert.equal(sent.value.configured,true);assert.equal(sent.value.providerContacted,false);assert.equal(sent.headers['cache-control'],'no-store');
    assert.deepEqual((await call('/receipts/'+prepared.value.challengeId)).value,sent.value);
    assert.equal(JSON.stringify(sent.value).includes('synthetic-secret'),false);await v.withCredentials(actor.id,async secrets=>{assert.equal(secrets.apiSecret,'synthetic-secret');});
  }finally{await app?.close();v.destroy();await rm(directory,{recursive:true,force:true});}
});
