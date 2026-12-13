import 'reflect-metadata';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, mkdtemp, rm, realpath, readdir } from 'node:fs/promises';
import { resolve, join, extname, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { chromium, expect, type Browser, type Page, type BrowserContext } from '@playwright/test';
import { spawnOwnedService, stopOwnedService } from '../../../scripts/owned-service.mjs';
import { assertServiceIdentity } from '../../../scripts/service-identity.mjs';
import { Db, hash } from '../src/db.js';
import { settings } from '../src/config.js';
import { ZENTRA_COMPANY_ID } from '../src/company-boundary.js';
import { ExternalProductsService } from '../src/external-products.js';
import { syntheticIntegration } from './fixtures/integration-binding.js';
import { approvedPage, categoryRules } from './fixtures/approved-page.js';

// Explicit opt-in: the canonical runner's verified fresh loopback DB and builds.
// No provider or credential port is injected; no usable login credential is made.
const enabled = process.env.ZENTRA_PG_DOM_TEST === 'true';
const repo = fileURLToPath(new URL('../../../', import.meta.url));
function port(name: string) {
  if (!enabled) return 0;
  const value = Number(process.env[name]);
  assert.ok(Number.isSafeInteger(value) && value > 0 && value < 65536, 'Runner-selected loopback port required: ' + name);
  return value;
}
const apiPort = port('ZENTRA_PG_DOM_API_PORT'), consolePort = port('ZENTRA_PG_DOM_CONSOLE_PORT'), storePort = port('ZENTRA_PG_DOM_STORE_PORT');
const consoleOrigin = `http://127.0.0.1:${consolePort}`, storeOrigin = `http://127.0.0.1:${storePort}`;
const productId = randomUUID(), m = randomUUID(), s = randomUUID(), actorId = randomUUID();
const session = randomUUID(), csrf = randomUUID();
const identity = { companyId: ZENTRA_COMPANY_ID, sellerId: '123', environment: 'stage' as const };
const digest = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNoSFjwHwAFZAKAEiorpAAAAABJRU5ErkJggg==', 'base64');
const oldRoot = settings.companyFilesRoot, oldOrigins = [...settings.origins];
const stop = new AbortController(), pageErrors: string[] = [], forbidden: string[] = [], routeErrors: string[] = [];
const writes: { path: string; key: string | undefined; body: any; status?: number }[] = [];
let db: Db, browser: Browser, context: BrowserContext, admin: Page, shop: Page;
let origin: string, temp: string, proofRoot: string, l: string, cleanupPromise: Promise<void> | undefined;
let web: ReturnType<typeof createServer>;
const services: ReturnType<typeof spawnOwnedService>[] = [];
const serviceLogs = new Map<ReturnType<typeof spawnOwnedService>, { out: Buffer[]; err: Buffer[] }>();
function contained(base: string, file: string) {
  const suffix = relative(base, file);
  return suffix !== '' && suffix !== '..' && !suffix.startsWith('..' + sep) && !isAbsolute(suffix);
}
async function bounded<T>(work: Promise<T>, milliseconds: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error(message)), milliseconds); })]); }
  finally { if (timer) clearTimeout(timer); }
}
async function startOwned(name: string, kind: 'api-compiled' | 'next-start', args: string[], env: NodeJS.ProcessEnv, url: string, expected: Record<string, unknown>) {
  const record = spawnOwnedService({ root: repo, runId: process.env.ZENTRA_E2E_BUILD_RUN_ID!, name, kind, args, cwd: resolve(repo, kind === 'next-start' ? 'apps/console' : 'apps/api'), env });
  const logs = { out: [] as Buffer[], err: [] as Buffer[] };
  services.push(record); serviceLogs.set(record, logs);
  record.child.stdout!.on('data', (bytes: Buffer) => logs.out.push(bytes));
  record.child.stderr!.on('data', (bytes: Buffer) => logs.err.push(bytes));
  await bounded(record.ready, 30000, 'Owned private IPC readiness unproven');
  await healthy(url, expected);
  assert.equal(record.child.exitCode, null); assert.equal(record.child.signalCode, null);
}

async function fingerprint() {
  const tables: Record<string, unknown> = {};
  for (const name of ['products','variants','inventory_balances','inventory_movements','inventory_reservations','sales','sale_lines','sync_jobs','audit_logs','idempotency_records'])
    tables[name] = (await db.query('SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text) AS rows FROM ' + name + ' t')).rows[0].rows;
  return digest(JSON.stringify(tables));
}
const balance = async (id: string) => (await db.query('SELECT balance,reserved,allocated,safety,suspended FROM inventory_balances WHERE variant_id=$1', [id])).rows[0];
const count = async (action: string) => (await db.query('SELECT count(*)::int AS n FROM audit_logs WHERE action=$1', [action])).rows[0].n;
async function unchangedOriginal() { assert.deepEqual(await balance(m), { balance:17,reserved:2,allocated:3,safety:1,suspended:false }); }
async function healthy(url: string, expected: Record<string, unknown>) {
  for (let i=0;i<120;i++) {
    stop.signal.throwIfAborted();
    try { const response = await fetch(url, { signal: AbortSignal.timeout(500) }); if (response.ok) { assertServiceIdentity(await response.json(), expected); return; } } catch { /* bounded startup; wrong identity never passes */ }
    await new Promise(r=>setTimeout(r,100));
  }
  throw Error('Owned console did not become ready');
}
async function cleanup() {
  if (cleanupPromise) return cleanupPromise;
  cleanupPromise = (async () => {
    const failures:unknown[]=[];
    try {await browser?.close();} catch(e){failures.push(e);}
    for (const record of [...services].reverse()) {
      try {
        const closed = await stopOwnedService(record), logs = serviceLogs.get(record)!;
        await writeFile(join(proofRoot, record.name + '.stdout.log'), Buffer.concat(logs.out));
        await writeFile(join(proofRoot, record.name + '.stderr.log'), Buffer.concat(logs.err));
        console.info('PG_DOM_SERVICE_CLOSE ' + JSON.stringify({name:record.name,pid:record.child.pid,runId:record.runId,control:'private-ipc',...closed,stdoutSha256:digest(Buffer.concat(logs.out)),stderrSha256:digest(Buffer.concat(logs.err))}));
      } catch(e){failures.push(e);}
    }
    try {if (web) await new Promise<void>(done=>{web.close(()=>done());web.closeAllConnections();});} catch(e){failures.push(e);}
    try {await db?.onModuleDestroy();} catch(e){failures.push(e);}
    settings.companyFilesRoot = oldRoot; settings.origins.splice(0,settings.origins.length,...oldOrigins);
    try {if (temp && failures.length === 0) { assert.ok(contained(proofRoot,temp));await rm(temp,{recursive:true,force:true}); }} catch(e){failures.push(e);}
    if(failures.length)throw new AggregateError(failures,'Owned fixture cleanup failed');
  })();
  return cleanupPromise;
}
function terminate() { stop.abort(Error('Owned verification cancelled'));void cleanup().catch(()=>{process.exitCode=1;}); }
before(async () => {
  if (!enabled) return;
  const url = new URL(settings.databaseUrl);
  assert.equal(url.hostname,'127.0.0.1');assert.equal(url.port,process.env.ZENTRA_TEST_DATABASE_PORT);assert.equal(url.port,'54332');assert.match(url.pathname,/^\/zentra_test_[0-9]+$/);assert.equal(settings.closedPreview,true);
  assert.equal(process.env.INVENTORY_PROFILE_FILE ?? '', ''); assert.equal(new Set([apiPort,consolePort,storePort]).size,3);
  assert.equal(process.env.TRENDYOL_WRITES_ENABLED,'false');assert.equal(process.env.TRENDYOL_ORDER_INGEST_ENABLED,'false');
  const buildId=process.env.ZENTRA_E2E_BUILD_RUN_ID!;assert.match(buildId,/^[0-9a-f-]{36}$/);
  const sourceDigest=process.env.NEXT_PUBLIC_ZENTRA_SOURCE_DIGEST!;assert.match(sourceDigest,/^[0-9a-f]{64}$/);
  proofRoot=await realpath(process.env.ZENTRA_PG_DOM_PROOF_ROOT!);
  const build=await realpath(process.env.ZENTRA_PG_DOM_STORE_BUILD!);assert.ok(contained(proofRoot,build));
  temp=await mkdtemp(join(proofRoot,'pg-dom-files-'));settings.companyFilesRoot=temp;await mkdir(join(temp,identity.companyId,'images'),{recursive:true});await writeFile(join(temp,identity.companyId,'images','synthetic.png'),pixel);
  db=new Db();
  const actual=(await db.query("SELECT current_database() AS name,current_setting('data_directory') AS directory,current_user AS role,inet_server_port() AS port")).rows[0];
  assert.equal(actual.name,url.pathname.slice(1));assert.equal(actual.port,54332);assert.equal(resolve(actual.directory).toLowerCase(),resolve(process.env.ZENTRA_TEST_PG_DIRECTORY!).toLowerCase());assert.equal(actual.role,process.env.ZENTRA_TEST_PG_ROLE);
  const migrations=(await readdir(resolve(repo,'apps/api/migrations'))).filter(name=>name.endsWith('.sql')).sort();assert.equal(migrations.length,16);
  assert.deepEqual((await db.query('SELECT name FROM schema_migrations ORDER BY name')).rows.map(row=>row.name),migrations);
  await syntheticIntegration(db);
  await db.query("INSERT INTO users(id,email,name,password_hash,role) VALUES($1,'pg-dom@example.invalid','Synthetic PG DOM','synthetic-no-login','admin')",[actorId]);
  await db.query("INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",[hash(session),actorId,csrf]);
  await db.query("INSERT INTO products(id,name,brand,category,model_code,status,website_published,images) VALUES($1,'Sentetik birleşik ürün','Sentetik','Sentetik','PG-DOM-MODEL','active',true,'[\"/images/synthetic.png\"]')",[productId]);
  for (const [id,size,stock,suspended] of [[m,'M',17,false],[s,'S',20,true]] as const) {
    await db.query("INSERT INTO variants(id,product_id,sku,barcode,options,price_cents,list_price_cents,vat_rate,origin) VALUES($1,$2,$3,$4,$5,22000,25000,10,'TR')",[id,productId,'PG-DOM-'+size,'PG-DOM-BC-'+size,JSON.stringify({color:'Beyaz',size})]);
    await db.query('INSERT INTO inventory_balances(variant_id,balance,reserved,allocated,safety,suspended) VALUES($1,$2,$3,$4,$5,$6)',[id,stock,suspended?0:2,suspended?0:3,suspended?0:1,suspended]);
  }
  settings.origins.push(consoleOrigin,storeOrigin);origin=`http://127.0.0.1:${apiPort}`;
  const raw=approvedPage();Object.assign(raw.content[0],{productMainId:'PG-DOM-MODEL',contentId:701,lastModifiedDate:2000});
  raw.content[0]!.variants=raw.content[0]!.variants.slice(1,2);Object.assign(raw.content[0]!.variants[0]!,{variantId:7011,barcode:'PG-DOM-BC-L',stockCode:'PG-DOM-L',stock:{quantity:999}});
  await new ExternalProductsService(db).stageApprovedPage(identity,raw,categoryRules);
  web=createServer(async(req,res)=>{try{const path=new URL(req.url!,'http://fixture.invalid').pathname;const file=await realpath(resolve(build,'.'+(path==='/'||path==='/magaza'?'/index.html':path)));assert.ok(contained(build,file));const bytes=await readFile(file);res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.css':'text/css','.png':'image/png','.woff2':'font/woff2'} as Record<string,string>)[extname(file)]||'application/octet-stream');res.end(bytes);}catch{res.statusCode=404;res.end();}});
  await new Promise<void>(done=>web.listen(storePort,'127.0.0.1',done));
  const serviceEnv={...process.env,ZENTRA_ACCEPTANCE_MANAGED:'true',ZENTRA_ACCEPTANCE_RUN_ID:buildId,ZENTRA_E2E_BUILD_RUN_ID:buildId,ZENTRA_NO_LISTEN:'true',NEXT_TELEMETRY_DISABLED:'1',PORT:String(apiPort),HOST:'127.0.0.1',ALLOWED_ORIGINS:[consoleOrigin,storeOrigin].join(','),INVENTORY_FILES_ROOT:temp};
  process.once('SIGTERM',terminate);
  await startOwned('pg-dom-api','api-compiled',[],{...serviceEnv,NODE_ENV:'development'},origin+'/api/health',{app:'zentra-api',acceptanceRunId:buildId,databaseScope:'isolated-test'});
  await startOwned('pg-dom-console','next-start',['--hostname','127.0.0.1','--port',String(consolePort)],{...serviceEnv,NODE_ENV:'production'},consoleOrigin+'/api/e2e-identity',{app:'zentra-console',runId:buildId,apiBase:origin+'/api',sourceDigest});
  browser=await chromium.launch({...(process.platform==='win32'?{}:{executablePath:'/usr/lib/chromium/chromium'}),headless:true,chromiumSandbox:false});context=await browser.newContext();
  await context.addCookies([{name:'zn_session',value:session,url:consoleOrigin,httpOnly:true,sameSite:'Lax'}]);
  await context.route('**/*',route=>{const u=new URL(route.request().url());if(![origin,consoleOrigin,storeOrigin].includes(u.origin)||u.origin===origin&&/^\/api\/(?:settings\/trendyol\/credential-entry|auth\/(?:login|setup)|store\/(?:checkout|contact)|inventory\/external-drafts\/read)(?:\/|$)/.test(u.pathname)){forbidden.push(digest(u.origin+u.pathname));return route.abort();}return route.continue();});
  context.on('page',page=>{page.on('pageerror',e=>pageErrors.push(digest(e.message)));page.on('request',r=>{const u=new URL(r.url());if(u.origin===origin&&!['GET','OPTIONS'].includes(r.method()))writes.push({path:u.pathname,key:r.headers()['idempotency-key'],body:r.postDataJSON()});});});
  admin=await context.newPage();shop=await context.newPage();await admin.goto(consoleOrigin+'/');await expect(admin.getByRole('navigation',{name:'Ana menü'})).toBeVisible();
});
after(async()=>{if(!enabled)return;await cleanup();process.off('SIGTERM',terminate);});

async function storefront(size:'M'|'L'|'S',available:number) {
  const before=await fingerprint();await shop.goto(storeOrigin+'/?product='+productId+'&variant='+(size==='L'?l:size==='S'?s:m));
  await expect(shop.getByTestId('preview-stock')).toContainText(available+' adet');await expect(shop.getByRole('dialog')).toContainText('PG-DOM-'+size);
  assert.equal(await shop.getByRole('button',{name:/Sepete|Ödeme|iletişim/i}).count(),0);assert.equal(await fingerprint(),before);
}
async function receive(lines:[string,number][],reason:string) {
  await admin.getByRole('navigation',{name:'Ana menü'}).getByRole('button',{name:'Stok & hareketler',exact:true}).click();
  const previous=admin.getByRole('button',{name:'Son mal kabulünü görüntüle',exact:true});
  if(await previous.count()){await previous.click();await admin.locator('.receipt-modal').getByRole('button',{name:'Yeni mal kabulü',exact:true}).click();}
  else await admin.getByRole('button',{name:'Mal kabulü başlat',exact:true}).click();
  const modal=admin.locator('.receipt-modal');
  for(const [sku,qty] of lines) {await modal.getByLabel('Arama türü').selectOption('sku');await modal.locator('.receipt-lookup input').fill(sku);await modal.getByRole('button',{name:'Varyantı ekle',exact:true}).click();await expect(modal.locator('.receipt-lookup input')).toHaveValue('');await modal.getByLabel(sku+' gelen adet',{exact:true}).fill(String(qty));}
  await modal.getByLabel('Ortak mal kabulü gerekçesi').fill(reason);await modal.getByRole('button',{name:'Mal kabulünü gözden geçir',exact:true}).click();await expect(modal.getByRole('heading',{name:'Mal kabulünü gözden geçirin',exact:true})).toBeVisible();return modal;
}
function evidence(name:string,extra:Record<string,unknown>) {
  assert.deepEqual(pageErrors,[]);assert.deepEqual(routeErrors,[]);assert.deepEqual(forbidden,[]);
  console.info('PG_DOM_CHECKPOINT '+JSON.stringify({name,...extra,externalRequests:0,pageErrors:0,credentialPort:false,realData:false,realWindowsAcceptance:false}));
}

test('joined PG DOM: console offline draft completion and double-click acceptance reach zero-stock warehouse and storefront', {skip:!enabled,signal:stop.signal}, async()=>{
  await admin.getByRole('navigation',{name:'Ana menü'}).getByRole('button',{name:'Dış ürün taslakları',exact:true}).click();const pane=admin.getByRole('region',{name:'Dış ürün taslakları'});
  await expect(pane.getByRole('button',{name:'V2 ürünlerini oku'})).toBeDisabled();await pane.getByRole('button',{name:'Taslağı incele'}).click();
  await admin.getByLabel('Toptan fiyat (₺)',{exact:true}).fill('180');await admin.getByLabel('Maliyet (₺)',{exact:true}).fill('120');await admin.getByLabel('İncelenen görsel adresleri (her satıra bir adres)',{exact:true}).fill('/images/synthetic.png');
  await pane.getByRole('button',{name:'Eksik alanları kaydet',exact:true}).click();await expect(pane.getByText('Eksik alanlar kaydedildi.',{exact:false})).toBeVisible();
  await admin.getByRole('checkbox',{name:'Kimlik, renk/beden ve ayrı fiyat alanlarını inceledim.'}).check();await admin.getByRole('checkbox',{name:'Yeni varyant 0 stokla başlasın; fiziksel depo sayımını ayrıca yapacağım.'}).check();
  await pane.getByRole('button',{name:'Yerel kataloğa kabul et',exact:true}).evaluate((e:HTMLButtonElement)=>{e.click();e.click();});await expect(pane.getByText('Yerel kabul kaydı:',{exact:false})).toBeVisible();
  l=(await db.query("SELECT id FROM variants WHERE sku='PG-DOM-L'")).rows[0].id;assert.equal(writes.filter(w=>w.path.endsWith('/accept')).length,1);assert.equal(await count('external_draft.accept'),1);assert.equal((await balance(l)).balance,0);await unchangedOriginal();
  await storefront('L',0);await storefront('M',11);await storefront('S',0);evidence('console-acceptance-pg-storefront',{acceptancePosts:1,acceptanceAudit:1,newBalance:0,sourceObservedQuantity:999,originalAvailable:11,suspendedAvailable:0});
});

test('joined PG DOM: committed receipt with lost response recovers on F5 by reads and updates public stock once', {skip:!enabled,signal:stop.signal}, async()=>{
  assert.ok(l);const modal=await receive([['PG-DOM-L',5],['PG-DOM-S',4]],'Synthetic joined receipt');let lost=false,actualStatus:number|undefined;
  const routePattern=origin+'/api/inventory/receipts';await admin.route(routePattern,async route=>{try{if(route.request().method()!=='POST'||lost)return await route.continue();const response=await route.fetch();actualStatus=response.status();assert.equal(actualStatus,201);lost=true;await route.abort('failed');}catch(e){routeErrors.push(digest(String(e)));await route.abort().catch(()=>{});}});
  await modal.getByRole('button',{name:'Mal kabulünü onayla',exact:true}).click();await expect(modal.getByRole('alert')).toBeVisible();assert.equal(lost,true);assert.equal(actualStatus,201);assert.equal(await count('stock.receipt'),1);assert.equal((await balance(l)).balance,5);assert.equal((await balance(s)).balance,24);await unchangedOriginal();
  const before=await fingerprint(),n=writes.length;await admin.unroute(routePattern);await admin.reload();await admin.getByRole('navigation',{name:'Ana menü'}).getByRole('button',{name:'Stok & hareketler',exact:true}).click();await admin.getByRole('button',{name:'Mal kabulünü kontrol et',exact:true}).click();await admin.locator('.receipt-modal').getByRole('button',{name:'Kayıtlı sonucu kontrol et',exact:true}).click();await expect(admin.getByRole('heading',{name:'Mal kabulü kaydedildi',exact:true})).toBeVisible();assert.equal(writes.length,n);assert.equal(await fingerprint(),before);
  await admin.getByRole('button',{name:'Mal kabulünü kapat',exact:true}).click();await storefront('L',5);await storefront('S',0);await storefront('M',11);
  await admin.getByRole('navigation',{name:'Ana menü'}).getByRole('button',{name:'Dış ürün taslakları',exact:true}).click();await admin.getByRole('button',{name:'Taslağı incele',exact:true}).click();await expect(admin.getByText('Kabul anındaki yeni varyant stoğu 0',{exact:false})).toBeVisible();assert.equal(await fingerprint(),before);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM inventory_movements WHERE kind='receipt_in'")).rows[0].n,2);evidence('lost-receipt-f5-read-recovery',{actualPrimaryStatus:actualStatus,receiptAudits:1,receiptMovements:2,recoveryWrites:0,LAvailable:5,suspendedSBalance:24,suspendedSAvailable:0,historicalAcceptanceBalance:0});
});

test('joined PG DOM: real stale stock review rolls back every line and explicit refresh reuses the intent key', {skip:!enabled,signal:stop.signal}, async()=>{
  const modal=await receive([['PG-DOM-L',2],['PG-DOM-S',3]],'Synthetic stale joined receipt');
  const changed=await fetch(origin+'/api/inventory/'+l+'/adjust',{method:'POST',headers:{Cookie:'zn_session='+session,'X-CSRF-Token':csrf,'Idempotency-Key':randomUUID(),'Content-Type':'application/json'},body:JSON.stringify({delta:1,reason:'Synthetic concurrent adjustment'})});assert.equal(changed.status,201);assert.equal((await changed.json()).balance,6);
  const before=await fingerprint(),n=writes.filter(w=>w.path==='/api/inventory/receipts').length;
  await modal.getByRole('button',{name:'Mal kabulünü onayla',exact:true}).click();await expect(modal.getByRole('alert')).toContainText('inceleme');assert.equal(await fingerprint(),before);assert.equal(await count('stock.receipt'),1);assert.equal((await balance(s)).balance,24);
  await modal.getByRole('button',{name:'İncelemeyi yenile',exact:true}).click();await expect(modal).toContainText('İnceleme yenilendi.');await modal.getByRole('button',{name:'Mal kabulünü gözden geçir',exact:true}).click();await expect(modal.getByRole('heading',{name:'Mal kabulünü gözden geçirin',exact:true})).toBeVisible();await modal.getByRole('button',{name:'Aynı mal kabulünü yeniden gönder',exact:true}).click();await expect(modal.getByRole('heading',{name:'Mal kabulü kaydedildi',exact:true})).toBeVisible();
  const attempts=writes.filter(w=>w.path==='/api/inventory/receipts').slice(n);assert.equal(attempts.length,2);assert.equal(attempts[0].key,attempts[1].key);assert.deepEqual(attempts[0].body.lines.map((x:any)=>[x.variantId,x.quantity]),attempts[1].body.lines.map((x:any)=>[x.variantId,x.quantity]));assert.notDeepEqual(attempts[0].body.lines,attempts[1].body.lines);assert.equal(attempts[0].body.reason,attempts[1].body.reason);
  assert.equal(await count('stock.receipt'),2);assert.equal((await balance(l)).balance,8);assert.equal((await balance(s)).balance,27);assert.equal((await db.query("SELECT count(*)::int AS n FROM inventory_movements WHERE kind='receipt_in'")).rows[0].n,4);await unchangedOriginal();
  await storefront('L',8);await storefront('S',0);await storefront('M',11);assert.equal((await db.query('SELECT count(*)::int AS n FROM integration_secret_vault')).rows[0].n,0);
  evidence('stale-review-atomic-retry',{staleRejectionRolledBack:true,sameIntentKey:true,refreshedReviewOnly:true,receiptAudits:2,receiptMovements:4,LAvailable:8,suspendedSBalance:27,suspendedSAvailable:0});
});
