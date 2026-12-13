import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {codeRoot,inside,version,atomicJson} from './profile.mjs';
const sourceCommit=execFileSync('git',['rev-parse','HEAD'],{cwd:codeRoot,encoding:'utf8'}).trim();
const tracked=execFileSync('git',['ls-files','-z'],{cwd:codeRoot,encoding:'utf8'}).split('\0').filter(Boolean);
const files=new Set(tracked);
async function walk(dir){for(const item of await fs.readdir(dir,{withFileTypes:true})){if(item.isSymbolicLink())throw new Error('LINKED_RELEASE_ARTIFACT');const file=path.join(dir,item.name),relative=path.relative(codeRoot,file).split(path.sep).join('/');if(/\/.next\/(?:cache|diagnostics)\//.test(relative)||/\/.next\/trace(?:-|$)/.test(relative))continue;if(item.isDirectory())await walk(file);else if(item.isFile())files.add(relative);}}
for(const relative of ['dist','apps/api/dist','apps/console/.next'])await walk(path.join(codeRoot,relative));
const artifacts=[];
for(const relative of [...files].sort()){
 const file=path.resolve(codeRoot,relative);if(!inside(codeRoot,file)||relative.startsWith('.local/')||relative.includes('/node_modules/'))throw new Error('RELEASE_PATH_REJECTED');
 const bytes=await fs.readFile(file);artifacts.push({path:relative,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});
}
const release={format:'zn-inventory-local-release-v1',version,sourceBase:'75e253253ba85897bb51cabab035956a89714add',previousCandidateCommit:'3a379e359c9bddcb59c3fbb4ca283c21948564e2',sourceCommit,notEquivalentToUnpublished149:true,createdAt:new Date().toISOString(),node:process.version,platform:process.platform,architecture:process.arch,closedPreview:true,artifacts};
await atomicJson(path.join(codeRoot,'RELEASE.json'),release);console.log(JSON.stringify({version,sourceCommit,files:artifacts.length,bytes:artifacts.reduce((n,v)=>n+v.bytes,0),releaseSha256:createHash('sha256').update(await fs.readFile(path.join(codeRoot,'RELEASE.json'))).digest('hex')}));
