import path from 'node:path';
import {spawn} from 'node:child_process';
import {loadProfile,apiEnvironment,codeRoot} from './profile.mjs';
const profile=await loadProfile(process.argv[2]),name=process.argv[3];if(!/^nhinv_restore_[a-f0-9]{16}$/.test(name))throw new Error('RESTORED_DATABASE_NAME_REJECTED');
const environment=await apiEnvironment({...profile,database:{...profile.database,name}});
await new Promise((done,fail)=>{const child=spawn(process.execPath,[path.join(codeRoot,'apps/api/dist/migrate.js')],{windowsHide:true,cwd:codeRoot,env:environment,stdio:['ignore','inherit','inherit']});child.once('error',()=>fail(new Error('RESTORE_MIGRATION_UNAVAILABLE')));child.once('close',code=>code===0?done():fail(new Error('RESTORE_MIGRATION_FAILED')));});
