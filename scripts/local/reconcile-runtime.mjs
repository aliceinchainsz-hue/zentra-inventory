import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import assert from 'node:assert/strict';
import {loadProfile,atomicJson} from './profile.mjs';
const profile=await loadProfile(process.argv[2]),lockFile=path.join(profile.runtimeDirectory,'supervisor.lock'),leaseFile=path.join(profile.runtimeDirectory,'lease.json');
let lockBytes;try{lockBytes=await fs.readFile(lockFile);}catch(error){if(error.code==='ENOENT'){console.log(JSON.stringify({state:'unlocked'}));process.exit(0);}throw error;}
assert.ok(lockBytes.length<8192);const lock=JSON.parse(lockBytes),lease=JSON.parse(await fs.readFile(leaseFile,'utf8'));
assert.equal(lock.profileId,profile.id);assert.equal(lease.profileId,profile.id);assert.equal(lock.runId,lease.runId);assert.equal(lock.pid,lease.supervisorPid);
function absent(pid){assert.ok(Number.isSafeInteger(pid)&&pid>0);try{process.kill(pid,0);return false;}catch(error){if(error.code==='ESRCH')return true;throw new Error('OWNED_PID_STATE_UNCONFIRMED');}}
if(!absent(lock.pid)){console.log(JSON.stringify({state:'active',runId:lock.runId}));process.exit(0);}
for(const child of lease.children??[])assert.ok(absent(child.pid),'A former child PID still exists; no forced cleanup');
for(const port of Object.values(profile.ports))await new Promise((done,fail)=>{const s=net.createServer();s.once('error',()=>fail(new Error('FORMER_RUNTIME_PORT_STILL_USED')));s.listen(port,'127.0.0.1',()=>s.close(done));});
const history=path.join(profile.runtimeDirectory,'reconciled-'+lock.runId+'.json');await fs.writeFile(history,JSON.stringify({lock,previousLease:lease,verifiedAllRecordedPidsAbsent:true,verifiedServicePortsFree:true,reconciledAt:new Date().toISOString()},null,2),{flag:'wx',mode:0o600});
assert.deepEqual(await fs.readFile(lockFile),lockBytes);lease.state='stopped';lease.reconciledWithoutTermination=true;lease.stoppedAt=new Date().toISOString();await atomicJson(leaseFile,lease);await fs.unlink(lockFile);console.log(JSON.stringify({state:'reconciled',forcedTerminations:0}));
