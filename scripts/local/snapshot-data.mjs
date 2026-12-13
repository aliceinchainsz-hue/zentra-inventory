import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
const root=path.resolve(process.argv[2]),files=[];
async function walk(dir){for(const item of await fs.readdir(dir,{withFileTypes:true})){const file=path.join(dir,item.name);if(item.isSymbolicLink())throw new Error('DATA_LINK_REJECTED');if(item.isDirectory())await walk(file);else if(item.isFile())files.push(path.relative(root,file).split(path.sep).join('/'));else throw new Error('NON_REGULAR_DATA_FILE');}}
await walk(root);files.sort();const aggregate=createHash('sha256');let total=0;
for(const relative of files){const file=path.join(root,relative),stat=await fs.stat(file),hash=createHash('sha256');for await(const bytes of createReadStream(file))hash.update(bytes);total+=stat.size;aggregate.update(relative+'\0'+stat.size+'\0'+hash.digest('hex')+'\n');}
console.log(JSON.stringify({files:files.length,bytes:total,sha256:aggregate.digest('hex')}));
