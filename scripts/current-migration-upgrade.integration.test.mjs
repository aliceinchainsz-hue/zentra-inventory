import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createRequire} from 'node:module';
import {createHash,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {loadProfile,apiEnvironment} from './local/profile.mjs';

test('native old eleven-migration data upgrades additively to sixteen without changing old rows or granting access',{skip:process.env.ZENTRA_CURRENT_MIGRATION_TEST!=='true'},async()=>{
 const root=path.resolve(import.meta.dirname,'..'),task=path.dirname(root),old=path.join(task,'zn-inventory-acceptance-candidate-20261020');
 const fixture=JSON.parse(await fs.readFile(path.join(task,'evidence/zn-r2/ZN-Aggregate-Fixture-20261020.json'),'utf8')),owner=await loadProfile(fixture.profileFile);assert.equal(owner.ephemeralTest,true);assert.equal(owner.database.port,54329);assert.ok(path.resolve(owner.database.dataDirectory).startsWith(path.resolve(fixture.fixtureRoot)+path.sep));
 const env=await apiEnvironment(owner),{Client}=createRequire(path.join(root,'apps/api/package.json'))('pg'),adminUrl=new URL(env.DATABASE_URL);adminUrl.pathname='/postgres';
 const admin=new Client({connectionString:adminUrl.href}),name='zentra_test_'+Date.now()+process.pid,runId=randomUUID(),work=path.join(root,'.local','migration-upgrade-'+runId);await fs.mkdir(work,{recursive:false});
 const url=new URL(env.DATABASE_URL);url.pathname='/'+name;const db=new Client({connectionString:url.href});
 const sha=bytes=>createHash('sha256').update(bytes).digest('hex'),quote=name=>'"'+name.replaceAll('"','""')+'"';
 async function migrate(repo,label){const handle=await fs.open(path.join(work,label+'.log'),'wx',0o600);try{const code=await new Promise((done,fail)=>{const child=spawn(process.execPath,[path.join(repo,'apps/api/node_modules/tsx/dist/cli.mjs'),'src/migrate.ts'],{cwd:path.join(repo,'apps/api'),env:{...env,DATABASE_URL:url.href},windowsHide:true,stdio:['ignore',handle.fd,handle.fd]});child.once('error',fail);child.once('close',done);});assert.equal(code,0,label);}finally{await handle.close();}}
 async function tables(){return (await db.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename COLLATE \"C\"")).rows.map(row=>row.tablename);}
 async function snapshot(names,columns){await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');try{await db.query("SET LOCAL TIME ZONE 'UTC'");const result={};for(const table of names){const selection=columns?.[table]?.map(quote).join(',')??'*';result[table]=(await db.query(`SELECT row_to_json(t)::text AS row FROM (SELECT ${selection} FROM ${quote(table)}) t ORDER BY row_to_json(t)::text COLLATE "C"`)).rows.map(row=>row.row);}await db.query('COMMIT');return result;}catch(error){await db.query('ROLLBACK');throw error;}}
 const known=JSON.parse(await fs.readFile(path.join(task,'evidence/zn-r2/Zentra-Inventory-Update-Compatibility-20261020.json'),'utf8'));
 const report={format:'zn-additive-migration-proof-v1',runId,startedAt:new Date().toISOString(),syntheticOnly:true,normalDatabaseContacted:false,normalProfileChanged:false,providerContacted:false};
 try{
  for(const m of known.migrations)assert.equal(sha(await fs.readFile(path.join(root,'apps/api/migrations',m.name))),m.checksum);assert.equal(known.migrations.length,11);
  await admin.connect();const server=(await admin.query("SELECT current_setting('data_directory') AS directory,inet_server_port() AS port")).rows[0];assert.equal(path.resolve(server.directory),path.resolve(owner.database.dataDirectory));assert.equal(server.port,54329);assert.equal((await admin.query('SELECT 1 FROM pg_database WHERE datname=$1',[name])).rowCount,0);await admin.query('CREATE DATABASE '+name);
  await migrate(old,'eleven');await db.connect();const beforeNames=await tables();assert.equal(beforeNames.length,33);assert.equal((await db.query('SELECT count(*)::int AS n FROM schema_migrations')).rows[0].n,11);
  const actor=randomUUID(),operator=randomUUID(),product=randomUUID(),variant=randomUUID(),sale=randomUUID(),key=randomUUID();
  await db.query("INSERT INTO users(id,email,name,password_hash,role) VALUES($1,'old-admin@synthetic.invalid','Synthetic old admin','not-a-login-hash','admin'),($2,'old-operator@synthetic.invalid','Synthetic old operator','not-a-login-hash','operator')",[actor,operator]);
  await db.query("INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES('synthetic-old-session',$1,'synthetic-old-csrf',now()+interval '1 day')",[actor]);
  await db.query("INSERT INTO products(id,name,brand,category,model_code,status,images) VALUES($1,'Synthetic old product','TEST','TEST',$2,'archived','[\"/images/synthetic.png\"]')",[product,runId]);
  await db.query("INSERT INTO variants(id,product_id,sku,barcode,options,price_cents,list_price_cents,trendyol_price_cents,trendyol_list_price_cents,vat_rate,origin) VALUES($1,$2,$3,$3,'{\"Renk\":\"Siyah\",\"Beden\":\"38\"}',1000,1200,1300,1500,20,'TR')",[variant,product,runId]);
  await db.query('INSERT INTO inventory_balances(variant_id,balance,reserved,safety,allocated) VALUES($1,10,2,1,3)',[variant]);
  await db.query("INSERT INTO inventory_movements(id,variant_id,kind,delta,reserved_delta,allocated_delta,balance_after,reference,reason,actor_id) VALUES($1,$2,'opening',10,2,3,10,'synthetic-old-opening','Synthetic old stock',$3)",[randomUUID(),variant,actor]);
  await db.query("INSERT INTO sales(id,channel,status,total_cents) VALUES($1,'website','paid',2000)",[sale]);await db.query('INSERT INTO sale_lines(id,sale_id,variant_id,quantity,unit_price_cents,applied_quantity) VALUES($1,$2,$3,2,1000,2)',[randomUUID(),sale,variant]);
  await db.query("INSERT INTO inventory_reservations(id,sale_id,variant_id,quantity,status,expires_at) VALUES($1,$2,$3,2,'active',now()+interval '15 minutes')",[randomUUID(),sale,variant]);
  await db.query("INSERT INTO idempotency_records(scope,key,request_hash,response) VALUES('synthetic-old',$1,$2,'{\"keep\":true}')",[key,sha('synthetic old intent')]);
  await db.query("INSERT INTO sync_jobs(id,kind,product_id,target_version,payload) VALUES($1,'publish',$2,1,'{\"synthetic\":true}')",[randomUUID(),product]);
  await db.query("INSERT INTO inventory_integrations(provider,company_id,environment,seller_id) VALUES('trendyol',$1,'stage','12345')",[owner.companyId]);
  await db.query("INSERT INTO integration_secret_vault(provider,company_id,environment,seller_id,project_id,version,key_id,nonce,ciphertext,auth_tag) VALUES('trendyol',$1,'stage','12345','zentra-inventory',3,'synthetic-unusable-key',$2,$3,$4)",[owner.companyId,Buffer.alloc(12),Buffer.from('synthetic-opaque-preserved'),Buffer.alloc(16)]);
  await db.query("INSERT INTO audit_logs(id,actor_id,action,entity_id,detail) VALUES($1,$2,'synthetic.old',$3,'{\"keep\":true}')",[randomUUID(),actor,product]);
  const columns={};for(const table of beforeNames)columns[table]=(await db.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position",[table])).rows.map(row=>row.column_name);
  const before=await snapshot(beforeNames),oldMigrations=before.schema_migrations;await migrate(root,'sixteen');const afterNames=await tables();assert.equal(afterNames.length,43);const after=await snapshot(beforeNames,columns);
  for(const table of beforeNames)if(table!=='schema_migrations')assert.deepEqual(after[table],before[table],table);
  const allMigrations=(await db.query('SELECT name,checksum FROM schema_migrations ORDER BY name')).rows;assert.equal(allMigrations.length,16);assert.deepEqual(after.schema_migrations.slice(0,11),oldMigrations);
  for(const m of allMigrations)assert.equal(m.checksum,sha(await fs.readFile(path.join(root,'apps/api/migrations',m.name))));
  assert.deepEqual((await db.query('SELECT capability_overrides,access_version FROM users ORDER BY email')).rows,[{capability_overrides:null,access_version:1},{capability_overrides:null,access_version:1}]);
  assert.deepEqual((await db.query('SELECT inventory_archived,website_override,trendyol_override FROM products')).rows,[{inventory_archived:true,website_override:{},trendyol_override:{}}]);
  const newTables=['product_publication_reviews','inventory_variant_details','inventory_return_inspections','inventory_pick_events','integration_runtime_settings','managed_products','managed_channel_jobs','managed_channel_dispatches','managed_order_inbox','managed_order_lines'];for(const table of newTables)assert.equal((await db.query('SELECT count(*)::int AS n FROM '+quote(table))).rows[0].n,0);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM inventory_company')).rows[0].n,1);
  Object.assign(report,{status:'passed',database:name,oldMigrations:11,currentMigrations:16,oldTables:33,currentTables:43,allOldColumnValuesPreserved:true,oldMigrationRowsAndChecksumsPreserved:true,newCapabilityOverridesNull:true,newAccessVersionsDefaultOne:true,archivedBackfillExplicit:true,newBusinessTablesEmpty:true,noRuntimeGrantCreated:true,sourceRowsSha256:sha(JSON.stringify(before))});
 }catch(error){report.status='failed';report.failure=error.code??error.name;throw error;}
 finally{await db.end();await admin.end();report.completedAt=new Date().toISOString();await fs.writeFile(path.join(task,'evidence/zn-delivery-20261025/Native-Eleven-To-Sixteen-Migration-20261028.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));}
});
