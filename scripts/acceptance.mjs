import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertBrowserEvidence, generatedConfigCanRestore } from './acceptance-checks.mjs';
import { snapshotSources } from './source-snapshot.mjs';
import { acquireAcceptanceLock } from './acceptance-lock.mjs';
import { assertServiceIdentity, assertBundleApiTarget } from './service-identity.mjs';
import { runAcceptanceLifecycle } from './acceptance-lifecycle.mjs';
import { spawnOwnedService, stopOwnedService, releaseLockAfterOwnedServices } from './owned-service.mjs';
import { deferredShowroomTests } from './acceptance-scope.mjs';

// Own processes, a fresh test DB and separate build directories; never stop the user's previews.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const apiDir = path.join(root, 'apps/api');
const consoleDir = path.join(root, 'apps/console');
const args=process.argv.slice(2);
if(args.length>1 || args.some(arg=>arg!=='--scope=inventory'))throw new Error('Use no arguments for full acceptance, or --scope=inventory for the current local product.');
const scope=args.includes('--scope=inventory')?'inventory':'full';
const runId=randomUUID();
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const evidence = path.join(root, 'evidence', `reliability-${stamp}-${runId.slice(0,8)}`);
const summary = { startedAt: new Date().toISOString(), status: 'running', groups: [], evidence,runId,scope,excludedBrowserFiles:scope==='inventory'?[...deferredShowroomTests]:[] };
const services = [];
const tsxLoader = pathToFileURL(path.join(apiDir, 'node_modules/tsx/dist/loader.mjs')).href;
const npmCli = path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
const common = { ...process.env, ZENTRA_ACCEPTANCE_MANAGED: 'true',ZENTRA_ACCEPTANCE_RUN_ID:runId, TRENDYOL_WRITES_ENABLED: 'false', TRENDYOL_ORDER_INGEST_ENABLED: 'false', PAYMENT_MODE: 'test', ZENTRA_CONTACT_MODE: 'test-checkout', VITE_STORE_CONTACT_MODE:'test-checkout' };
delete common.NODE_ENV;
async function freePort() {
  const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}
async function command(label, executable, args, cwd = root, env = common, allowFailure = false) {
  const started = Date.now(); console.log(`[${label}] started`);
  const child = spawn(executable, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '';
  child.stdout.on('data', value => { text += value; process.stdout.write(value); });
  child.stderr.on('data', value => { text += value; process.stdout.write(value); });
  const [code] = await once(child, 'close');
  await fs.writeFile(path.join(evidence, `${label}.log`), text);
  summary.groups.push({ name: label, exitCode: code, durationMs: Date.now() - started });
  if (code !== 0 && !allowFailure) throw new Error(`${label} failed with exit code ${code}`);
}
async function service(label, kind, args, cwd, env, url,expectedIdentity,execArgv=[]) {
  const record = spawnOwnedService({root,runId,name:label,kind,args,cwd,env,execArgv});
  const child = record.child;record.label=label;record.text='';services.push(record);
  summary.services??=[];const serviceSummary={name:label,pid:child.pid,runId,control:'private-ipc',status:'starting'};summary.services.push(serviceSummary);record.summary=serviceSummary;
  child.stdout.on('data', value => { record.text += value; }); child.stderr.on('data', value => { record.text += value; });
  child.on('error', error => { record.error = error.message; });
  let readyTimer;
  try {await Promise.race([record.ready,new Promise((_,reject)=>{readyTimer=setTimeout(()=>reject(new Error(`${label} graceful control readiness timeout`)),30000);})]);}
  finally {clearTimeout(readyTimer);}
  for (let attempt = 0; attempt < 100; attempt++) {
    if (record.error || child.exitCode !== null) throw new Error(`${label} failed to start; inspect its local log.`);
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if(response.ok){
        const identity=await response.json();assertServiceIdentity(identity,expectedIdentity);
        if(record.error||child.exitCode!==null||child.signalCode!==null)throw new Error('Owned service ended during readiness.');
        serviceSummary.identity=identity;serviceSummary.status='ready';return record;
      }
    } catch { /* Wrong service or startup response is never accepted as readiness. */ }
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  throw new Error(`${label} readiness timeout`);
}
const generatedConfig = new Map();
async function recordBuildArtifacts(directory,role,{next=false}={}){
  const files=[];
  async function walk(folder){
    for(const entry of (await fs.readdir(folder,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))){
      const file=path.join(folder,entry.name),relative=path.relative(directory,file).split(path.sep).join('/'),top=relative.split('/')[0];
      if(entry.isSymbolicLink())throw new Error('Linked accepted build artifact.');
      // Next generates response snapshots here while serving; these are not
      // immutable build inputs and must not be promoted into the code package.
      if(next&&(top==='cache'||top==='diagnostics'||top.startsWith('trace')||relative==='server/route-cache'||relative.startsWith('server/route-cache/')))continue;
      if(path.resolve(await fs.realpath(file)).toLowerCase()!==path.resolve(file).toLowerCase())throw new Error('Redirected accepted build artifact.');
      if(entry.isDirectory())await walk(file);
      else{const stat=await fs.lstat(file);if(!stat.isFile()||stat.nlink!==1)throw new Error('Invalid accepted build artifact.');
        files.push({path:path.relative(root,file).split(path.sep).join('/'),bytes:stat.size,sha256:createHash('sha256').update(await fs.readFile(file)).digest('hex')});}
    }
  }
  await walk(directory);
  if(!files.length)throw new Error('Empty accepted build artifacts.');
  return {role,directory:path.relative(root,directory).split(path.sep).join('/'),files};
}
const consoleDistDir=`.next-acceptance/${runId}`;
let generatedConsoleDistDir=consoleDistDir;
const storeDistDir=path.join('.acceptance',runId,'store');
const inquiryStoreDistDir=path.join('.acceptance',runId,'store-whatsapp');
let sourceSnapshot;
async function restoreGeneratedConfig(name, content) {
  const file = path.join(consoleDir, name);
  const current = await fs.readFile(file, 'utf8');
  if (generatedConfigCanRestore(name, content, current, generatedConsoleDistDir)) await fs.writeFile(file, content);
  else if (current !== content) {
    summary.configWarning = `Concurrent or unrecognized ${name} changes preserved.`;
    throw new Error(summary.configWarning);
  }
}
const releaseLock=await acquireAcceptanceLock(root,runId);
await runAcceptanceLifecycle({
  summary, releaseLock:()=>releaseLockAfterOwnedServices(services,summary,releaseLock),
  execute: async () => {
  await fs.mkdir(evidence, { recursive: true });
  // next-env.d.ts is intentionally ignored by Git. Use the framework's own
  // generator before reading generated config or typechecking a clean checkout.
  const typegenEnv={...common};
  for(const key of ['ZENTRA_ACCEPTANCE_MANAGED','ZENTRA_ACCEPTANCE_RUN_ID','ZENTRA_E2E_BUILD_RUN_ID','ZENTRA_SAMPLE_BUILD_ID'])delete typegenEnv[key];
  await command('console-typegen',process.execPath,[npmCli,'run','prepare:types'],consoleDir,typegenEnv);
  for (const name of ['next-env.d.ts', 'tsconfig.json']) generatedConfig.set(name, await fs.readFile(path.join(consoleDir, name), 'utf8'));
  sourceSnapshot=await snapshotSources(root);summary.sourceHashes=sourceSnapshot.files;summary.sourceDigest=sourceSnapshot.digest;summary.inputFileCount=sourceSnapshot.fileCount;
  await command('api', 'pwsh', ['-NoProfile', '-File', path.join(root, 'scripts/test-api.ps1')]);
  await command('typecheck', process.execPath, [npmCli, 'run', 'typecheck:all']);
  await command('api-build',process.execPath,[npmCli,'--prefix','apps/api','run','build']);
  // Preserve the documented full/archive lint failure, while collecting the
  // independent application checks. A failed lint still fails the aggregate.
  await command('lint', process.execPath, [npmCli, 'run', 'lint'], root, common, true);
  await command('web-unit', process.execPath, [npmCli, 'test']);
  await command('console-unit', process.execPath, [npmCli, 'test'], consoleDir);
  const toolTests=(await fs.readdir(path.join(root,'scripts'))).filter(name=>name.endsWith('.test.mjs')&&!name.endsWith('.integration.test.mjs')).sort().map(name=>path.join('scripts',name));
  await command('acceptance-unit', process.execPath, ['--experimental-strip-types','--test',...toolTests], root, common, true);
  await command('test-target', process.execPath, ['--import', tsxLoader, 'src/validate-test-env.ts'], apiDir);
  const config = JSON.parse(await fs.readFile(path.join(root, '.local/test-env.json'), 'utf8'));
  const apiPort = await freePort(), storePort = await freePort(), inquiryStorePort=await freePort(), consolePort = await freePort();
  if (new Set([apiPort, storePort,inquiryStorePort, consolePort]).size !== 4) throw new Error('Port reservation collision; no service started.');
  const apiBase = `http://127.0.0.1:${apiPort}/api`;
  const env = { ...common, DATABASE_URL: config.databaseUrl, SETUP_TOKEN_FILE: config.setupTokenFile, NODE_ENV: 'development', ZENTRA_NO_LISTEN: 'false', PORT: String(apiPort), ALLOWED_ORIGINS: `http://127.0.0.1:${storePort},http://127.0.0.1:${inquiryStorePort},http://127.0.0.1:${consolePort}`,ZENTRA_CONTACT_MODE:'whatsapp',ZENTRA_WHATSAPP_NUMBER:'900000000000', VITE_API_URL: apiBase, NEXT_PUBLIC_API_URL: apiBase,NEXT_PUBLIC_ZENTRA_BUILD_RUN_ID:runId,NEXT_PUBLIC_ZENTRA_SOURCE_DIGEST:sourceSnapshot.digest, ZENTRA_TEST_API_PORT: String(apiPort), COMMERCE_API_URL: apiBase, ZENTRA_REAL_API_URL: apiBase, ZENTRA_REAL_API_E2E: 'true', ZENTRA_E2E_STORE_PORT: String(storePort), ZENTRA_E2E_CONSOLE_PORT: String(consolePort),ZENTRA_E2E_ARTIFACTS_BASE:path.join(root,'.local','acceptance-artifacts',runId),ZENTRA_E2E_EVIDENCE_DIR:evidence };
  env.ZENTRA_V2_REAL_FIXTURE=path.join(root,'.local','acceptance-artifacts',runId,'v2-fixture.json');
  env.INVENTORY_FILES_ROOT=path.join(root,'.local','acceptance-artifacts',runId,'company-files');
  await fs.mkdir(env.INVENTORY_FILES_ROOT,{recursive:true});
  env.ZENTRA_E2E_BUILD_RUN_ID=runId;
  await command('seed', process.execPath, ['--import', tsxLoader, 'src/seed-acceptance.ts'], apiDir, env);
  const browserEnv = { ...env }; delete browserEnv.DATABASE_URL; delete browserEnv.SETUP_TOKEN_FILE; delete browserEnv.NODE_ENV;
  const inquiryEnv={...browserEnv,VITE_STORE_CONTACT_MODE:'whatsapp',VITE_STORE_CLOSED_PREVIEW:'true',ZENTRA_E2E_STORE_PORT:String(inquiryStorePort)};
  await command('web-build', process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--outDir', storeDistDir], root, browserEnv);
  await command('whatsapp-build',process.execPath,['node_modules/vite/bin/vite.js','build','--outDir',inquiryStoreDistDir],root,inquiryEnv);
  await command('console-build', process.execPath, ['node_modules/next/dist/bin/next', 'build'], consoleDir, browserEnv);
  for (const [name, content] of generatedConfig) await restoreGeneratedConfig(name, content);
  await assertBundleApiTarget(path.join(root,storeDistDir,'assets'),apiBase);
  await assertBundleApiTarget(path.join(root,inquiryStoreDistDir,'assets'),apiBase);
  await assertBundleApiTarget(path.join(consoleDir,consoleDistDir,'static/chunks'),apiBase);
  const storeIdentity={app:'zentra-store',runId,apiBase,sourceDigest:sourceSnapshot.digest,contactMode:'test-checkout'};
  const inquiryIdentity={...storeIdentity,contactMode:'whatsapp',closedPreview:true};
  await fs.writeFile(path.join(root,storeDistDir,'__zentra_e2e.json'),JSON.stringify(storeIdentity));
  await fs.writeFile(path.join(root,inquiryStoreDistDir,'__zentra_e2e.json'),JSON.stringify(inquiryIdentity));
  await command('test-entry',process.execPath,['--test','scripts/e2e-entry.integration.test.mjs'],root,{...browserEnv,ZENTRA_E2E_BUILD_RUN_ID:runId});
  summary.apiRuntime='compiled';
  // Legacy checkout regressions need the deliberately isolated test adapter.
  // The current delivery API is started separately in WhatsApp-only mode.
  const legacyApiEnv={...env,ZENTRA_CONTACT_MODE:'test-checkout'};
  delete legacyApiEnv.ZENTRA_V2_REAL_FIXTURE;
  const apiIdentity={app:'zentra-api',acceptanceRunId:runId,databaseScope:'isolated-test',paymentMode:'test',ok:true};
  const legacyApi=await service('legacy-api-service', 'api-compiled', [], apiDir, legacyApiEnv, `${apiBase}/health`,apiIdentity,['--import',tsxLoader]);
  async function verifyContactMode(mode,onlinePaymentEnabled){
    const response=await fetch(`${apiBase}/store/policy`,{signal:AbortSignal.timeout(3000)});
    if(!response.ok)throw new Error('Acceptance contact policy is unavailable.');
    const policy=await response.json();
    if(policy.contactMode!==mode||policy.onlinePaymentEnabled!==onlinePaymentEnabled||policy.closedPreview!==false)throw new Error('Acceptance API contact mode does not match its browser phase.');
    summary.apiPhases??=[];summary.apiPhases.push({mode,onlinePaymentEnabled,closedPreview:policy.closedPreview});
  }
  await verifyContactMode('test-checkout',true);
  await service('store-service', 'vite-preview', ['--host', '127.0.0.1', '--port', String(storePort), '--strictPort', '--outDir', storeDistDir], root, browserEnv, `http://127.0.0.1:${storePort}/__zentra_e2e.json`,storeIdentity);
  await service('whatsapp-store-service','vite-preview',['--host','127.0.0.1','--port',String(inquiryStorePort),'--strictPort','--outDir',inquiryStoreDistDir],root,inquiryEnv,`http://127.0.0.1:${inquiryStorePort}/__zentra_e2e.json`,inquiryIdentity);
  await service('console-service', 'next-start', ['--hostname', '127.0.0.1', '--port', String(consolePort)], consoleDir, browserEnv, `http://127.0.0.1:${consolePort}/api/e2e-identity`,{app:'zentra-console',runId,apiBase,sourceDigest:sourceSnapshot.digest});
  await command('web-e2e', process.execPath, ['node_modules/@playwright/test/cli.js', 'test'], root, { ...browserEnv, ZENTRA_ACCEPTANCE_SCOPE:scope,ZENTRA_E2E_REPORT: path.join(evidence, 'web-e2e.json') }, true);
  await stopOwnedService(legacyApi);legacyApi.summary.status='gracefully-closed';
  await service('api-service','api-compiled',[],apiDir,env,`${apiBase}/health`,apiIdentity,['--import',tsxLoader]);
  await verifyContactMode('whatsapp',false);
  await command('console-e2e', process.execPath, ['node_modules/@playwright/test/cli.js', 'test'], consoleDir, { ...browserEnv,ZENTRA_E2E_STORE_PORT:String(inquiryStorePort),ZENTRA_E2E_CONSOLE_TARGET:'application', ZENTRA_E2E_REPORT: path.join(evidence, 'console-e2e.json') }, true);
  await command('whatsapp-inquiry-browser',process.execPath,['tests/run-whatsapp-inquiry.mjs']);
  await command('product-bulk-editor-browser',process.execPath,['apps/console/tests/run-product-bulk-editor.mjs']);
  await command('product-channel-fields-browser',process.execPath,['apps/console/tests/run-product-channel-fields.mjs']);
  // Secret-entry policy requires an actual same-origin API build. Its browser
  // fixture intercepts synthetic HTTPS and never contacts the real provider.
  const secureRunId=randomUUID(),securePort=await freePort();generatedConsoleDistDir=`.next-acceptance/${secureRunId}`;
  const secureEnv={...browserEnv,ZENTRA_E2E_BUILD_RUN_ID:secureRunId,NEXT_PUBLIC_ZENTRA_BUILD_RUN_ID:secureRunId,NEXT_PUBLIC_API_URL:'/api',ZENTRA_E2E_CONSOLE_PORT:String(securePort),ZENTRA_E2E_CONSOLE_TARGET:'secure-entry',ZENTRA_E2E_ARTIFACTS_BASE:path.join(root,'.local','acceptance-artifacts',secureRunId)};
  await command('secure-entry-build',process.execPath,['node_modules/next/dist/bin/next','build'],consoleDir,secureEnv);
  for(const[name,content]of generatedConfig)await restoreGeneratedConfig(name,content);
  await service('secure-entry-service','next-start',['--hostname','127.0.0.1','--port',String(securePort)],consoleDir,secureEnv,`http://127.0.0.1:${securePort}/api/e2e-identity`,{app:'zentra-console',runId:secureRunId,apiBase:'/api',sourceDigest:sourceSnapshot.digest});
  await command('secure-entry-e2e',process.execPath,['node_modules/@playwright/test/cli.js','test'],consoleDir,{...secureEnv,ZENTRA_E2E_REPORT:path.join(evidence,'secure-entry-e2e.json')},true);
  for (const group of ['web-e2e', 'console-e2e','secure-entry-e2e']) {
    const report = JSON.parse(await fs.readFile(path.join(evidence, `${group}.json`), 'utf8'));
    const result=summary.groups.find(item => item.name === group);
    result.stats = report.stats;
    assertBrowserEvidence(result.exitCode,report);
  }
  const failedStaticGroups=summary.groups.filter(group=>['lint','acceptance-unit'].includes(group.name)&&group.exitCode!==0);
  if(failedStaticGroups.length)throw new Error(failedStaticGroups.map(group=>group.name).join(', ')+' failed; remaining independent checks were collected.');
  },
  cleanupSteps: () => {
    const steps = [];
    for (const record of services.slice().reverse()) {
      steps.push({ name: `service-stop:${record.label}`, run: async () => {
        try{await stopOwnedService(record);record.summary.status='gracefully-closed';}
        catch(error){record.summary.status='shutdown-unconfirmed';throw error;}
      } });
      steps.push({ name: `service-log:${record.label}`, run: () => fs.writeFile(path.join(evidence, `${record.label}.log`), record.text) });
    }
    for (const [name, content] of generatedConfig) {
      steps.push({ name: `restore-config:${name}`, run: () => restoreGeneratedConfig(name, content) });
    }
    steps.push({name:'accepted-build-artifacts',run:async()=>{
      const secureIdentity=summary.services?.find(item=>item.name==='secure-entry-service')?.identity;
      if(!secureIdentity)return;
      summary.buildArtifacts=[await recordBuildArtifacts(path.join(apiDir,'dist'),'api-compiled'),await recordBuildArtifacts(path.join(consoleDir,'.next-acceptance',secureIdentity.runId),'secure-entry-next',{next:true})];
    }});
    steps.push({ name: 'source-snapshot', run: async () => {
      if(sourceSnapshot&&(await snapshotSources(root)).digest!==sourceSnapshot.digest)throw new Error('Source/test/config/assets changed during acceptance; rerun against a stable snapshot.');
    } });
    return steps;
  },
  writeSummary: async value => {
    await fs.mkdir(evidence, { recursive: true });
    await fs.writeFile(path.join(evidence, 'summary.json'), JSON.stringify(value, null, 2));
  },
});
if(summary.status !== 'passed') process.exitCode = 1;
console.log(`Acceptance ${summary.status}: ${evidence}`);
