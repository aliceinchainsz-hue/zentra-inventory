import test from 'node:test';import assert from 'node:assert/strict';import {mkdtemp,mkdir,writeFile,symlink,rm,realpath} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join,resolve,basename} from 'node:path';
import {imageRoot,readCompanyImage} from '../src/company-files.js';import {ZENTRA_COMPANY_ID} from '../src/company-boundary.js';
const other='b87089dd-4fcb-4f22-9795-a1caf3f1447b';
// readCompanyImage rejects a root whose realpath differs from the given path (links, junctions, aliases).
// Windows runners expose TEMP as an 8.3 short path (RUNNER~1) that realpath expands, so fixtures start
// from the canonical temporary directory.
const tempRoot=async(prefix:string)=>realpath(await mkdtemp(join(await realpath(tmpdir()),prefix)));
test('company roots never fall back to another firm and reject traversal, aliases and linked files',async()=>{
 const base=await tempRoot('zentra-company-files-');const a=imageRoot(ZENTRA_COMPANY_ID,base,''),b=imageRoot(other,base,'');
 try{await mkdir(a,{recursive:true});await mkdir(b,{recursive:true});await writeFile(join(a,'own.png'),'synthetic-A');await writeFile(join(b,'own.png'),'synthetic-B');
  assert.equal((await readCompanyImage(a,'own.png')).bytes.toString(),'synthetic-A');assert.equal((await readCompanyImage(b,'own.png')).bytes.toString(),'synthetic-B');
  assert.throws(()=>imageRoot(other,undefined,a),/COMPANY_FILE_UNAVAILABLE/);
  for(const name of ['../own.png','%2e%2e%2fown.png','x/own.png','x\\own.png','.env','x.svg','x.constructor','x..png'])await assert.rejects(readCompanyImage(a,name),/COMPANY_FILE_UNAVAILABLE/);
  await symlink(b,join(base,'linked'),process.platform==='win32'?'junction':'dir');await assert.rejects(readCompanyImage(join(base,'linked'),'own.png'),/COMPANY_FILE_UNAVAILABLE/);
  assert.equal((await readCompanyImage(b,'own.png')).bytes.toString(),'synthetic-B');
 }finally{assert.equal(resolve(base,'..'),await realpath(tmpdir()));assert.ok(basename(base).startsWith('zentra-company-files-'));await rm(base,{recursive:true,force:true});}
});
test('file symbolic links cannot cross company boundaries',async t=>{
 const base=await tempRoot('zentra-company-file-link-'),a=imageRoot(ZENTRA_COMPANY_ID,base,''),b=imageRoot(other,base,'');
 try{await mkdir(a,{recursive:true});await mkdir(b,{recursive:true});await writeFile(join(b,'own.png'),'synthetic-B');
  try{await symlink(join(b,'own.png'),join(a,'foreign.png'),'file');}catch(error){if(process.platform==='win32'&&(error as NodeJS.ErrnoException).code==='EPERM'){t.skip('Windows file symlink privilege unavailable; directory junction rejection covered separately.');return;}throw error;}
  await assert.rejects(readCompanyImage(a,'foreign.png'),/COMPANY_FILE_UNAVAILABLE/);
 }finally{assert.equal(resolve(base,'..'),await realpath(tmpdir()));assert.ok(basename(base).startsWith('zentra-company-file-link-'));await rm(base,{recursive:true,force:true});}
});
