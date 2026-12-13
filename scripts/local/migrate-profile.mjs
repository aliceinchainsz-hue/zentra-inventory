import path from 'node:path';
import { spawn } from 'node:child_process';
import { loadProfile,apiEnvironment,codeRoot } from './profile.mjs';
const profile=await loadProfile(process.argv[2]);
const env=await apiEnvironment(profile);
await new Promise((resolve,reject)=>{const child=spawn(process.execPath,[path.join(codeRoot,'apps/api/dist/migrate.js')],{cwd:codeRoot,windowsHide:true,env,stdio:['ignore','inherit','inherit']});child.once('error',reject);child.once('close',code=>code===0?resolve():reject(new Error('PROFILE_MIGRATION_FAILED')));});
