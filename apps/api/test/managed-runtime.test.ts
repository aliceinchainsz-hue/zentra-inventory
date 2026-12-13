import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import pg from 'pg';
import {Db} from '../src/db.js';
import {settings} from '../src/config.js';
import {DatabaseCredentialVault} from '../src/database-credential-vault.js';
import {VaultTrendyolRuntime} from '../src/channel-runtime.js';
import {TrendyolClient,TrendyolError,type TrendyolSettings} from '../src/channels/index.js';
import type {ProviderSecrets} from '../src/integration-secret-crypto.js';
import type {Actor} from '../src/auth.js';
import {ZENTRA_COMPANY_ID} from '../src/company-boundary.js';
import {syntheticIntegration} from './fixtures/integration-binding.js';
import {testDatabasePort} from './integration-test-port.js';

const enabled=process.env.ZENTRA_INTEGRATION_TEST==='true';
const identity={companyId:ZENTRA_COMPANY_ID,environment:'stage' as const,sellerId:'123'};
const flags=['TRENDYOL_WRITES_ENABLED','TRENDYOL_ORDER_INGEST_ENABLED','TRENDYOL_MANAGED_WRITES_ENABLED','TRENDYOL_MANAGED_ORDER_INGEST_ENABLED'] as const;
const noWrites={operations:[],barcodes:[]};
const scope=(beforeWrite?:()=>Promise<void>)=>({operations:['updateInventory'],barcodes:['SYNTHETIC-NEW-A','SYNTHETIC-NEW-B'],...(beforeWrite?{beforeWrite}:{})});
const disabled=(error:unknown)=>error instanceof TrendyolError&&error.code==='WRITES_DISABLED';
globalThis.fetch=async()=>{throw new Error('Real network access is forbidden in managed runtime tests');};
type Fixture={db:Db;actor:Actor;vault:DatabaseCredentialVault;runtime:VaultTrendyolRuntime;calls:{network:number;created:number;destroyed:number};hooks:{secret?:()=>Promise<void>;quota?:()=>Promise<void>};configurations:Array<{writesEnabled:boolean;operations:readonly string[]}>;grant:(overrides?:Record<string,unknown>)=>Promise<unknown>};
async function isolated(run:(fixture:Fixture)=>Promise<void>){
 const url=new URL(settings.databaseUrl);assert.equal(url.hostname,'127.0.0.1');assert.match(url.pathname,/^\/zentra_test_[0-9]+$/);assert.equal(Number(url.port),testDatabasePort());assert.equal(process.env.INVENTORY_MANAGED_CHANNELS_MODE,'new-products');assert.equal(settings.closedPreview,false);
 const saved=Object.fromEntries(flags.map(key=>[key,process.env[key]]));for(const key of flags)process.env[key]='false';
 const owner=new pg.Pool({connectionString:url.href}),schema='zn_managed_runtime_'+randomUUID().replaceAll('-',''),master=Buffer.alloc(32,93);let db:Db|undefined,vault:DatabaseCredentialVault|undefined,runtime:VaultTrendyolRuntime|undefined;
 try{
  await owner.query('CREATE SCHEMA '+schema);db=Object.create(Db.prototype) as Db;Object.defineProperty(db,'pool',{value:new pg.Pool({connectionString:url.href,max:10,options:'-c search_path='+schema})});
  const dir=new URL('../migrations/',import.meta.url);for(const name of(await readdir(dir)).filter(name=>name.endsWith('.sql')).sort())await db.query(await readFile(new URL(name,dir),'utf8'));
  await syntheticIntegration(db);await db.query("INSERT INTO inventory_integrations(provider,company_id,environment,seller_id) VALUES('trendyol',$1,'stage','123')",[identity.companyId]);
  const actor:Actor={id:randomUUID(),email:randomUUID()+'@example.invalid',name:'Synthetic managed runtime admin',role:'admin'};await db.query("INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,'not-a-login-hash','admin')",[actor.id,actor.email,actor.name]);
  vault=new DatabaseCredentialVault(db,{identity,activeKeyId:'synthetic-managed-runtime',keys:new Map([['synthetic-managed-runtime',master]]),verifiedHttps:()=>true});
  const challenge=await vault.prepare(actor.id,0);await vault.submit({...identity,actorId:actor.id,challengeId:challenge.challengeId,version:0,action:'store',apiKey:'synthetic-managed-runtime-key',apiSecret:'synthetic-managed-runtime-secret'});
  const calls={network:0,created:0,destroyed:0},hooks:Fixture['hooks']={},configurations:Fixture['configurations']=[];
  const scopedVault={identity,withCredentials:<T>(actorId:string,use:(value:ProviderSecrets)=>Promise<T>)=>vault!.withCredentials(actorId,async value=>{await hooks.secret?.();return use(value);})};
  runtime=new VaultTrendyolRuntime(db,scopedVault,(configuration:TrendyolSettings)=>{
   calls.created++;configurations.push({writesEnabled:configuration.writesEnabled,operations:[...(configuration.writeScope?.operations??[])]});
   const client=new TrendyolClient({...configuration,quotaGate:{async acquire(){await hooks.quota?.();}}},(async()=>{calls.network++;return new Response(JSON.stringify({categories:[],content:[],totalElements:0,batchRequestId:'synthetic-runtime-batch'}));}) as typeof fetch);
   const destroy=client.destroy.bind(client);client.destroy=()=>{calls.destroyed++;destroy();};return client;
  });
  const grant=async(overrides:Record<string,unknown>={})=>runtime!.authorize({version:(await runtime!.status()).version,readsEnabled:true,writesEnabled:true,ordersEnabled:true,cutoverAt:Date.now()-3600000,reviewedAccount:true,reviewedExternalAccess:true,reviewedLiveWrites:true,reviewedOrderStockEffects:true,...overrides},actor,randomUUID());
  // The cutoff is immutable. All subsequent grants reuse its first synthetic value.
  const cutoff=Date.now()-3600000;
  await run({db,actor,vault,runtime,calls,hooks,configurations,grant:overrides=>grant({cutoverAt:cutoff,...overrides})});
 }finally{
  runtime?.close();vault?.destroy();master.fill(0);await db?.onModuleDestroy();assert.match(schema,/^zn_managed_runtime_[a-f0-9]{32}$/);await owner.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await owner.end();
  for(const key of flags){if(saved[key]===undefined)delete process.env[key];else process.env[key]=saved[key];}
 }
}
function enableManaged(){process.env.TRENDYOL_MANAGED_WRITES_ENABLED='true';process.env.TRENDYOL_MANAGED_ORDER_INGEST_ENABLED='true';}

test('a full stored grant and vault record leave managed and generic writes/orders default-off',{skip:!enabled},()=>isolated(async f=>{
 await f.grant();const state=await f.runtime.status();assert.equal(state.credentialsConfigured,true);assert.equal(state.readsEnabled,true);assert.equal(state.managedWritesEnabled,false);assert.equal(state.managedOrdersEnabled,false);assert.equal(state.writesEnabled,false);assert.equal(state.ordersEnabled,false);
 await assert.rejects(f.runtime.withManagedClient('write',scope(),c=>c.updateInventory([{barcode:'SYNTHETIC-NEW-A',quantity:1}])));await assert.rejects(f.runtime.withManagedClient('orders',noWrites,c=>c.getCategories()));await assert.rejects(f.runtime.withClient('write',c=>c.updateInventory([{barcode:'SYNTHETIC-OLD',quantity:0}])));await assert.rejects(f.runtime.withClient('orders',c=>c.getCategories()));assert.equal(f.calls.created,0);assert.equal(f.calls.network,0);
}));

test('managed flags enable only the new scoped client; read/order callbacks never receive write capability',{skip:!enabled},()=>isolated(async f=>{
 await f.grant();enableManaged();const state=await f.runtime.status();assert.equal(state.managedWritesEnabled,true);assert.equal(state.managedOrdersEnabled,true);assert.equal(state.writesEnabled,false);assert.equal(state.ordersEnabled,false);
 process.env.TRENDYOL_WRITES_ENABLED='true';process.env.TRENDYOL_ORDER_INGEST_ENABLED='true';assert.equal((await f.runtime.status()).writesEnabled,false);assert.equal((await f.runtime.status()).ordersEnabled,false);
 await assert.rejects(f.runtime.withClient('write',c=>c.updateInventory([{barcode:'SYNTHETIC-OLD',quantity:0}])));await assert.rejects(f.runtime.withClient('orders',c=>c.getCategories()));
 for(const purpose of ['read','orders'] as const){await f.runtime.withManagedClient(purpose,noWrites,async c=>{await c.getCategories();await assert.rejects(c.updateInventory([{barcode:'SYNTHETIC-NEW-A',quantity:1}]),disabled);});assert.equal(f.configurations.at(-1)!.writesEnabled,false);}
 let beforeWrite=0;await f.runtime.withManagedClient('write',scope(async()=>{beforeWrite++;}),async c=>{await c.updateInventory([{barcode:'SYNTHETIC-NEW-A',quantity:1},{barcode:'SYNTHETIC-NEW-B',quantity:2}]);await assert.rejects(c.updateInventory([{barcode:'SYNTHETIC-OLD',quantity:0}]),disabled);await assert.rejects(c.updatePrices([{barcode:'SYNTHETIC-NEW-A',listPrice:10,salePrice:10}]),disabled);});
 assert.equal(beforeWrite,2);assert.equal(f.calls.network,3);assert.equal(f.calls.created,3);assert.equal(f.calls.destroyed,3);assert.equal(f.configurations.at(-1)!.writesEnabled,true);assert.deepEqual(f.configurations.at(-1)!.operations,['updateInventory']);
}));

test('raw scope, pause, queue pause, current capabilities, recovery and shutdown independently close managed gates',{skip:!enabled},()=>isolated(async f=>{
 await f.grant();enableManaged();
 await assert.rejects(f.db.query("UPDATE integration_runtime_settings SET reads_enabled=false WHERE provider='trendyol'"));await f.db.query("UPDATE integration_runtime_settings SET reads_enabled=false,writes_enabled=false,orders_enabled=false WHERE provider='trendyol'");let state=await f.runtime.status();assert.equal(state.managedWritesEnabled,false);assert.equal(state.managedOrdersEnabled,false);await f.db.query("UPDATE integration_runtime_settings SET reads_enabled=true,writes_enabled=true,orders_enabled=true WHERE provider='trendyol'");
 await f.runtime.pause(true,f.actor,randomUUID());state=await f.runtime.status();assert.equal(state.managedWritesEnabled,false);assert.equal(state.managedOrdersEnabled,false);await assert.rejects(f.runtime.withManagedClient('read',noWrites,c=>c.getCategories()));await f.runtime.pause(false,f.actor,randomUUID());
 await f.db.query("INSERT INTO system_state(key,value) VALUES('trendyol_sync_paused','true')");state=await f.runtime.status();assert.equal(state.managedWritesEnabled,false);assert.equal(state.managedOrdersEnabled,true);await f.db.query("DELETE FROM system_state WHERE key='trendyol_sync_paused'");
 await f.db.query('UPDATE users SET capability_overrides=$2 WHERE id=$1',[f.actor.id,JSON.stringify({'channel.publish':false,'stock.adjust':false})]);state=await f.runtime.status();assert.equal(state.managedWritesEnabled,false);assert.equal(state.managedOrdersEnabled,false);await f.db.query('UPDATE users SET capability_overrides=NULL,active=false WHERE id=$1',[f.actor.id]);state=await f.runtime.status();assert.equal(state.authorized,false);assert.equal(state.managedWritesEnabled,false);assert.equal(state.managedOrdersEnabled,false);await f.db.query('UPDATE users SET active=true WHERE id=$1',[f.actor.id]);
 await f.db.query("UPDATE system_state SET value='true' WHERE key='recovery_mode'");state=await f.runtime.status();assert.equal(state.reason,'recovery_mode');assert.equal(state.managedWritesEnabled,false);assert.equal(state.managedOrdersEnabled,false);await assert.rejects(f.runtime.withManagedClient('write',scope(),c=>c.updateInventory([{barcode:'SYNTHETIC-NEW-A',quantity:1}])));await f.db.query("UPDATE system_state SET value='false' WHERE key='recovery_mode'");
 const inactive=new VaultTrendyolRuntime(f.db,f.vault,()=>{throw new Error('No client for inactive profile');},{activationAllowed:()=>false});assert.equal((await inactive.status()).managedWritesEnabled,false);assert.equal((await inactive.status()).managedOrdersEnabled,false);inactive.close();
 f.runtime.close();assert.equal((await f.runtime.status()).reason,'runtime_shutdown');await assert.rejects(f.runtime.withManagedClient('orders',noWrites,c=>c.getCategories()));assert.equal(f.calls.created,0);assert.equal(f.calls.network,0);
}));

test('consent-version change during asynchronous vault access prevents client construction',{skip:!enabled},()=>isolated(async f=>{
 await f.grant();enableManaged();f.hooks.secret=async()=>{await f.db.query("UPDATE integration_runtime_settings SET version=version+1 WHERE provider='trendyol'");};
 await assert.rejects(f.runtime.withManagedClient('write',scope(),c=>c.updateInventory([{barcode:'SYNTHETIC-NEW-A',quantity:1}])));assert.equal(f.calls.created,0);assert.equal(f.calls.network,0);
}));

test('pause during quota wait prevents the prepared write and always destroys the scoped client',{skip:!enabled},()=>isolated(async f=>{
 await f.grant();enableManaged();let beforeWrite=0;f.hooks.quota=async()=>{await f.runtime.pause(true,f.actor,randomUUID());};
 await assert.rejects(f.runtime.withManagedClient('write',scope(async()=>{beforeWrite++;}),c=>c.updateInventory([{barcode:'SYNTHETIC-NEW-A',quantity:1}])),disabled);assert.equal(beforeWrite,1);assert.equal(f.calls.network,0);assert.equal(f.calls.created,1);assert.equal(f.calls.destroyed,1);
}));

test('raw write-scope revocation before request and vault revocation invalidate an already constructed client',{skip:!enabled},()=>isolated(async f=>{
 await f.grant();enableManaged();
 await f.runtime.withManagedClient('write',scope(),async c=>{await f.db.query("UPDATE integration_runtime_settings SET writes_enabled=false WHERE provider='trendyol'");await assert.rejects(c.updateInventory([{barcode:'SYNTHETIC-NEW-A',quantity:1}]),disabled);});
 await f.db.query("UPDATE integration_runtime_settings SET writes_enabled=true WHERE provider='trendyol'");
 await f.runtime.withManagedClient('read',noWrites,async c=>{const state=await f.vault.status(f.actor.id),challenge=await f.vault.prepare(f.actor.id,state.version,'revoke');await f.vault.revoke({...identity,actorId:f.actor.id,challengeId:challenge.challengeId,version:state.version,action:'revoke'});await assert.rejects(c.getCategories(),disabled);});
 const state=await f.runtime.status();assert.equal(state.credentialsConfigured,false);assert.equal(state.managedWritesEnabled,false);assert.equal(state.managedOrdersEnabled,false);assert.equal(f.calls.network,0);assert.equal(f.calls.created,2);assert.equal(f.calls.destroyed,2);
}));

test('beforeWrite cohort guard rejection cannot reach transport and cannot leak the client after callback return',{skip:!enabled},()=>isolated(async f=>{
 await f.grant();enableManaged();let escaped:TrendyolClient|undefined;
 await assert.rejects(f.runtime.withManagedClient('write',scope(async()=>{throw new Error('Synthetic cohort revision changed');}),async c=>{escaped=c;return c.updateInventory([{barcode:'SYNTHETIC-NEW-A',quantity:1}]);}),/cohort revision changed/);
 assert.equal(f.calls.network,0);assert.equal(f.calls.created,1);assert.equal(f.calls.destroyed,1);await assert.rejects(escaped!.getCategories(),error=>error instanceof TrendyolError&&error.code==='CONFIGURATION');
}));
