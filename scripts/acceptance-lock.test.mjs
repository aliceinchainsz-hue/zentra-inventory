import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {acquireAcceptanceLock} from './acceptance-lock.mjs';
test('only one acceptance run owns shared state; a changed lock is never removed',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'zentra-lock-'));
 try{
  const release=await acquireAcceptanceLock(root,'first');await assert.rejects(()=>acquireAcceptanceLock(root,'second'),/already exists/);await release();
  const releaseNext=await acquireAcceptanceLock(root,'second');const lock=path.join(root,'.local/acceptance.lock.json');await fs.writeFile(lock,'foreign-owner');await assert.rejects(releaseNext,/ownership changed/);assert.equal(await fs.readFile(lock,'utf8'),'foreign-owner');
 }finally{assert.equal(path.dirname(root),path.resolve(os.tmpdir()));assert.ok(path.basename(root).startsWith('zentra-lock-'));await fs.rm(root,{recursive:true});}
});
