// Existing integration files have different endpoint/policy contracts. Give
// every file its own freshly migrated DB instead of sharing mutable fixtures.
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {randomBytes,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {assertBundleApiTarget} from './service-identity.mjs';
import {generatedConfigCanRestore} from './acceptance-checks.mjs';
import {snapshotSources} from './source-snapshot.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),api=path.join(root,'apps/api'),config=JSON.parse(await fs.readFile(process.argv[2],'utf8'));
assert.equal(config.format,'zn-api-suite-targets-v1');assert.ok(path.isAbsolute(config.fixtureRoot));
const apiRequire=createRequire(path.join(api,'package.json')),tsxCli=path.join(path.dirname(apiRequire.resolve('tsx/package.json')),'dist/cli.mjs'),tscCli=path.join(path.dirname(apiRequire.resolve('typescript/package.json')),'bin/tsc');const {Client}=apiRequire('pg'),stamp=Date.now(),logs=path.join(config.fixtureRoot,'api-suite-results-'+stamp);await fs.mkdir(logs,{recursive:false,mode:0o700});
const targets=new Map(),clients=[];const report={format:'zn-api-suite-file-isolation-v1',startedAt:new Date().toISOString(),syntheticOnly:true,executionModel:{fileProcess:'one fresh spawned process per file',database:'one fresh migrated database per file',nodeWorkerIsolation:process.platform==='win32'?'none':'process'},groups:[]};
async function run(label,args,env,cwd=api){const file=path.join(logs,label+'.log'),handle=await fs.open(file,'wx',0o600);try{const code=await new Promise((done,fail)=>{const p=spawn(process.execPath,args,{cwd,windowsHide:true,env,stdio:['ignore',handle.fd,handle.fd]});p.once('error',fail);p.once('close',done);});return {code,text:await fs.readFile(file,'utf8'),file};}finally{await handle.close();}}
async function freePort(excluded=new Set()){for(let i=0;i<20;i++){const server=createServer();await new Promise((done,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',done);});const port=server.address().port;await new Promise((done,fail)=>server.close(error=>error?fail(error):done()));if(!excluded.has(port))return port;}throw Error('Distinct free loopback port unavailable');}
async function closedStoreBuild(label,env,apiPort){
 const build=path.join(logs,label+'-store-build'),apiBase='http://127.0.0.1:'+apiPort+'/api';
 const result=await run(label+'-store-build',[path.join(root,'node_modules/vite/bin/vite.js'),'build',root,'--outDir',build],{...env,NODE_ENV:'production',VITE_API_URL:apiBase,VITE_STORE_CLOSED_PREVIEW:'true',VITE_STORE_CONTACT_MODE:'whatsapp'},root);
 assert.equal(result.code,0,'Conditional closed store build failed');await assertBundleApiTarget(path.join(build,'assets'),apiBase);return build;
}
async function conditionalConsoleBuild(label,env){
 const consoleDir=path.join(root,'apps/console'),distDir='.next-acceptance/'+env.ZENTRA_E2E_BUILD_RUN_ID;
 const original=new Map();for(const name of ['next-env.d.ts','tsconfig.json'])original.set(name,await fs.readFile(path.join(consoleDir,name),'utf8'));
 try{const result=await run(label+'-console-build',[path.join(consoleDir,'node_modules/next/dist/bin/next'),'build'],{...env,NODE_ENV:'production'},consoleDir);assert.equal(result.code,0,'Conditional production console build failed');}
 finally{for(const[name,before]of original){const file=path.join(consoleDir,name),current=await fs.readFile(file,'utf8');if(current===before)continue;assert.ok(generatedConfigCanRestore(name,before,current,distDir),'Unrecognized concurrent console configuration change preserved');await fs.writeFile(file,before);}}
 await assertBundleApiTarget(path.join(consoleDir,distDir,'static/chunks'),env.NEXT_PUBLIC_API_URL);return distDir;
}
const special=new Set(['closed-store-preview','closed-store-preview-api','company-database','external-stale-completion','integrated-preview-contract','inventory-console-preview']);
try{
 for(const target of config.targets){const url=new URL(target.url);assert.equal(url.hostname,'127.0.0.1');assert.ok([54339,54332].includes(Number(url.port)));assert.equal(url.pathname,'/postgres');assert.equal(target.syntheticOnly,true);assert.ok(path.resolve(target.directory).startsWith(path.resolve(config.fixtureRoot)+path.sep));
  const c=new Client({connectionString:url.href});await c.connect();clients.push(c);const actual=(await c.query("SELECT current_database() AS name,current_setting('data_directory') AS directory,inet_server_port() AS port")).rows[0];assert.equal(actual.name,'postgres');assert.equal(path.resolve(actual.directory),path.resolve(target.directory));assert.equal(actual.port,target.port);targets.set(target.port,{...target,url,client:c});
 }
 const templates=new Map();
 for(const [index,[port,target]] of [...targets].entries()){const name='zentra_test_'+stamp+'9'+index;await target.client.query('CREATE DATABASE '+name);const u=new URL(target.url);u.pathname='/'+name;const env={...process.env,DATABASE_URL:u.href,ZENTRA_NO_LISTEN:'true',ZENTRA_CONTACT_MODE:'test-checkout',VITE_STORE_CONTACT_MODE:'test-checkout',TRENDYOL_API_KEY:'',TRENDYOL_API_SECRET:'',TRENDYOL_WRITES_ENABLED:'false',TRENDYOL_PRODUCTION_WRITES_ENABLED:'false',TRENDYOL_ORDER_INGEST_ENABLED:'false'};
  const result=await run('template-'+port,[tsxCli,'src/migrate.ts'],env);assert.equal(result.code,0,'Template migration failed');templates.set(port,name);
 }
 const files=(await fs.readdir(path.join(api,'test'))).filter(n=>n.endsWith('.test.ts')&&(!process.argv[3]||n===process.argv[3])).sort();
 const groups=files.flatMap(file=>file==='integrated-preview-contract.test.ts'?[{file,mode:'closed'},{file,mode:'normal'}]:[{file,mode:''}]);
 const storefrontAvailable=await fs.access(path.join(root,'index.html')).then(()=>true,()=>false);
 const needsStorefront=(base,mode)=>['closed-store-preview','inventory-console-preview'].includes(base)||mode==='closed';
 for(const [index,{file,mode}] of groups.entries()){const baseLabel=file.replace(/\.test\.ts$/,''),label=baseLabel+(mode?'-'+mode:'');
  // The public storefront bundle is not part of this repository. Groups that
  // need a built storefront are reported as skipped with an explicit reason.
  if(!storefrontAvailable&&needsStorefront(baseLabel,mode)){const group={file,mode,skippedGroup:true,optional:true,reason:'optional: requires the separate storefront project build (not part of this repository); API-only coverage runs in the other groups'};report.groups.push(group);console.log(JSON.stringify(group));continue;}
  const port=special.has(baseLabel)?54332:54339,target=targets.get(port);assert.ok(target);const companyTest=baseLabel==='company-database',database='zentra_test_'+stamp+String(index).padStart(3,'0')+(companyTest?'_company_a':'');await target.client.query('CREATE DATABASE '+database+(companyTest?'':' TEMPLATE '+templates.get(port)));const url=new URL(target.url);url.pathname='/'+database;
  const tokenFile=path.join(logs,label+'.setup-token');await fs.writeFile(tokenFile,randomBytes(32).toString('hex'),{flag:'wx',mode:0o600});
  const env={...process.env,DATABASE_URL:url.href,SETUP_TOKEN_FILE:tokenFile,ZENTRA_INTEGRATION_TEST:'true',ZENTRA_TEST_DATABASE_PORT:String(port),ZENTRA_TEST_FIXTURE_ROOT:config.fixtureRoot,ZENTRA_TEST_PG_DIRECTORY:target.directory,ZENTRA_TEST_PG_ROLE:decodeURIComponent(url.username),ZENTRA_CLOSED_PREVIEW_TEST:'false',ZENTRA_COMPANY_TEST:'false',ZENTRA_PG_DOM_TEST:'false',SESSION_COOKIE_NAME:'zn_session',SESSION_COOKIE_SECURE:['integrated-preview-contract','credential-entry','database-credential-vault'].includes(baseLabel)?'true':'false',STORE_CLOSED_PREVIEW:mode==='closed'||['closed-store-preview','closed-store-preview-api','inventory-console-preview'].includes(baseLabel)?'true':'false',ZENTRA_NO_LISTEN:'true',ZENTRA_CONTACT_MODE:'test-checkout',VITE_STORE_CONTACT_MODE:'test-checkout',TRENDYOL_API_KEY:'',TRENDYOL_API_SECRET:'',TRENDYOL_WRITES_ENABLED:'false',TRENDYOL_PRODUCTION_WRITES_ENABLED:'false',TRENDYOL_ORDER_INGEST_ENABLED:'false'};
  env.INVENTORY_MANAGED_CHANNELS_MODE=baseLabel.startsWith('managed-')?'new-products':'';
  env.TRENDYOL_MANAGED_WRITES_ENABLED='false';env.TRENDYOL_MANAGED_ORDER_INGEST_ENABLED='false';
  if(baseLabel.startsWith('managed-')){env.NODE_ENV='test';env.ZENTRA_CONTACT_MODE='whatsapp';env.ZENTRA_WHATSAPP_NUMBER='900000000000';}
  if(companyTest){const second=database.replace(/_a$/,'_b');await target.client.query('CREATE DATABASE '+second);const other=new URL(target.url);other.pathname='/'+second;env.ZENTRA_COMPANY_TEST='true';env.ZENTRA_COMPANY_TEST_B_URL=other.href;env.INVENTORY_PROFILE_FILE='';env.INVENTORY_PROFILE_SHA256='';env.INVENTORY_FILES_ROOT='';}
  // API-only closed preview cases: same closed configuration, no storefront build.
  if(baseLabel==='closed-store-preview-api'){const apiPort=await freePort();env.ZENTRA_CLOSED_PREVIEW_TEST='true';env.ZENTRA_CLOSED_API_PORT=String(apiPort);env.ZENTRA_CONTACT_MODE='whatsapp';env.VITE_STORE_CONTACT_MODE='whatsapp';env.ZENTRA_WHATSAPP_NUMBER='900000000000';}
  if(['closed-store-preview','inventory-console-preview'].includes(baseLabel)){
   const apiPort=await freePort(),runId=randomUUID();env.INVENTORY_PROFILE_FILE='';env.INVENTORY_PROFILE_SHA256='';env.INVENTORY_FILES_ROOT='';env.ZENTRA_ACCEPTANCE_MANAGED='true';env.ZENTRA_ACCEPTANCE_RUN_ID=runId;env.ZENTRA_E2E_BUILD_RUN_ID=runId;env.NEXT_PUBLIC_ZENTRA_BUILD_RUN_ID=runId;env.NEXT_PUBLIC_ZENTRA_SOURCE_DIGEST=(await snapshotSources(root)).digest;env.NEXT_PUBLIC_API_URL='http://127.0.0.1:'+apiPort+'/api';env.ZENTRA_CONTACT_MODE='whatsapp';env.VITE_STORE_CONTACT_MODE='whatsapp';env.ZENTRA_WHATSAPP_NUMBER='900000000000';env.VITE_STORE_CLOSED_PREVIEW='true';
   if(baseLabel==='closed-store-preview'){env.ZENTRA_CLOSED_PREVIEW_TEST='true';env.ZENTRA_CLOSED_API_PORT=String(apiPort);env.ZENTRA_CLOSED_STORE_BUILD=await closedStoreBuild(label,env,apiPort);}
   else{env.ZENTRA_PG_DOM_TEST='true';env.ZENTRA_PG_DOM_API_PORT=String(apiPort);const consolePort=await freePort(new Set([apiPort]));env.ZENTRA_PG_DOM_CONSOLE_PORT=String(consolePort);env.ZENTRA_PG_DOM_STORE_PORT=String(await freePort(new Set([apiPort,consolePort])));env.ZENTRA_PG_DOM_PROOF_ROOT=logs;const compiled=await run(label+'-api-build',[tscCli,'-p',path.join(api,'tsconfig.json')],env);assert.equal(compiled.code,0,'Conditional current API production build failed');env.ZENTRA_PG_DOM_STORE_BUILD=await closedStoreBuild(label,env,apiPort);env.ZENTRA_PG_DOM_CONSOLE_DIST=await conditionalConsoleBuild(label,env);}
  }
  if(mode==='normal')env.ZENTRA_CLOSED_API_PORT='0';
  if(mode==='closed'){
   const server=createServer();await new Promise(done=>server.listen(0,'127.0.0.1',done));const apiPort=server.address().port;await new Promise(done=>server.close(done));const build=path.join(logs,'closed-store-build');
   const buildLog=await run('closed-store-build',[path.join(root,'node_modules/vite/bin/vite.js'),'build',root,'--outDir',build],{...env,VITE_API_URL:'http://127.0.0.1:'+apiPort+'/api',VITE_STORE_CLOSED_PREVIEW:'true'});assert.equal(buildLog.code,0,'Closed fixture official build failed');await assertBundleApiTarget(path.join(build,'assets'),'http://127.0.0.1:'+apiPort+'/api');env.ZENTRA_CLOSED_STORE_BUILD=build;env.ZENTRA_CLOSED_API_PORT=String(apiPort);
  }
  // The outer run() already gives every file its own process and DB. Avoid a
  // redundant Node test worker on Windows (native worker-start failures were
  // observed with 0xc0000409 before any subtest result). No file shares state,
  // no tests are retried/skipped, and the ordinary failure exit remains fatal.
  const args=[tsxCli,'--test',...(process.platform==='win32'?['--test-isolation=none']:[]),'--test-reporter=tap',...(mode?['--test-name-pattern','^'+mode+' integration:']:[]),'test/'+file];
  const result=await run(label,args,env);const metric=name=>Number(result.text.match(new RegExp('^# '+name+' ([0-9]+)$','m'))?.[1]??-1);const group={file,mode,port,database,exitCode:result.code,tests:metric('tests'),pass:metric('pass'),fail:metric('fail'),skipped:metric('skipped'),log:result.file};report.groups.push(group);console.log(JSON.stringify({...group,log:path.basename(result.file)}));await fs.unlink(tokenFile);
 }
 report.status=report.groups.every(g=>g.skippedGroup||(g.exitCode===0&&g.fail===0&&g.tests>0))?'passed':'failed';if(report.status!=='passed')process.exitCode=1;
}catch(error){report.status='failed';report.failure=error.message;console.error('ISOLATED_API_SUITE_FAILED',error.message);process.exitCode=1;}
finally{for(const c of clients)await c.end();report.completedAt=new Date().toISOString();await fs.writeFile(path.join(logs,'summary.json'),JSON.stringify(report,null,2));console.log(JSON.stringify({status:report.status,groups:report.groups.length,summary:path.join(logs,'summary.json')}));}
