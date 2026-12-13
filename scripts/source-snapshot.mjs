import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

const inputTrees=['src','public','packages/publication-contract','tests','scripts','apps/api/src','apps/api/test','apps/api/migrations','apps/console/app','apps/console/lib','apps/console/tests'];
const configDirs=['','apps/api','apps/console'];
const generatedDirs=new Set(['node_modules','.local','.next','.next-acceptance','.acceptance','evidence','test-results','.git']);
const configFile=name=>/^(package(?:-lock)?\.json|.*config.*\.(?:ts|js|mjs|json)|index\.html)$/.test(name);
export async function snapshotSources(root) {
  const files=new Set();
  async function visit(relative,recursive){
    let entries;try{entries=await fs.readdir(path.join(root,relative),{withFileTypes:true});}catch(error){if(error.code==='ENOENT')return;throw error;}
    for(const entry of entries){
      if(entry.name.startsWith('.env')||generatedDirs.has(entry.name))continue;
      const file=path.join(relative,entry.name);
      if(entry.isSymbolicLink())throw new Error(`Source snapshot cannot follow a linked input: ${file}`);
      if(entry.isDirectory()){if(recursive)await visit(file,true);}
      else if(entry.isFile()&&(recursive||configFile(entry.name)))files.add(file.split(path.sep).join('/'));
    }
  }
  for(const tree of inputTrees)await visit(tree,true);
  for(const dir of configDirs)await visit(dir,false);
  const hashes={};for(const file of [...files].sort())hashes[file]=createHash('sha256').update(await fs.readFile(path.join(root,file))).digest('hex');
  return {files:hashes,digest:createHash('sha256').update(JSON.stringify(hashes)).digest('hex'),fileCount:files.size};
}
