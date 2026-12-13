import fs from 'node:fs/promises';
import path from 'node:path';

export function assertServiceIdentity(actual,expected){
 if(!actual||typeof actual!=='object'||Array.isArray(actual))throw new Error('Service identity is missing or malformed.');
 for(const [field,value]of Object.entries(expected))if(actual[field]!==value)throw new Error(`Service identity mismatch: ${field}`);
}
export async function assertBundleApiTarget(directory,apiBase){
 let found=false;
 async function visit(dir){for(const entry of await fs.readdir(dir,{withFileTypes:true})){const file=path.join(dir,entry.name);if(entry.isDirectory())await visit(file);else if(entry.isFile()&&entry.name.endsWith('.js')&&(await fs.readFile(file,'utf8')).includes(apiBase))found=true;}}
 await visit(directory);
 if(!found)throw new Error('Frontend bundle does not contain the selected isolated API target.');
}
