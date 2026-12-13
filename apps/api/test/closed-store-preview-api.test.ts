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

// API-only half of the closed store preview: no storefront build, runs in the default
// integration suite. The browser half stays in closed-store-preview.test.ts (optional).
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
 
 const apiPort=Number(required('ZENTRA_CLOSED_API_PORT'));assert.ok(Number.isInteger(apiPort)&&apiPort>1023&&apiPort<65536&&![54329,54332,54339,64683,4100].includes(apiPort));
 temp=await mkdtemp(join(tmpdir(),'zn-closed-store-'));settings.companyFilesRoot=temp;
 for(const id of [ZENTRA_COMPANY_ID,otherId]){await mkdir(join(temp,id,'images'),{recursive:true});await writeFile(join(temp,id,'images','synthetic.png'),id===ZENTRA_COMPANY_ID?pixel:Buffer.from('foreign-company-synthetic-bytes'));}

 await syntheticIntegration(db);
 for(const [id,variant,name,balance,reserved,allocated,safety,suspended,sku] of [[productA,variantA,'Sentetik Önizleme A',17,2,3,1,false,'PREVIEW-A'],[productB,variantB,'Sentetik Önizleme B',20,0,0,0,true,'PREVIEW-B']] as const){
  await db.query("INSERT INTO products(id,name,description,brand,category,model_code,status,website_published,images) VALUES($1,$2,'Yalnız sentetik önizleme','Sentetik marka','Sentetik kategori',$3,'active',true,'[\"/images/synthetic.png\"]')",[id,name,sku]);
  await db.query("INSERT INTO variants(id,product_id,sku,barcode,options,price_cents,list_price_cents,vat_rate,origin) VALUES($1,$2,$3,$4,'{}',2000,2500,20,'TR')",[variant,id,sku,sku+'-BAR']);
  await db.query('INSERT INTO inventory_balances(variant_id,balance,reserved,allocated,safety,suspended) VALUES($1,$2,$3,$4,$5,$6)',[variant,balance,reserved,allocated,safety,suspended]);
 }
 const {bootstrap}=await import('../src/main.js');app=await bootstrap(apiPort,{approvedReadPort:port,credentialEntryPort:credential});origin=await app.getUrl();assert.equal(origin,'http://127.0.0.1:'+apiPort);
});
after(async()=>{try{await app?.close();}finally{try{await db?.onModuleDestroy();}finally{if(web)await new Promise<void>(done=>web.close(()=>done()));settings.companyFilesRoot=oldFiles;settings.origins.splice(0,settings.origins.length,...oldOrigins);if(temp){const parent=await realpath(tmpdir()),owned=await realpath(temp);assert.equal(dirname(owned),parent);assert.match(basename(owned),/^zn-closed-store-/);assert.ok(inside(parent,owned));await rm(owned,{recursive:true,force:true});}}}});

test('integrated module preserves both explicit ports while preview policy remains closed',{skip:!enabled},async()=>{
 assert.equal(app.get(APPROVED_READ_PORT),port);assert.equal(app.get(CREDENTIAL_ENTRY_PORT),credential);
 const policy=await(await fetch(origin+'/api/store/policy')).json();assert.deepEqual(policy,{companyId:ZENTRA_COMPANY_ID,closedPreview:true,salesEnabled:false,contactMode:'whatsapp',contactEnabled:true,onlinePaymentEnabled:false,whatsapp:{number:'900000000000'}});
});
test('catalog and repeated reads use warehouse B-R-A-S and suspended stock stays zero',{skip:!enabled},async()=>{
 const before=await warehouse();for(let i=0;i<2;i++){const data=await(await fetch(origin+'/api/store/products')).json();assert.equal(data.items.length,2);assert.equal(data.items.find((p:any)=>p.id===productA).variants[0].available,11);assert.equal(data.items.find((p:any)=>p.id===productB).variants[0].available,0);assert.deepEqual(data.items[0].images,['/images/synthetic.png']);}assert.equal(await warehouse(),before);
});
test('duplicate checkout, completion, read and contact requests stop before body parsing and DB writes',{skip:!enabled},async()=>{
 const before=await warehouse(),key=randomUUID();
 for(const path of ['/api/store/checkout','/api/store/checkout/'+randomUUID()+'/test-complete','/api/store/contact'])for(let i=0;i<2;i++){const res=await fetch(origin+path,{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},body:'{invalid-json'});assert.equal(res.status,503);assert.equal((await res.json()).code,'STORE_CLOSED_PREVIEW');}
 const res=await fetch(origin+'/api/store/checkout/'+randomUUID(),{headers:{'X-Zentra-Checkout-Token':randomBytes(32).toString('hex')}});assert.equal(res.status,503);
 const checkout=app.get(CheckoutService);await assert.rejects(checkout.create({},key));await assert.rejects(checkout.complete(randomUUID(),{},key));await assert.rejects(checkout.get(randomUUID(),randomBytes(32).toString('hex')));assert.equal(await checkout.expireTestReservations(),0);assert.equal(await warehouse(),before);
});
test('closed worker and explicitly injected read/transport cannot call providers or change stock',{skip:!enabled},async()=>{
 const before=await warehouse();assert.deepEqual(await app.get(SyncService).tick(),{processed:0});assert.equal((await new OrderPoller(db).tick()).status,'closed_preview');
 const read=app.get(ExternalReadService);assert.equal(await read.available(),false);await assert.rejects(read.read({}, {id:randomUUID(),email:'synthetic@example.invalid',name:'Synthetic',role:'admin'},randomUUID(),new AbortController().signal));
 let calls=0;const client=new TrendyolClient({sellerId:'123',key:'synthetic-test-only',secret:'synthetic-test-only',environment:'stage',writesEnabled:true},async()=>{calls++;throw Error('Unexpected transport');});
 await assert.rejects(client.getCategories());await assert.rejects(client.updateInventory([{barcode:'PREVIEW-A-BAR',quantity:50}]));assert.equal(calls,0);assert.equal(providerCalls,0);assert.equal(await warehouse(),before);
});
test('request company hints cannot switch catalog/image ownership and a mismatched DB is rejected',{skip:!enabled},async()=>{
 const before=await warehouse();const hints={'X-Company-Id':otherId};
 const policy=await(await fetch(origin+'/api/store/policy?companyId='+otherId,{headers:hints})).json();assert.equal(policy.companyId,ZENTRA_COMPANY_ID);
 const image=await fetch(origin+'/images/synthetic.png?companyId='+otherId,{headers:hints});assert.equal(image.status,200);assert.equal(digest(Buffer.from(await image.arrayBuffer())),digest(pixel));assert.equal((await fetch(origin+'/images/'+otherId+'/synthetic.png')).status,404);
 const prior=settings.companyId;let wrong:Db|undefined;try{settings.companyId=otherId;wrong=new Db();}finally{settings.companyId=prior;}try{await assert.rejects(wrong.companyProfile(),/COMPANY_DATABASE_MISMATCH/);await assert.rejects(wrong.query('SELECT * FROM products'),/COMPANY_DATABASE_MISMATCH/);}finally{await wrong.onModuleDestroy();}assert.equal(await warehouse(),before);
});
test('duplicate and older synthetic V2 observations never become warehouse stock',{skip:!enabled},async()=>{
 const before=await warehouse(),service=app.get(ExternalProductsService),page=approvedPage();page.content[0]!.productMainId='PREVIEW-A';page.content[0]!.variants[0]!.barcode='PREVIEW-A-BAR';page.content[0]!.variants[0]!.stockCode='PREVIEW-A';page.content[0]!.variants[0]!.stock.quantity=900;
 const results=await Promise.all([service.stageApprovedPage(identity,page,categoryRules),service.stageApprovedPage(identity,page,categoryRules)]);assert.ok(results.every(r=>r.items.some(v=>v.state==='already-local')));
 const fresh=approvedPage();Object.assign(fresh.content[0],{contentId:303,lastModifiedDate:2000});fresh.content[0]!.variants[0]!.barcode='SYNTHETIC-DRAFT';fresh.content[0]!.variants[1]!.barcode='SYNTHETIC-DRAFT-L';await service.stageApprovedPage(identity,fresh,categoryRules);const drafts=await service.list();
 const older=structuredClone(fresh);Object.assign(older.content[0],{lastModifiedDate:1000});older.content[0]!.variants[0]!.stock.quantity=999;await assert.rejects(service.stageApprovedPage(identity,older,categoryRules),/Eski sağlayıcı/);assert.deepEqual(await service.list(),drafts);assert.equal(await warehouse(),before);assert.equal(providerCalls,0);
});
