import fs from 'node:fs/promises';
import path from 'node:path';
export async function acquireAcceptanceLock(root,runId){
 const lock=path.join(root,'.local','acceptance.lock.json');await fs.mkdir(path.dirname(lock),{recursive:true});
 let handle;try{handle=await fs.open(lock,'wx');}catch(error){if(error.code==='EEXIST')throw new Error('An acceptance lock already exists; verify its owner has finished before removing a stale lock. No test or build was started.');throw error;}
 const record=JSON.stringify({pid:process.pid,runId,startedAt:new Date().toISOString()});
 try{await handle.writeFile(record);await handle.sync();}finally{await handle.close();}
 return async()=>{const current=await fs.readFile(lock,'utf8');if(current!==record)throw new Error('Acceptance lock ownership changed; foreign lock preserved.');await fs.unlink(lock);};
}
