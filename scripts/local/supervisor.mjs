import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { createHash,randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawn,fork } from 'node:child_process';
import { loadProfile,cleanEnvironment,apiEnvironment,watchStop,codeRoot,inside,version,atomicJson } from './profile.mjs';
import {waitForOwnedDatabase,DatabaseStartupPending} from './database-startup.mjs';

const profile=await loadProfile(process.argv[2]),runId=randomUUID(),children=[];
const leaseFile=path.join(profile.runtimeDirectory,'lease.json'),lockFile=path.join(profile.runtimeDirectory,'supervisor.lock');
await fs.mkdir(profile.runtimeDirectory,{recursive:true,mode:0o700});
const lease={format:'zn-owned-runtime-v1',profileId:profile.id,runId,supervisorPid:process.pid,startedAt:new Date().toISOString(),version,state:'starting',children:[],urls:{console:`${profile.https?'https':'http'}://localhost:${profile.ports.console}`,store:`${profile.https?'https':'http'}://localhost:${profile.ports.store}/magaza`},databaseLeftRunning:false};
let lock,stopping=false,ownsLease=false,saveQueue=Promise.resolve();
function save(){if(!ownsLease)return Promise.resolve();const snapshot=JSON.parse(JSON.stringify(lease));saveQueue=saveQueue.then(()=>atomicJson(leaseFile,snapshot));return saveQueue;}
async function freePort(port){await new Promise((done,fail)=>{const server=net.createServer();server.once('error',()=>fail(new Error('LOCAL_PORT_OCCUPIED_'+port)));server.listen(port,'127.0.0.1',()=>server.close(done));});}
async function pgTool(name,args,allowFailure=false){
 const log=await fs.open(path.join(profile.runtimeDirectory,`pg-${name}-${Date.now()}.log`),'wx',0o600);
 try{return await new Promise((done,fail)=>{const child=spawn(path.join(profile.database.pgBin,name+'.exe'),args,{windowsHide:true,env:cleanEnvironment(),stdio:['ignore',log.fd,log.fd]});child.once('error',()=>fail(new Error('LOCAL_PG_TOOL_UNAVAILABLE')));child.once('close',code=>code===0||allowFailure?done(code):fail(new Error('LOCAL_PG_TOOL_FAILED_'+name)));});}finally{await log.close();}
}
async function verifyRelease(){
 if(profile.ephemeralTest===true)return;
 const release=JSON.parse(await fs.readFile(path.join(codeRoot,'RELEASE.json'),'utf8'));
 if(release.version!==version||release.sourceBase!=='75e253253ba85897bb51cabab035956a89714add'||!Array.isArray(release.artifacts))throw new Error('RELEASE_IDENTITY_MISMATCH');
 for(const entry of release.artifacts){const file=path.resolve(codeRoot,entry.path);if(!inside(codeRoot,file)||!['string'].includes(typeof entry.sha256))throw new Error('RELEASE_PATH_INVALID');const bytes=await fs.readFile(file);if(bytes.length!==entry.bytes||createHash('sha256').update(bytes).digest('hex')!==entry.sha256)throw new Error('RELEASE_ARTIFACT_CHANGED');}
}
async function ensureDatabase(){
 lease.phase='database';await save();
 const require=createRequire(path.join(codeRoot,'apps/api/package.json')),pg=require('pg'),environment=await apiEnvironment(profile);
 const identity=await waitForOwnedDatabase({
  status:()=>pgTool('pg_ctl',['-D',profile.database.dataDirectory,'status'],true),
  start:async()=>{await freePort(profile.database.port);return pgTool('pg_ctl',['-D',profile.database.dataDirectory,'-l',path.join(profile.runtimeDirectory,'postgres.log'),'-o',`-h 127.0.0.1 -p ${profile.database.port}`,'-w','-t','180','start'],true);},
  owned:async()=>{let lines;try{lines=(await fs.readFile(path.join(profile.database.dataDirectory,'postmaster.pid'),'utf8')).split(/\r?\n/);}catch(error){if(error.code==='ENOENT')return null;throw error;}
   const pid=Number(lines[0]);if(!Number.isSafeInteger(pid)||pid<1||path.resolve(lines[1])!==path.resolve(profile.database.dataDirectory)||Number(lines[3])!==profile.database.port)throw new Error('OWNED_DATABASE_PID_FILE_MISMATCH');
   try{process.kill(pid,0);}catch(error){if(error.code==='ESRCH')return null;throw new Error('OWNED_DATABASE_PROCESS_UNCONFIRMED');}return {pid};},
  ready:async()=>{const client=new pg.Client({connectionString:environment.DATABASE_URL,connectionTimeoutMillis:1000});try{await client.connect();const value=(await client.query('SELECT current_database() AS name,current_setting(\'data_directory\') AS directory,inet_server_port() AS port')).rows[0];if(value.name!==profile.database.name||path.resolve(value.directory)!==path.resolve(profile.database.dataDirectory)||value.port!==profile.database.port)throw new Error('WRONG_DATABASE');return true;}
   catch(error){if(['57P03','57P02','ECONNREFUSED','ETIMEDOUT'].includes(error.code)||error.message==='Connection terminated due to connection timeout')return false;throw new Error('LOCAL_DATABASE_IDENTITY_CHECK_FAILED');}finally{await client.end().catch(()=>{});}}
 });
 lease.databasePid=identity.pid;lease.databaseIdentityVerified=true;lease.databaseLeftRunning=true;await save();
}
async function startChild(kind){
 lease.phase=kind;await save();
 const out=await fs.open(path.join(profile.runtimeDirectory,kind+'.out.log'),'a',0o600),err=await fs.open(path.join(profile.runtimeDirectory,kind+'.err.log'),'a',0o600);
 const script=path.join(codeRoot,'scripts/local',kind==='api'?'api-child.mjs':'web.mjs');
 const child=fork(script,[profile.file,runId,...(kind==='api'?[]:[kind])],{cwd:codeRoot,windowsHide:true,env:cleanEnvironment(),stdio:['ignore',out.fd,err.fd,'ipc']});
 const record={kind,pid:child.pid,closed:false,exitCode:null};children.push({child,record});lease.children.push(record);await save();
 child.once('close',code=>{record.closed=true;record.exitCode=code;void out.close();void err.close();void save();if(!stopping&&lease.state==='ready'){lease.state='degraded';void save();}});
 await new Promise((done,fail)=>{const timer=setTimeout(()=>fail(new Error('LOCAL_CHILD_READY_TIMEOUT_'+kind)),90000);const close=()=>{clearTimeout(timer);fail(new Error('LOCAL_CHILD_EXITED_'+kind));};child.once('close',close);child.once('error',()=>{clearTimeout(timer);fail(new Error('LOCAL_CHILD_SPAWN_FAILED_'+kind));});child.on('message',message=>{if(message?.type==='ready'&&message.kind===kind&&message.profileId===profile.id){clearTimeout(timer);child.removeListener('close',close);done();}});});
}
async function stop(){
 if(stopping)return;stopping=true;lease.state='stopping';await save();
 for(const {child,record} of children)if(!record.closed&&child.connected)child.send({action:'stop',runId});
 const deadline=Date.now()+60000;while(children.some(x=>!x.record.closed)&&Date.now()<deadline)await new Promise(done=>setTimeout(done,250));
 if(children.some(x=>!x.record.closed)){lease.state='stop-unconfirmed';await save();return;}
 lease.state='stopped';lease.stoppedAt=new Date().toISOString();await save();await lock?.close();lock=undefined;await fs.unlink(lockFile).catch(()=>{});process.exit(0);
}
try{
 await verifyRelease();
 try{lock=await fs.open(lockFile,'wx',0o600);ownsLease=true;await lock.writeFile(JSON.stringify({profileId:profile.id,runId,pid:process.pid}));}
 catch{throw new Error('LOCAL_RUNTIME_ALREADY_REGISTERED');}
 for(const port of Object.values(profile.ports))await freePort(port);
 await save();await ensureDatabase();
 await startChild('api');await startChild('console');await startChild('store');
 lease.state='ready';delete lease.phase;await save();watchStop(profile,runId,stop);
 console.log(JSON.stringify({state:'ready',profileId:profile.id,version,urls:lease.urls}));
}catch(error){if(error instanceof DatabaseStartupPending&&children.length===0){lease.state='database-pending';lease.databasePid=error.pid;lease.databaseLeftRunning=true;await save();await lock?.close();lock=undefined;await fs.unlink(lockFile).catch(()=>{});console.log(JSON.stringify({state:'database-pending',profileId:profile.id,databaseLeftRunning:true}));}
 else{stopping=true;lease.state='failed-stopping';lease.failure=error instanceof Error?error.message:'LOCAL_START_FAILED';await save().catch(()=>{});for(const {child}of children)if(child.connected)child.send({action:'stop',runId});const deadline=Date.now()+60000;while(children.some(x=>!x.record.closed)&&Date.now()<deadline)await new Promise(done=>setTimeout(done,250));lease.state=children.some(x=>!x.record.closed)?'failure-unconfirmed':'failed';await save().catch(()=>{});if(lock&&lease.state==='failed'){await lock.close();await fs.unlink(lockFile).catch(()=>{});}console.error('LOCAL_START_FAILED',lease.failure);process.exitCode=1;}}
