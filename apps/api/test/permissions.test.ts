import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import type { Request } from 'express';
import { ConflictException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { CAPABILITIES, effectiveCapabilities, normalizeCapabilityOverrides, requireCapability } from '../src/permissions.js';
import { AuthService, type Actor } from '../src/auth.js';
import { Db, hash } from '../src/db.js';
import { settings } from '../src/config.js';
import { InventoryService, movement } from '../src/inventory.js';
import { GoodsReceiptsService } from '../src/goods-receipts.js';
import { PriceUpdatesService } from '../src/price-updates.js';
import { PlatformPricesService } from '../src/platform-prices.js';
import { ProductEditsService } from '../src/product-edits.js';
import { VariantCorrectionsService } from '../src/variant-corrections.js';
import { VaultTrendyolRuntime } from '../src/channel-runtime.js';
import { syntheticIntegration } from './fixtures/integration-binding.js';
import { MappingService } from '../src/mapping.js';
import { SyncService } from '../src/sync.js';
import type { CreateReferenceData } from '../src/channels/index.js';

const enabled = process.env.ZENTRA_INTEGRATION_TEST === 'true';
test('null capability overrides preserve exact admin/operator defaults and explicit per-action choices',()=>{
 assert.deepEqual(effectiveCapabilities('admin',null),[...CAPABILITIES]);
 assert.deepEqual(effectiveCapabilities('operator',null),['catalog.edit','price.edit','channel.publish']);
 assert.deepEqual(effectiveCapabilities('operator',{'stock.adjust':true,'price.edit':false}),['catalog.edit','stock.adjust','channel.publish']);
 assert.deepEqual(effectiveCapabilities('admin',Object.fromEntries(CAPABILITIES.map(cap=>[cap,false]))),[]);
 assert.equal(normalizeCapabilityOverrides({}),null);
 assert.deepEqual(normalizeCapabilityOverrides({'stock.adjust':false,'catalog.edit':false}),{'catalog.edit':false,'stock.adjust':false});
});
test('unknown permissions and malformed stored booleans never fall back to a grant',()=>{
 for(const input of [{'users.admin':true},{'stock.adjust':'true'},[],true])assert.throws(()=>normalizeCapabilityOverrides(input));
 assert.throws(()=>effectiveCapabilities('admin',{'stock.adjust':'false'}),ForbiddenException);
 assert.throws(()=>effectiveCapabilities('owner',null),ForbiddenException);
});

async function isolated(run:(db:Db,auth:AuthService)=>Promise<void>,migrate=true){
 const url=new URL(settings.databaseUrl);assert.match(url.pathname,/^\/zentra_test_[0-9]+$/);assert.equal(url.hostname,'127.0.0.1');assert.ok([54329,54332,54339].includes(Number(url.port)));
 const schema='zn_permissions_test_'+randomUUID().replaceAll('-',''),admin=new pg.Pool({connectionString:settings.databaseUrl});let db:Db|undefined;
 try{
  await admin.query('CREATE SCHEMA '+schema);db=Object.create(Db.prototype)as Db;Object.defineProperty(db,'pool',{value:new pg.Pool({connectionString:settings.databaseUrl,options:'-c search_path='+schema})});
  await db.query(await readFile(new URL('../migrations/001_core.sql',import.meta.url),'utf8'));
  if(migrate)await db.query(await readFile(new URL('../migrations/015_user_permissions.sql',import.meta.url),'utf8'));
  await run(db,new AuthService(db));
 }finally{await db?.onModuleDestroy();assert.match(schema,/^zn_permissions_test_[a-f0-9]{32}$/);await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();}
}
async function user(db:Db,role:Actor['role']='operator',active=true):Promise<Actor>{const actor:Actor={id:randomUUID(),email:randomUUID()+'@example.invalid',name:'Synthetic permissions',role};await db.query('INSERT INTO users(id,email,name,password_hash,role,active)VALUES($1,$2,$3,$4,$5,$6)',[actor.id,actor.email,actor.name,'not-a-login-hash',role,active]);return actor;}
async function session(db:Db,actor:Actor){const token=randomUUID()+randomUUID();await db.query("INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at)VALUES($1,$2,$3,now()+interval '1 hour')",[hash(token),actor.id,randomUUID()]);return {cookies:{zn_session:token},method:'GET'}as unknown as Request;}
const permissionCount=async(db:Db,id:string)=>(await db.query("SELECT count(*)::int AS n FROM audit_logs WHERE action='users.permissions' AND entity_id=$1",[id])).rows[0].n;

test('permission migration preserves users and existing sessions without granting new authority',{skip:!enabled},async()=>isolated(async(db,auth)=>{
 const admin=await user(db,'admin'),operator=await user(db),request=await session(db,operator);
 await db.query(await readFile(new URL('../migrations/015_user_permissions.sql',import.meta.url),'utf8'));
 const rows=(await auth.listUsers()).items;assert.equal(rows.length,2);for(const row of rows){assert.equal(row.capabilityOverrides,null);assert.equal(row.accessVersion,1);}
 assert.deepEqual((await auth.session(request)).user.capabilities,['catalog.edit','price.edit','channel.publish']);
 assert.deepEqual(rows.find(row=>row.id===admin.id)?.capabilities,[...CAPABILITIES]);
 assert.equal((await db.query('SELECT count(*)::int AS n FROM sessions')).rows[0].n,1);
 assert.equal((await db.query('SELECT count(*)::int AS n FROM audit_logs')).rows[0].n,0);
},false));

test('capability checks ignore cached admin roles and grants, absent foreign actors and inactive users',{skip:!enabled},async()=>isolated(async(db)=>{
 const target=await user(db),inactive=await user(db,'admin',false);
 await assert.rejects(()=>requireCapability(db,{...target,role:'admin',capabilities:[...CAPABILITIES]},'stock.adjust'),ForbiddenException);
 await assert.rejects(()=>requireCapability(db,{...target,id:randomUUID(),role:'admin'},'catalog.edit'),ForbiddenException);
 await assert.rejects(()=>requireCapability(db,inactive,'catalog.edit'),ForbiddenException);
 await db.query('UPDATE users SET capability_overrides=$2 WHERE id=$1',[target.id,JSON.stringify({'price.edit':false})]);
 await assert.rejects(()=>requireCapability(db,{...target,capabilities:[...CAPABILITIES]},'price.edit'),ForbiddenException);
 await requireCapability(db,target,'catalog.edit');
}));

test('only a currently active administrator can change permissions or replay an old change',{skip:!enabled},async()=>isolated(async(db,auth)=>{
 const admin=await user(db,'admin'),operator=await user(db),inactive=await user(db,'admin',false),target=await user(db);
 const body={accessVersion:1,capabilityOverrides:{'stock.adjust':true}};
 for(const actor of [operator,{...operator,role:'admin' as const},inactive,{...admin,id:randomUUID()}])await assert.rejects(()=>auth.updatePermissions(target.id,body,actor,randomUUID()),ForbiddenException);
 const key=randomUUID();await auth.updatePermissions(target.id,body,admin,key);
 await db.query("UPDATE users SET role='operator' WHERE id=$1",[admin.id]);
 await assert.rejects(()=>auth.updatePermissions(target.id,body,admin,key),ForbiddenException);
 assert.equal(await permissionCount(db,target.id),1);
}));

test('permission changes revoke only target sessions, expose actual capabilities and preserve unrelated accounts',{skip:!enabled},async()=>isolated(async(db,auth)=>{
 const admin=await user(db,'admin'),target=await user(db),other=await user(db),own=await session(db,admin),one=await session(db,target),two=await session(db,target),unrelated=await session(db,other);
 const result=await auth.updatePermissions(target.id,{accessVersion:1,capabilityOverrides:{'stock.adjust':true,'price.edit':false}},admin,randomUUID());
 assert.equal(result.changed,true);assert.equal(result.revokedSessions,2);assert.equal(result.user.accessVersion,2);
 assert.deepEqual(result.user.capabilities,['catalog.edit','stock.adjust','channel.publish']);
 for(const request of [one,two])await assert.rejects(()=>auth.session(request),UnauthorizedException);
 assert.equal((await auth.session(own)).user.id,admin.id);assert.equal((await auth.session(unrelated)).user.id,other.id);
 assert.deepEqual((await auth.session(await session(db,target))).user.capabilities,result.user.capabilities);
 const detail=(await db.query("SELECT detail FROM audit_logs WHERE action='users.permissions' AND entity_id=$1",[target.id])).rows[0].detail;
 assert.deepEqual(detail.before.capabilities,['catalog.edit','price.edit','channel.publish']);assert.deepEqual(detail.after.capabilities,result.user.capabilities);assert.equal(detail.revokedSessions,2);
 assert.ok(!JSON.stringify(detail).includes('token'));assert.ok(!JSON.stringify(detail).includes('password'));
}));

test('idempotent original permission receipt cannot overwrite a newer access change or revoke its new session',{skip:!enabled},async()=>isolated(async(db,auth)=>{
 const admin=await user(db,'admin'),target=await user(db),key=randomUUID(),body={accessVersion:1,capabilityOverrides:{'price.edit':false}};
 const first=await auth.updatePermissions(target.id,body,admin,key);
 await auth.updatePermissions(target.id,{accessVersion:2,capabilityOverrides:null},admin,randomUUID());const request=await session(db,target);
 assert.deepEqual(await auth.updatePermissions(target.id.toUpperCase(),body,admin,key),first);
 assert.deepEqual((await auth.session(request)).user.capabilities,['catalog.edit','price.edit','channel.publish']);
 assert.equal((await auth.listUsers()).items.find(row=>row.id===target.id)?.accessVersion,3);assert.equal(await permissionCount(db,target.id),2);
 await assert.rejects(()=>auth.updatePermissions(target.id,{...body,capabilityOverrides:{'price.edit':true}},admin,key),error=>error instanceof ConflictException&&(error.getResponse()as{code:string}).code==='IDEMPOTENCY_CONFLICT');
}));

test('stale and concurrent permission reviews reject without silently overwriting or broad session revocation',{skip:!enabled},async()=>isolated(async(db,auth)=>{
 const admin=await user(db,'admin'),second=await user(db,'admin'),target=await user(db),other=await user(db),request=await session(db,other);
 const outcomes=await Promise.allSettled([auth.updatePermissions(target.id,{accessVersion:1,capabilityOverrides:{'price.edit':false}},admin,randomUUID()),auth.updatePermissions(target.id,{accessVersion:1,capabilityOverrides:{'channel.publish':false}},second,randomUUID())]);
 assert.equal(outcomes.filter(row=>row.status==='fulfilled').length,1);
 const rejected=outcomes.find(row=>row.status==='rejected');assert.ok(rejected?.status==='rejected'&&rejected.reason instanceof ConflictException);assert.equal(rejected.reason.getResponse().code,'USER_ACCESS_CHANGED');
 assert.equal(await permissionCount(db,target.id),1);assert.equal((await auth.session(request)).user.id,other.id);
 // A role edit also invalidates a previously loaded permission review.
 await auth.updateUserAccess(target.id,{role:'admin'},admin,randomUUID());
 await assert.rejects(()=>auth.updatePermissions(target.id,{accessVersion:2,capabilityOverrides:null},admin,randomUUID()),ConflictException);
}));

test('an administrator restricted from product actions retains user administration and final-admin protection',{skip:!enabled},async()=>isolated(async(db,auth)=>{
 const admin=await user(db,'admin'),target=await user(db),none=Object.fromEntries(CAPABILITIES.map(cap=>[cap,false]));
 await auth.updatePermissions(admin.id,{accessVersion:1,capabilityOverrides:none},admin,randomUUID());
 await assert.rejects(()=>requireCapability(db,admin,'catalog.edit'),ForbiddenException);
 const request=await session(db,admin);assert.deepEqual((await auth.require(request,true)).capabilities,[]);
 await auth.updatePermissions(target.id,{accessVersion:1,capabilityOverrides:{'price.edit':false}},admin,randomUUID());
 await assert.rejects(()=>auth.updateUserAccess(admin.id,{role:'operator'},admin,randomUUID()),ConflictException);
 await assert.rejects(()=>auth.updateUserAccess(admin.id,{active:false},admin,randomUUID()),ConflictException);
 assert.equal((await auth.listUsers()).items.filter(row=>row.active&&row.role==='admin').length,1);
}));

test('transactional capability lock serializes revocation after an already-authorized action',{skip:!enabled},async()=>isolated(async(db,auth)=>{
 const admin=await user(db,'admin'),target=await user(db);await auth.updatePermissions(target.id,{accessVersion:1,capabilityOverrides:{'stock.adjust':true}},admin,randomUUID());
 let entered!:()=>void,release!:()=>void;const ready=new Promise<void>(resolve=>{entered=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
 const action=db.tx(async c=>{await requireCapability(c,target,'stock.adjust',{lock:true});entered();await gate;await c.query("INSERT INTO audit_logs(id,actor_id,action,entity_id)VALUES($1,$2,'stock.permission-test',$3)",[randomUUID(),target.id,target.id]);});
 await ready;let finished=false;const revoke=auth.updatePermissions(target.id,{accessVersion:2,capabilityOverrides:{'stock.adjust':false}},admin,randomUUID()).then(result=>{finished=true;return result;});
 let blocked=false;
 try{
  for(let i=0;i<100;i++){const row=(await db.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE '%capability_overrides%FOR UPDATE%')AS blocked")).rows[0];if(row.blocked){blocked=true;break;}await new Promise(resolve=>setTimeout(resolve,10));}
  assert.equal(blocked,true);assert.equal(finished,false);
 }finally{release();}
 await action;await revoke;
 assert.equal((await db.query("SELECT count(*)::int AS n FROM audit_logs WHERE action='stock.permission-test'")).rows[0].n,1);
 await assert.rejects(()=>db.tx(c=>requireCapability(c,target,'stock.adjust',{lock:true})),ForbiddenException);
}));

test('permission updates validate exact input and no-op preserves sessions and access version',{skip:!enabled},async()=>isolated(async(db,auth)=>{
 const admin=await user(db,'admin'),target=await user(db),request=await session(db,target);
 for(const body of [{accessVersion:1,capabilityOverrides:{'users.admin':true}},{accessVersion:1,capabilityOverrides:{'stock.adjust':'true'}},{capabilityOverrides:null},{accessVersion:0,capabilityOverrides:null}])await assert.rejects(()=>auth.updatePermissions(target.id,body,admin,randomUUID()));
 await assert.rejects(()=>auth.updatePermissions(target.id,{accessVersion:1,capabilityOverrides:null},admin,undefined));
 const result=await auth.updatePermissions(target.id,{accessVersion:1,capabilityOverrides:{}},admin,randomUUID());assert.equal(result.changed,false);assert.equal(result.revokedSessions,0);assert.equal(result.user.accessVersion,1);assert.equal((await auth.session(request)).user.id,target.id);assert.equal(await permissionCount(db,target.id),0);
}));

test('existing stock, receipt, price, product and variant services reject revoked current capabilities before business writes or replay',{skip:!enabled},async()=>isolated(async(db,auth)=>{
 const admin=await user(db,'admin'),target=await user(db,'admin'),id=randomUUID(),key=randomUUID();
 await auth.updatePermissions(target.id,{accessVersion:1,capabilityOverrides:Object.fromEntries(CAPABILITIES.map(cap=>[cap,false]))},admin,randomUUID());
 const stock=new InventoryService(db),receipts=new GoodsReceiptsService(db),prices=new PriceUpdatesService(db),platform=new PlatformPricesService(db),products=new ProductEditsService(db),variants=new VariantCorrectionsService(db);
 const actions=[
  ()=>stock.adjust(id,{delta:1,reason:'Synthetic adjustment'},target,key),
  ()=>stock.safety(id,{quantity:1,reason:'Synthetic buffer'},target,key),
  ()=>stock.allocate(id,{quantity:1,reason:'Synthetic allocation'},target,key),
  ()=>stock.resolveIssue(id,{reason:'Synthetic issue resolution'},target),
  ()=>receipts.receive({reason:'Synthetic receipt',lines:[{variantId:id,quantity:1,inventoryVersion:1,reviewToken:'a'.repeat(64)}]},target,key),
  ()=>receipts.attempt(target,key),
  ()=>prices.update(id,{version:1,priceCents:1000,listPriceCents:1000},target,key),
  ()=>prices.attempt(id,target,key),
  ()=>platform.update(id,{version:1,websitePriceCents:1000,websiteListPriceCents:1000,trendyolPriceCents:1000,trendyolListPriceCents:1000},target,key),
  ()=>platform.attempt(id,target,key),
  ()=>products.update(id,{version:1,name:'Synthetic product'},target,key),
  ()=>products.attempt(id,target,key),
  ()=>variants.update(id,{version:1,productVersion:1,sku:'SYNTHETIC',barcode:'123',options:{}},target,key),
  ()=>variants.attempt(id,target,key),
 ];
 for(const action of actions)await assert.rejects(action,ForbiddenException);
 assert.equal((await db.query('SELECT count(*)::int AS n FROM idempotency_records')).rows[0].n,1);
 assert.equal((await db.query("SELECT count(*)::int AS n FROM audit_logs WHERE action<>'users.permissions'")).rows[0].n,0);
 for(const table of ['products','variants','inventory_movements'])assert.equal((await db.query('SELECT count(*)::int AS n FROM '+table)).rows[0].n,0);
}));

test('an explicitly stock-authorized operator can adjust, buffer, allocate and receive; revocation blocks original receipt reads',{skip:!enabled},async()=>isolated(async(db,auth)=>{
 const admin=await user(db,'admin'),operator=await user(db),productId=randomUUID(),variantId=randomUUID();
 await db.query('INSERT INTO products(id,name,brand,category,model_code)VALUES($1,$2,$3,$4,$5)',[productId,'Synthetic stock permissions','Synthetic','Synthetic',randomUUID()]);
 await db.query('INSERT INTO variants(id,product_id,sku,barcode,price_cents,list_price_cents,vat_rate,origin)VALUES($1,$2,$3,$4,1000,1000,10,\'TR\')',[variantId,productId,randomUUID(),randomUUID()]);
 await db.query('INSERT INTO inventory_balances(variant_id)VALUES($1)',[variantId]);
 await db.tx(c=>movement(c,{variant_id:variantId,product_id:productId,balance:0,reserved:0,allocated:0,safety:0,suspended:false,version:1},'opening',5,productId,'Synthetic opening',admin.id));
 await auth.updatePermissions(operator.id,{accessVersion:1,capabilityOverrides:{'stock.adjust':true}},admin,randomUUID());
 const stock=new InventoryService(db),receipts=new GoodsReceiptsService(db);
 assert.equal((await stock.adjust(variantId,{delta:2,reason:'Synthetic count adjustment'},operator,randomUUID())).balance,7);
 await stock.safety(variantId,{quantity:1,reason:'Synthetic safety'},operator,randomUUID());
 await stock.allocate(variantId,{quantity:1,reason:'Synthetic allocation'},operator,randomUUID());
 const lookup=(await receipts.lookup({kind:'id',value:variantId},operator)).item,key=randomUUID();
 const result=await receipts.receive({reason:'Synthetic goods received',lines:[{variantId,quantity:1,inventoryVersion:lookup.inventoryVersion,reviewToken:lookup.reviewToken}]},operator,key);
 assert.equal(result.lines[0].balanceAfter,8);assert.equal((await receipts.attempt(operator,key)).state,'committed');
 await auth.updatePermissions(operator.id,{accessVersion:2,capabilityOverrides:{'stock.adjust':false}},admin,randomUUID());
 await assert.rejects(()=>receipts.attempt({...operator,role:'admin',capabilities:[...CAPABILITIES]},key),ForbiddenException);
 assert.equal((await db.query('SELECT balance FROM inventory_balances WHERE variant_id=$1',[variantId])).rows[0].balance,8);
}));

test('account or capability changes invalidate only their authorized integration scopes, including already-paused grants',{skip:!enabled},async()=>isolated(async(db,auth)=>{
 const admin=await user(db,'admin'),target=await user(db,'admin'),other=await user(db);
 for(const name of ['005_inventory_company.sql','006_company_integration.sql','014_channel_runtime.sql'])await db.query(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8'));
 const company=(await db.query('SELECT id FROM inventory_company WHERE singleton=true')).rows[0].id;
 await db.query("INSERT INTO inventory_integrations(provider,company_id,environment,seller_id)VALUES('trendyol',$1,'stage','123')",[company]);
 await db.query("INSERT INTO integration_runtime_settings(provider,company_id,environment,seller_id,reads_enabled,writes_enabled,orders_enabled,paused,authorized_by)VALUES('trendyol',$1,'stage','123',true,true,true,false,$2)",[company,target.id]);
 const grant=async()=>(await db.query('SELECT paused,version,authorized_by,reads_enabled,writes_enabled,orders_enabled FROM integration_runtime_settings')).rows[0];
 const expected=(paused:boolean,version:number,owner=target.id,enabled=false)=>({paused,version,authorized_by:owner,reads_enabled:enabled,writes_enabled:enabled,orders_enabled:enabled});
 const noop=await auth.updatePermissions(target.id,{accessVersion:1,capabilityOverrides:null},admin,randomUUID());assert.equal(noop.changed,false);assert.deepEqual(await grant(),expected(false,1,target.id,true));
 await auth.updateUserAccess(target.id,{active:false},admin,randomUUID());assert.deepEqual(await grant(),expected(true,2));
 await auth.updateUserAccess(target.id,{active:true},admin,randomUUID());assert.deepEqual(await grant(),expected(true,2));
 // Explicit reauthorization is represented only in this synthetic fixture.
 await db.query('UPDATE integration_runtime_settings SET paused=true,reads_enabled=true,writes_enabled=true,orders_enabled=true,version=version+1');
 await auth.updatePermissions(target.id,{accessVersion:3,capabilityOverrides:{'price.edit':false}},admin,randomUUID());assert.deepEqual(await grant(),expected(true,4));
 await db.query('UPDATE integration_runtime_settings SET paused=false,reads_enabled=true,writes_enabled=true,orders_enabled=true,version=version+1,authorized_by=$1',[admin.id]);
 await auth.updateUserAccess(other.id,{active:false},admin,randomUUID());assert.deepEqual(await grant(),expected(false,5,admin.id,true));
 const audit=(await db.query("SELECT detail FROM audit_logs WHERE action='users.permissions' AND entity_id=$1",[target.id])).rows[0].detail;assert.equal(audit.pausedIntegrations,1);
}));

async function runtimeFixture(db:Db,owner:Actor){
 for(const name of ['005_inventory_company.sql','006_company_integration.sql','009_integration_secret_vault.sql','014_channel_runtime.sql'])await db.query(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8'));
 await syntheticIntegration(db);
 const identity={companyId:(await db.companyProfile()).id,environment:'stage' as const,sellerId:'123'};
 await db.query("INSERT INTO inventory_integrations(provider,company_id,environment,seller_id)VALUES('trendyol',$1,'stage','123')",[identity.companyId]);
 // Presence metadata only: these deliberately invalid synthetic envelope bytes
 // can never be decrypted. The callback and client factory must never run.
 await db.query("INSERT INTO integration_secret_vault(provider,company_id,environment,seller_id,project_id,key_id,nonce,ciphertext,auth_tag)VALUES('trendyol',$1,'stage','123','zentra-inventory','synthetic-presence',$2,$3,$4)",[identity.companyId,Buffer.alloc(12),Buffer.alloc(1),Buffer.alloc(16)]);
 const runtime=new VaultTrendyolRuntime(db,{identity,withCredentials:async()=>{throw new Error('synthetic-test-must-not-decrypt');}},()=>{throw new Error('synthetic-test-must-not-contact-provider');});
 const cutoverAt=Date.now()-3600000;
 const authorize=async()=>runtime.authorize({version:(await runtime.status()).version,readsEnabled:true,writesEnabled:true,ordersEnabled:true,cutoverAt,reviewedAccount:true,reviewedExternalAccess:true,reviewedLiveWrites:true,reviewedOrderStockEffects:true},owner,randomUUID());
 const row=async()=>(await db.query('SELECT paused,version,reads_enabled,writes_enabled,orders_enabled FROM integration_runtime_settings')).rows[0];
 return {runtime,authorize,row};
}

test('capability revoke and regrant followed by real runtime resume cannot revive prior read, write or order scopes',{skip:!enabled},async()=>isolated(async(db,auth)=>{
 const admin=await user(db,'admin'),target=await user(db,'admin'),unrelated=await user(db),oldRequest=await session(db,target),otherRequest=await session(db,unrelated);
 const {runtime,authorize,row}=await runtimeFixture(db,target);
 try{
  await authorize();assert.deepEqual(await row(),{paused:false,version:1,reads_enabled:true,writes_enabled:true,orders_enabled:true});
  const key=randomUUID(),body={accessVersion:1,capabilityOverrides:{'channel.publish':false}};
  const revoked=await auth.updatePermissions(target.id,body,admin,key);assert.equal(revoked.revokedSessions,1);
  assert.deepEqual(await row(),{paused:true,version:2,reads_enabled:false,writes_enabled:false,orders_enabled:false});
  await assert.rejects(()=>auth.session(oldRequest),UnauthorizedException);assert.equal((await auth.session(otherRequest)).user.id,unrelated.id);
  const regrant=await auth.updatePermissions(target.id,{accessVersion:2,capabilityOverrides:null},admin,randomUUID());assert.equal(regrant.user.accessVersion,3);
  const newRequest=await session(db,target);
  assert.deepEqual(await auth.updatePermissions(target.id,body,admin,key),revoked);
  assert.equal((await auth.session(newRequest)).user.id,target.id);assert.equal((await row()).version,2);
  await runtime.pause(false,{...target,capabilities:[...CAPABILITIES]},randomUUID());
  assert.deepEqual(await row(),{paused:false,version:3,reads_enabled:false,writes_enabled:false,orders_enabled:false});
  const resumed=await runtime.status();assert.equal(resumed.authorized,true);assert.equal(resumed.credentialsConfigured,true);
  assert.deepEqual([resumed.readsEnabled,resumed.writesEnabled,resumed.ordersEnabled],[false,false,false]);
  for(const purpose of ['read','write','orders'] as const)await assert.rejects(()=>runtime.withClient(purpose,async()=>{throw new Error('disabled-scope-callback-must-not-run');}));
  assert.equal((await db.query("SELECT count(*)::int AS n FROM audit_logs WHERE action='integration.runtime.authorize'")).rows[0].n,1);
  await authorize();assert.deepEqual(await row(),{paused:false,version:4,reads_enabled:true,writes_enabled:true,orders_enabled:true});
  assert.equal((await db.query("SELECT count(*)::int AS n FROM audit_logs WHERE action='integration.runtime.authorize'")).rows[0].n,2);
 }finally{runtime.close();}
}));

test('grant invalidation, permission change and session revocation roll back together and one retried intent commits once',{skip:!enabled},async()=>isolated(async(db,auth)=>{
 const admin=await user(db,'admin'),target=await user(db,'admin'),operator=await user(db),request=await session(db,target),otherRequest=await session(db,operator);
 const {runtime,authorize,row}=await runtimeFixture(db,target);
 try{
  await authorize();const before=await row(),key=randomUUID(),body={accessVersion:1,capabilityOverrides:{'channel.publish':false}};
  await assert.rejects(()=>auth.updatePermissions(target.id,body,{...operator,role:'admin',capabilities:[...CAPABILITIES]},key),ForbiddenException);
  assert.deepEqual(await row(),before);assert.equal((await auth.session(request)).user.id,target.id);
  await db.query("CREATE FUNCTION reject_synthetic_session_delete() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'synthetic-session-delete-failure'; END$$");
  await db.query('CREATE TRIGGER synthetic_session_delete_failure BEFORE DELETE ON sessions FOR EACH ROW EXECUTE FUNCTION reject_synthetic_session_delete()');
  await assert.rejects(()=>auth.updatePermissions(target.id,body,admin,key),/synthetic-session-delete-failure/);
  assert.deepEqual(await row(),before);assert.equal((await auth.session(request)).user.id,target.id);assert.equal(await permissionCount(db,target.id),0);
  assert.equal((await auth.listUsers()).items.find(item=>item.id===target.id)?.accessVersion,1);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM idempotency_records WHERE scope LIKE 'user-permissions:%'")).rows[0].n,0);
  await db.query('DROP TRIGGER synthetic_session_delete_failure ON sessions');
  const receipt=await auth.updatePermissions(target.id,body,admin,key);assert.equal(receipt.revokedSessions,1);
  assert.deepEqual(await row(),{paused:true,version:2,reads_enabled:false,writes_enabled:false,orders_enabled:false});
  await assert.rejects(()=>auth.session(request),UnauthorizedException);assert.equal((await auth.session(otherRequest)).user.id,operator.id);
  assert.deepEqual(await auth.updatePermissions(target.id,body,admin,key),receipt);assert.equal((await row()).version,2);assert.equal(await permissionCount(db,target.id),1);
 }finally{runtime.close();}
}));

const mappingReferences:CreateReferenceData={categories:[{id:11,name:'Synthetic category',subCategories:[]}],brandIds:[5],brands:[{id:5,name:'Synthetic'}],attributesByCategory:{11:[]},valuesByAttribute:{}};
const mappingInput={mapping:{categoryId:11,brandId:5,attributes:[]},version:1};
async function mappingFixture(db:Db,published=false){
 const productId=randomUUID(),variantId=randomUUID();
 await db.query('INSERT INTO products(id,name,description,brand,category,model_code,images,trendyol_desired)VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[productId,'Synthetic mapping','Synthetic mapping only','Synthetic','Synthetic',randomUUID(),JSON.stringify(['https://images.example.invalid/synthetic.jpg']),published]);
 await db.query("INSERT INTO variants(id,product_id,sku,barcode,price_cents,list_price_cents,vat_rate,origin)VALUES($1,$2,$3,$4,1000,1000,10,'TR')",[variantId,productId,randomUUID(),randomUUID()]);
 await db.query('INSERT INTO inventory_balances(variant_id,balance)VALUES($1,5)',[variantId]);await db.query('INSERT INTO channel_listings(variant_id)VALUES($1)',[variantId]);
 const sync=new SyncService(db);sync.references=async()=>mappingReferences;
 const state=async()=>({product:(await db.query('SELECT version,trendyol_desired FROM products WHERE id=$1',[productId])).rows[0],variant:(await db.query('SELECT version FROM variants WHERE id=$1',[variantId])).rows[0],listing:(await db.query('SELECT mapping FROM channel_listings WHERE variant_id=$1',[variantId])).rows[0],balance:(await db.query('SELECT balance,reserved,allocated,safety,version,suspended FROM inventory_balances WHERE variant_id=$1',[variantId])).rows[0],jobs:(await db.query('SELECT kind,product_id,variant_id,target_version FROM sync_jobs ORDER BY id')).rows,audits:(await db.query("SELECT action,entity_id FROM audit_logs WHERE action='trendyol.mapping' ORDER BY id")).rows});
 return {productId,variantId,sync,mapping:new MappingService(db,sync),state};
}

test('mapping requires a currently active administrator even with a forged cached admin or explicit publish grant',{skip:!enabled},async()=>isolated(async(db)=>{
 const operator=await user(db),inactive=await user(db,'admin',false),fixture=await mappingFixture(db,true),before=await fixture.state();
 await db.query('UPDATE users SET capability_overrides=$2 WHERE id=$1',[operator.id,JSON.stringify({'channel.publish':true})]);
 for(const actor of [{...operator,role:'admin' as const,capabilities:[...CAPABILITIES]},inactive,{...inactive,id:randomUUID(),role:'admin' as const}])await assert.rejects(()=>fixture.mapping.save(fixture.variantId,mappingInput,actor),ForbiddenException);
 assert.deepEqual(await fixture.state(),before);
}));

test('mapping rechecks account revocation completed while reference loading was held before writing',{skip:!enabled},async()=>isolated(async(db,auth)=>{
 const admin=await user(db,'admin'),target=await user(db,'admin'),request=await session(db,target),fixture=await mappingFixture(db,true),before=await fixture.state();
 let ready!:()=>void,release!:(value:CreateReferenceData)=>void;const entered=new Promise<void>(resolve=>{ready=resolve;}),gate=new Promise<CreateReferenceData>(resolve=>{release=resolve;});
 fixture.sync.references=async()=>{ready();return gate;};
 const outcome=fixture.mapping.save(fixture.variantId,mappingInput,target).then(value=>({value}),error=>({error}));
 await entered;try{await auth.updateUserAccess(target.id,{active:false},admin,randomUUID());}finally{release(mappingReferences);}
 const result=await outcome;assert.ok('error' in result&&result.error instanceof ForbiddenException);
 assert.deepEqual(await fixture.state(),before);await assert.rejects(()=>auth.session(request),UnauthorizedException);
}));

test('mapping cannot enqueue publication after publish scope was revoked during reference loading',{skip:!enabled},async()=>isolated(async(db,auth)=>{
 const admin=await user(db,'admin'),target=await user(db,'admin'),fixture=await mappingFixture(db,true),before=await fixture.state();
 let ready!:()=>void,release!:(value:CreateReferenceData)=>void;const entered=new Promise<void>(resolve=>{ready=resolve;}),gate=new Promise<CreateReferenceData>(resolve=>{release=resolve;});fixture.sync.references=async()=>{ready();return gate;};
 const outcome=fixture.mapping.save(fixture.variantId,mappingInput,{...target,capabilities:[...CAPABILITIES]}).then(value=>({value}),error=>({error}));
 await entered;try{await auth.updatePermissions(target.id,{accessVersion:1,capabilityOverrides:{'channel.publish':false}},admin,randomUUID());}finally{release(mappingReferences);}
 const result=await outcome;assert.ok('error' in result&&result.error instanceof ForbiddenException);assert.deepEqual(await fixture.state(),before);
}));

test('mapping stays admin-only without publication scope for an unpublished product, and reviewed retries retain version conflict behavior',{skip:!enabled},async()=>isolated(async(db,auth)=>{
 const admin=await user(db,'admin'),target=await user(db,'admin'),fixture=await mappingFixture(db);
 await auth.updatePermissions(target.id,{accessVersion:1,capabilityOverrides:{'channel.publish':false}},admin,randomUUID());
 const before=await fixture.state(),result=await fixture.mapping.save(fixture.variantId,mappingInput,target),after=await fixture.state();
 assert.deepEqual(result.mapping,mappingInput.mapping);assert.equal(result.version,2);assert.equal(after.product.version,2);assert.equal(after.variant.version,2);assert.deepEqual(after.balance,before.balance);assert.equal(after.jobs.length,0);assert.equal(after.audits.length,1);
 await assert.rejects(()=>fixture.mapping.save(fixture.variantId,mappingInput,target),ConflictException);assert.deepEqual(await fixture.state(),after);
}));

test('mapping retains a user lock through an accepted publication enqueue; later revocation cannot interrupt the committed mapping transaction',{skip:!enabled},async()=>isolated(async(db,auth)=>{
 const admin=await user(db,'admin'),target=await user(db,'admin'),fixture=await mappingFixture(db,true),before=await fixture.state(),holder=await db.pool.connect();
 let accepted!:Promise<unknown>,revocation!:Promise<unknown>,finished=false;
 try{
  await holder.query('BEGIN');await holder.query('SELECT id FROM products WHERE id=$1 FOR UPDATE',[fixture.productId]);
  accepted=fixture.mapping.save(fixture.variantId,mappingInput,target);
  let mappingBlocked=false;for(let i=0;i<100;i++){if((await db.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE '%FROM products WHERE id=%FOR UPDATE%') AS blocked")).rows[0].blocked){mappingBlocked=true;break;}await new Promise(resolve=>setTimeout(resolve,10));}assert.equal(mappingBlocked,true);
  revocation=auth.updatePermissions(target.id,{accessVersion:1,capabilityOverrides:{'channel.publish':false}},admin,randomUUID()).then(result=>{finished=true;return result;});
  let revokeBlocked=false;for(let i=0;i<100;i++){if((await db.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE '%capability_overrides%FOR UPDATE%') AS blocked")).rows[0].blocked){revokeBlocked=true;break;}await new Promise(resolve=>setTimeout(resolve,10));}assert.equal(revokeBlocked,true);assert.equal(finished,false);
  await holder.query('COMMIT');await accepted;await revocation;
  const after=await fixture.state();assert.deepEqual(after.balance,before.balance);assert.deepEqual(after.jobs,[{kind:'publish',product_id:fixture.productId,variant_id:null,target_version:2}]);assert.equal(after.audits.length,1);assert.equal(after.product.version,2);assert.equal(after.variant.version,2);
  await assert.rejects(()=>fixture.mapping.save(fixture.variantId,{...mappingInput,version:2},target),ForbiddenException);
 }finally{await holder.query('ROLLBACK');holder.release();await accepted?.catch(()=>undefined);await revocation?.catch(()=>undefined);}
}));
