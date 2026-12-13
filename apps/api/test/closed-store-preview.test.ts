import 'reflect-metadata';
import test, {before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes,createHash} from 'node:crypto';
import {access,mkdtemp,mkdir,writeFile,readFile,readdir,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,isAbsolute,join,relative,resolve,extname,sep} from 'node:path';
import {createServer} from 'node:http';
import {Db} from '../src/db.js';
import {settings} from '../src/config.js';
import {ZENTRA_COMPANY_ID} from '../src/company-boundary.js';
import {CheckoutService} from '../src/checkout.js';
import {SyncService} from '../src/sync.js';
import {OrderPoller} from '../src/order-poller.js';
import {TrendyolClient} from '../src/channels/index.js';
import {ExternalProductsService} from '../src/external-products.js';
import {ExternalReadService,APPROVED_READ_PORT} from '../src/external-read-service.js';
import {CREDENTIAL_ENTRY_PORT,type CredentialEntryPort} from '../src/credential-entry.js';
import {syntheticIntegration} from './fixtures/integration-binding.js';
import {approvedPage,categoryRules} from './fixtures/approved-page.js';
import type {INestApplication} from '@nestjs/common';

// The managed integration suite must execute these cases. A missing closed
// fixture is an explicit setup failure, never a second silent skip condition.
const enabled=process.env.ZENTRA_INTEGRATION_TEST==='true';
const identity={companyId:ZENTRA_COMPANY_ID,sellerId:'123',environment:'stage' as const};
const otherId='b87089dd-4fcb-4f22-9795-a1caf3f1447b';
const productA=randomUUID(),productB=randomUUID(),variantA=randomUUID(),variantB=randomUUID();
const pixel=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNoSFjwHwAFZAKAEiorpAAAAABJRU5ErkJggg==','base64');
let db:Db,app:INestApplication,temp:string,origin:string,webOrigin:string,web:ReturnType<typeof createServer>,providerCalls=0;
const oldFiles=settings.companyFilesRoot,oldOrigins=[...settings.origins];
const port={identity,rules:categoryRules,read:async()=>{providerCalls++;throw Error('Unexpected synthetic provider call');}};
const credential={identity,secureRequest:()=>false} as CredentialEntryPort;
const digest=(value:Buffer|string)=>createHash('sha256').update(value).digest('hex');
const required=(name:string)=>{const value=process.env[name];assert.ok(typeof value==='string'&&value.length>0,'Managed fixture variable required: '+name);return value;};
function inside(root:string,file:string){const path=relative(root,file);return path!==''&&!isAbsolute(path)&&path!=='..'&&!path.startsWith('..'+sep);}
async function warehouse(){
 const rows:Record<string,unknown>={};
 for(const table of ['products','variants','inventory_balances','inventory_movements','inventory_reservations','sales','sale_lines','stock_issues','audit_logs','idempotency_records','sync_jobs','system_state','channel_listings'])
  rows[table]=(await db.query('SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text) AS rows FROM '+table+' t')).rows[0].rows;
 return digest(JSON.stringify(rows));
}
before(async()=>{
 if(!enabled)return;
 assert.equal(process.env.ZENTRA_CLOSED_PREVIEW_TEST,'true');assert.equal(settings.closedPreview,true);assert.equal(settings.storeContact.mode,'whatsapp');assert.equal(settings.storeContact.number,'900000000000');
 const fixtureRoot=await realpath(required('ZENTRA_TEST_FIXTURE_ROOT')),pgDirectory=await realpath(required('ZENTRA_TEST_PG_DIRECTORY')),role=required('ZENTRA_TEST_PG_ROLE');assert.ok(inside(fixtureRoot,pgDirectory));
 const url=new URL(settings.databaseUrl);assert.equal(url.hostname,'127.0.0.1');assert.equal(url.port,'54332');assert.equal(process.env.ZENTRA_TEST_DATABASE_PORT,'54332');assert.match(url.pathname,/^\/zentra_test_[0-9]+$/);assert.equal(url.search,'');assert.equal(url.hash,'');
 db=new Db();const actual=(await db.query("SELECT current_database() AS name,current_user AS role,host(inet_server_addr()) AS host,inet_server_port() AS port,current_setting('data_directory') AS directory")).rows[0];assert.equal(actual.name,url.pathname.slice(1));assert.equal(actual.host,'127.0.0.1');assert.equal(actual.port,54332);assert.equal(actual.role,role);assert.equal(await realpath(actual.directory),pgDirectory);
 const migrations=new URL('../migrations/',import.meta.url),names=(await readdir(migrations)).filter(name=>name.endsWith('.sql')).sort(),applied=(await db.query('SELECT name,checksum FROM schema_migrations ORDER BY name')).rows;assert.ok(names.length>=19);assert.deepEqual(applied.map(row=>row.name),names);for(const row of applied)assert.equal(row.checksum,digest(await readFile(new URL(row.name,migrations))));
 const buildInput=required('ZENTRA_CLOSED_STORE_BUILD');assert.ok(isAbsolute(buildInput));const build=await realpath(buildInput);assert.ok(inside(fixtureRoot,build));await access(join(build,'index.html'));
 const apiPort=Number(required('ZENTRA_CLOSED_API_PORT'));assert.ok(Number.isInteger(apiPort)&&apiPort>1023&&apiPort<65536&&![54329,54332,54339,64683,4100].includes(apiPort));
 temp=await mkdtemp(join(tmpdir(),'zn-closed-store-'));settings.companyFilesRoot=temp;
 for(const id of [ZENTRA_COMPANY_ID,otherId]){await mkdir(join(temp,id,'images'),{recursive:true});await writeFile(join(temp,id,'images','synthetic.png'),id===ZENTRA_COMPANY_ID?pixel:Buffer.from('foreign-company-synthetic-bytes'));}
 web=createServer(async(req,res)=>{try{const path=decodeURIComponent(new URL(req.url!,'http://fixture.invalid').pathname),candidate=resolve(build,'.'+(path==='/'||path==='/magaza'?'/index.html':path));assert.ok(inside(build,candidate));const file=await realpath(candidate);assert.ok(inside(build,file));const bytes=await readFile(file);res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.css':'text/css','.woff2':'font/woff2','.svg':'image/svg+xml','.png':'image/png'} as Record<string,string>)[extname(file)]||'application/octet-stream');res.setHeader('Cache-Control','no-store');res.end(bytes);}catch{res.statusCode=404;res.end();}});
 await new Promise<void>(done=>web.listen(0,'127.0.0.1',done));webOrigin='http://127.0.0.1:'+(web.address() as {port:number}).port;settings.origins.push(webOrigin);
 await syntheticIntegration(db);
 for(const [id,variant,name,balance,reserved,allocated,safety,suspended,sku] of [[productA,variantA,'Sentetik Önizleme A',17,2,3,1,false,'PREVIEW-A'],[productB,variantB,'Sentetik Önizleme B',20,0,0,0,true,'PREVIEW-B']] as const){
  await db.query("INSERT INTO products(id,name,description,brand,category,model_code,status,website_published,images) VALUES($1,$2,'Yalnız sentetik önizleme','Sentetik marka','Sentetik kategori',$3,'active',true,'[\"/images/synthetic.png\"]')",[id,name,sku]);
  await db.query("INSERT INTO variants(id,product_id,sku,barcode,options,price_cents,list_price_cents,vat_rate,origin) VALUES($1,$2,$3,$4,'{}',2000,2500,20,'TR')",[variant,id,sku,sku+'-BAR']);
  await db.query('INSERT INTO inventory_balances(variant_id,balance,reserved,allocated,safety,suspended) VALUES($1,$2,$3,$4,$5,$6)',[variant,balance,reserved,allocated,safety,suspended]);
 }
 const {bootstrap}=await import('../src/main.js');app=await bootstrap(apiPort,{approvedReadPort:port,credentialEntryPort:credential});origin=await app.getUrl();assert.equal(origin,'http://127.0.0.1:'+apiPort);
});
after(async()=>{try{await app?.close();}finally{try{await db?.onModuleDestroy();}finally{if(web)await new Promise<void>(done=>web.close(()=>done()));settings.companyFilesRoot=oldFiles;settings.origins.splice(0,settings.origins.length,...oldOrigins);if(temp){const parent=await realpath(tmpdir()),owned=await realpath(temp);assert.equal(dirname(owned),parent);assert.match(basename(owned),/^zn-closed-store-/);assert.ok(inside(parent,owned));await rm(owned,{recursive:true,force:true});}}}});

test('real closed browser shows bound images and stock, preserves session keys and ignores late detail',{skip:!enabled,timeout:60000},async()=>{
 const {chromium}=await import('@playwright/test');const browser=await chromium.launch({headless:true});let context;
 const requests:string[]=[],problems:string[]=[];const before=await warehouse();
 try{
  context=await browser.newContext({viewport:{width:1440,height:1000}});
  await context.route('**/*',async route=>{const url=new URL(route.request().url());if(url.origin===webOrigin||url.origin===origin)return route.continue();problems.push('Blocked unexpected outbound request');await route.abort('blockedbyclient');});
  const keys={'zentra.commerce.cart.v1':'synthetic-preserved-cart','zentra.commerce.checkout.v1':'synthetic-preserved-checkout','zentra.commerce.last-paid.v1':'synthetic-preserved-reference'};
  await context.addInitScript({content:`
   const saved=${JSON.stringify(keys)},delayedId=${JSON.stringify(productA)};
   for(const [key,value]of Object.entries(saved))sessionStorage.setItem(key,value);
   const get=Storage.prototype.getItem,set=Storage.prototype.setItem;
   const probe=globalThis.__closedProbe={reads:0,writes:0,ignoreAbort:false,ignoredAborts:0,lateParsed:0,values:()=>Object.fromEntries(Object.keys(saved).map(k=>[k,get.call(sessionStorage,k)]))};
   Storage.prototype.getItem=function(key){if(key in saved)probe.reads++;return get.call(this,key)};
   Storage.prototype.setItem=function(key,value){if(key in saved)probe.writes++;return set.call(this,key,value)};
   const fetch=globalThis.fetch;
   globalThis.fetch=async function(input,options){
    const url=new URL(typeof input==='string'?input:input instanceof URL?input.href:input.url,location.href);
    const delayed=probe.ignoreAbort&&url.pathname==='/api/store/products/'+delayedId;
    if(delayed)options?.signal?.addEventListener('abort',()=>probe.ignoredAborts++,{once:true});
    const response=await fetch.call(this,input,delayed?{...options,signal:undefined}:options);
    if(delayed){const json=response.json.bind(response);response.json=async()=>{const result=await json();setTimeout(()=>probe.lateParsed++,0);return result;};}
    return response;
   };
  `});
  const page=await context.newPage();page.on('pageerror',e=>problems.push(e.message));page.on('request',r=>{requests.push(r.url());if(![webOrigin,origin].includes(new URL(r.url()).origin))problems.push('External request');});
  await page.goto(webOrigin+'/');await page.getByTestId('store-product-'+productA).waitFor();assert.equal(await page.getByRole('button',{name:/Sepet|Ödeme|Öde/i}).count(),0);
  const image=page.locator('img[src="'+origin+'/images/synthetic.png"]').first();await image.waitFor();await page.waitForFunction(src=>[...document.images].some(img=>img.src===src&&img.complete&&img.naturalWidth===1),origin+'/images/synthetic.png');
  await page.goto(webOrigin+'/?product='+productA+'&variant='+variantA);await page.getByTestId('preview-stock').waitFor();assert.match(await page.getByTestId('preview-stock').innerText(),/11 adet/);assert.equal(await page.getByRole('button',{name:/Sepete/}).count(),0);
  const inquiry=page.getByRole('link',{name:/^WhatsApp[’']ta ürün hakkında sor$/});await inquiry.waitFor();const inquiryUrl=new URL((await inquiry.getAttribute('href'))!);assert.equal(inquiryUrl.origin,'https://wa.me');assert.equal(inquiryUrl.pathname,'/900000000000');assert.ok(inquiryUrl.searchParams.get('text')?.includes('PREVIEW-A'));assert.ok(inquiryUrl.searchParams.get('text')?.includes(productA));assert.match(await page.locator('.co-local-link-note').innerText(),/yerel önizlemeye/);assert.equal(page.url().startsWith(webOrigin+'/'),true);
  await page.goto(webOrigin+'/?product='+productB+'&variant='+variantB);await page.getByTestId('preview-stock').waitFor();assert.match(await page.getByTestId('preview-stock').innerText(),/0 adet/);assert.ok((await page.locator('.co-availability').innerText()).includes('tükendi'));
  await page.goto(webOrigin+'/');await page.getByTestId('store-product-'+productA).waitFor();
  let release!:()=>void,entered!:()=>void;const held=new Promise<void>(r=>entered=r);const server=app.getHttpServer();
  await page.evaluate(()=>(globalThis as any).__closedProbe.ignoreAbort=true);
  const hold=(req:any,res:any)=>{if(new URL(req.url,'http://fixture.invalid').pathname!=='/api/store/products/'+productA)return;server.removeListener('request',hold);const end=res.end;res.end=function(...args:any[]){release=()=>end.apply(this,args);entered();return this;};};server.prependListener('request',hold);
  await page.getByTestId('store-product-'+productA).locator('h3 button').click();let heldTimer:ReturnType<typeof setTimeout>|undefined;try{await Promise.race([held,new Promise((_,reject)=>heldTimer=setTimeout(()=>reject(Error('Actual detail response did not reach the controlled boundary')),5000))]);}finally{clearTimeout(heldTimer);}await page.getByRole('button',{name:'Ürün incelemesini kapat'}).click();await page.getByTestId('store-product-'+productB).locator('h3 button').click();await page.getByRole('dialog').getByText('Sentetik Önizleme B',{exact:true}).waitFor();release();await page.waitForFunction(()=>(globalThis as any).__closedProbe.lateParsed===1);assert.equal(await page.evaluate(()=>(globalThis as any).__closedProbe.ignoredAborts),1);assert.equal(await page.getByRole('dialog').getByText('Sentetik Önizleme A',{exact:true}).count(),0);
  assert.ok(requests.every(url=>!url.includes('/store/checkout')&&!url.includes('/store/cart-products')&&!url.includes('/store/contact')));assert.deepEqual(await page.evaluate(()=>({reads:(globalThis as any).__closedProbe.reads,writes:(globalThis as any).__closedProbe.writes,values:(globalThis as any).__closedProbe.values()})),{reads:0,writes:0,values:keys});assert.deepEqual(problems,[]);assert.equal(await warehouse(),before);assert.equal(providerCalls,0);
  console.info('CLOSED_BROWSER '+JSON.stringify({status:'PASS',nativeImageDecoded:true,stockAvailable:11,suspendedAvailable:0,lateDetailRejected:true,realLateBodyParsedAfterIgnoredAbort:true,sessionReads:0,sessionWrites:0,externalRequests:0,providerCalls,warehouseUnchanged:true,whatsappLinkOnly:true,onlinePaymentEnabled:false,browserVersion:browser.version(),platform:process.platform,syntheticWindowsExecution:process.platform==='win32',realInstallationAcceptance:false}));
 }finally{await context?.close();await browser.close();}
});
