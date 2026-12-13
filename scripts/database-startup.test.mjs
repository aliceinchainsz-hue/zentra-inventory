import test from 'node:test';
import assert from 'node:assert/strict';
import {waitForOwnedDatabase,DatabaseStartupPending} from './local/database-startup.mjs';
function fixture({existing=false,readyAt=57000,startDuration=45000,alive=true}={}){
 let clock=0,starts=0,probes=0;
 return {input:{status:async()=>existing?0:3,start:async()=>{starts++;clock+=startDuration;return 1;},owned:async()=>alive?{pid:123}:null,ready:async()=>{probes++;return clock>=readyAt;},now:()=>clock,wait:async ms=>{clock+=ms;}},facts:()=>({clock,starts,probes})};
}
test('a healthy 57-second recovery survives a 45-second pg_ctl timeout with one start',async()=>{const f=fixture();assert.deepEqual(await waitForOwnedDatabase(f.input),{pid:123});assert.equal(f.facts().clock,57000);assert.equal(f.facts().starts,1);});
test('joining an already recovering owned postmaster never starts it again',async()=>{const f=fixture({existing:true});await waitForOwnedDatabase(f.input);assert.equal(f.facts().clock,57000);assert.equal(f.facts().starts,0);});
test('a failed start without an owned live postmaster fails without retry',async()=>{const f=fixture({alive:false,startDuration:1});await assert.rejects(waitForOwnedDatabase(f.input),/LOCAL_DATABASE_START_FAILED/);assert.equal(f.facts().starts,1);assert.equal(f.facts().probes,0);});
test('an owned recovery still running at the deadline is pending and is never stopped',async()=>{const f=fixture({readyAt:200000});await assert.rejects(waitForOwnedDatabase(f.input),e=>e instanceof DatabaseStartupPending&&e.pid===123);assert.equal(f.facts().clock,180000);assert.equal(f.facts().starts,1);});
test('the original deadline includes pg_ctl waiting instead of starting a new budget',async()=>{const f=fixture({startDuration:179500,readyAt:181000});await assert.rejects(waitForOwnedDatabase(f.input),DatabaseStartupPending);assert.equal(f.facts().clock,180000);});
test('ownership mismatch is not converted into progress or another start',async()=>{const f=fixture();f.input.owned=async()=>{throw new Error('OWNED_DATABASE_PID_FILE_MISMATCH');};await assert.rejects(waitForOwnedDatabase(f.input),/OWNED_DATABASE_PID_FILE_MISMATCH/);assert.equal(f.facts().probes,0);assert.equal(f.facts().starts,1);});
test('non-recovery credential and identity failures are not hidden by waiting',async()=>{const f=fixture({existing:true});f.input.ready=async()=>{throw new Error('LOCAL_DATABASE_IDENTITY_CHECK_FAILED');};await assert.rejects(waitForOwnedDatabase(f.input),/LOCAL_DATABASE_IDENTITY_CHECK_FAILED/);assert.equal(f.facts().clock,0);assert.equal(f.facts().starts,0);});
test('ready owned postmaster completes without spawning or delay',async()=>{const f=fixture({existing:true,readyAt:0});await waitForOwnedDatabase(f.input);assert.equal(f.facts().clock,0);assert.equal(f.facts().starts,0);});
