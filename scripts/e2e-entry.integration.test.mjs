import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const project=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
async function cli(kind,port,temporary){
 const consoleMode=kind==='console';
 const cwd=consoleMode?path.join(project,'apps/console'):project;
 const env={...process.env,ZENTRA_ACCEPTANCE_MANAGED:'false',ZENTRA_E2E_STORE_PORT:String(port),ZENTRA_E2E_CONSOLE_PORT:String(port),ZENTRA_REAL_API_URL:process.env.NEXT_PUBLIC_API_URL||'http://127.0.0.1:4100/api'};
 const args=['node_modules/@playwright/test/cli.js','test',consoleMode?'tests/e2e/console.spec.ts':'tests/commerce.spec.ts','--grep',consoleMode?'Oturum açılır':'store outage and mobile','--reporter=line','--output',path.join(temporary,kind)];
 if(!consoleMode)args.push('--project=chromium');
 const child=spawn(process.execPath,args,{cwd,env,windowsHide:true,stdio:['ignore','pipe','pipe']});let output='';
 child.stdout.on('data',value=>output+=value);child.stderr.on('data',value=>output+=value);
 const [code]=await once(child,'close');return{code,output};
}
test('both standalone entries reject an occupied port and leave its owner responding',{timeout:45000},async()=>{
 const temporary=await fs.mkdtemp(path.join(os.tmpdir(),'zentra-e2e-entry-'));
 const server=createServer((_request,response)=>{response.end('foreign listener');});server.listen(0,'127.0.0.1');await once(server,'listening');const port=server.address().port;
 try{for(const kind of ['store','console']){const result=await cli(kind,port,temporary);assert.notEqual(result.code,0,result.output);assert.match(result.output,/already used|port.*in use/i);assert.equal(await(await fetch(`http://127.0.0.1:${port}`)).text(),'foreign listener');}}
 finally{await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));assert.equal(path.dirname(temporary),path.resolve(os.tmpdir()));assert.ok(path.basename(temporary).startsWith('zentra-e2e-entry-'));}
});
test('standalone console launches its own preview on a custom port',{timeout:60000},async()=>{
 const temporary=await fs.mkdtemp(path.join(os.tmpdir(),'zentra-e2e-entry-'));
 const server=createServer();server.listen(0,'127.0.0.1');await once(server,'listening');const port=server.address().port;await new Promise(resolve=>server.close(resolve));
 try{const result=await cli('console',port,temporary);assert.equal(result.code,0,result.output);assert.match(result.output,/1 passed/);}
 finally{assert.equal(path.dirname(temporary),path.resolve(os.tmpdir()));assert.ok(path.basename(temporary).startsWith('zentra-e2e-entry-'));}
});
