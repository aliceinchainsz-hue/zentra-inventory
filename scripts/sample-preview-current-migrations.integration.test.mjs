import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {loadProfile,apiEnvironment} from './local/profile.mjs';
import {assertRecoveryTableInventory,assertCompanyMetadata,migrationDigest,businessCounts} from './sample-preview-database.mjs';
import {assertEmptySeedTarget} from './sample-preview-guard.mjs';
const added=['product_publication_reviews','inventory_variant_details','inventory_return_inspections','inventory_pick_events','integration_runtime_settings'];
test('fresh native migrations protect every additive recovery table and the immutable ZN company row',{skip:process.env.ZENTRA_SAMPLE_PG_INTEGRATION!=='true'},async()=>{
 const root=path.resolve(import.meta.dirname,'..'),task=path.dirname(root),receipt=JSON.parse(await fs.readFile(path.join(task,'evidence/zn-r2/ZN-Aggregate-Fixture-20261020.json'),'utf8'));
 const owner=await loadProfile(receipt.profileFile);assert.equal(owner.ephemeralTest,true);assert.equal(owner.database.port,54329);assert.ok(path.resolve(owner.database.dataDirectory).startsWith(path.resolve(receipt.fixtureRoot)+path.sep));
 const env=await apiEnvironment(owner),{Client}=createRequire(path.join(root,'apps/api/package.json'))('pg'),adminUrl=new URL(env.DATABASE_URL);adminUrl.pathname='/postgres';
 const admin=new Client({connectionString:adminUrl.href}),database='zentra_test_'+Date.now()+process.pid,runId=randomUUID(),work=path.join(root,'.local','recovery-schema-'+runId);await fs.mkdir(work,{recursive:false});
 let db;const expectedMigrations=await migrationDigest(root);
 try{
  await admin.connect();const identity=(await admin.query("SELECT current_setting('data_directory') AS directory,inet_server_port() AS port")).rows[0];assert.equal(path.resolve(identity.directory),path.resolve(owner.database.dataDirectory));assert.equal(identity.port,54329);
  assert.equal((await admin.query('SELECT 1 FROM pg_database WHERE datname=$1',[database])).rowCount,0);await admin.query('CREATE DATABASE '+database);
  const url=new URL(env.DATABASE_URL);url.pathname='/'+database;
  const log=await fs.open(path.join(work,'migration.log'),'wx',0o600);
  try{await new Promise((done,fail)=>{const child=spawn(process.execPath,[path.join(root,'apps/api/node_modules/tsx/dist/cli.mjs'),'src/migrate.ts'],{cwd:path.join(root,'apps/api'),windowsHide:true,env:{...env,DATABASE_URL:url.href},stdio:['ignore',log.fd,log.fd]});child.once('error',fail);child.once('close',code=>code===0?done():fail(new Error('FRESH_SYNTHETIC_MIGRATION_FAILED')));});}finally{await log.close();}
  db=new Client({connectionString:url.href});await db.connect();assert.equal((await db.query('SELECT count(*)::int AS n FROM schema_migrations')).rows[0].n,15);
  const {CURRENT_BACKUP_TABLES,currentDatabaseSnapshot,currentTableRowsSql,SCHEMA_ROWS_SQL}=await import('../apps/api/src/backup-proof.ts');
  const normalTables=(await db.query('SELECT tablename FROM pg_tables WHERE schemaname=\'public\' ORDER BY tablename COLLATE "C"')).rows.map(row=>row.tablename);assert.deepEqual(normalTables,CURRENT_BACKUP_TABLES);
  const raw={};for(const table of CURRENT_BACKUP_TABLES)raw[table]=(await db.query(currentTableRowsSql(table))).rows.map(row=>row.row);
  const initial=currentDatabaseSnapshot(database,raw,(await db.query(SCHEMA_ROWS_SQL)).rows.map(row=>row.row));assert.equal(initial.tables.length,38);
  await assertCompanyMetadata(db);await db.query('BEGIN');try{await assert.rejects(db.query("UPDATE inventory_company SET display_name='wrong owner'"));}finally{await db.query('ROLLBACK');}await assertCompanyMetadata(db);
  await db.query(await fs.readFile(path.join(root,'scripts/sample-preview-marker.sql'),'utf8'));
  await assertRecoveryTableInventory(db);let counts=await businessCounts(db);assert.equal(Object.keys(counts).length,35);assertEmptySeedTarget(counts);
  for(const table of added){
   await db.query('BEGIN');try{
    const actor=randomUUID(),product=randomUUID(),variant=randomUUID(),sale=randomUUID();
    await db.query("INSERT INTO users(id,email,name,password_hash,role,capability_overrides,access_version) VALUES($1,$2,'Synthetic recovery','not-a-login-hash','admin','{\"stock.adjust\":false}',3)",[actor,runId+'@synthetic.invalid']);
    await db.query("INSERT INTO products(id,name,brand,category,model_code) VALUES($1,'Synthetic recovery','TEST','TEST',$2)",[product,runId]);
    await db.query("INSERT INTO variants(id,product_id,sku,barcode,price_cents,list_price_cents,vat_rate,origin) VALUES($1,$2,$3,$3,100,100,20,'TR')",[variant,product,runId]);
    await db.query("INSERT INTO sales(id,channel,status) VALUES($1,'website','cancelled')",[sale]);
    await db.query("INSERT INTO inventory_integrations(provider,company_id,environment,seller_id) VALUES('trendyol',$1,'stage','12345')",[owner.companyId]);
    if(table==='product_publication_reviews')await db.query("INSERT INTO product_publication_reviews(id,actor_id,snapshot,expires_at) VALUES($1,$2,'{}',now()+interval '1 hour')",[randomUUID(),actor]);
    if(table==='inventory_variant_details')await db.query('INSERT INTO inventory_variant_details(variant_id,version,updated_by) VALUES($1,1,$2)',[variant,actor]);
    if(table==='inventory_return_inspections')await db.query("INSERT INTO inventory_return_inspections(id,sale_id,variant_id,quantity,disposition,reason,actor_id) VALUES($1,$2,$3,1,'quarantine','Synthetic inspected return',$4)",[randomUUID(),sale,variant,actor]);
    if(table==='inventory_pick_events')await db.query('INSERT INTO inventory_pick_events(id,sale_id,variant_id,quantity,barcode,actor_id) VALUES($1,$2,$3,1,$4,$5)',[randomUUID(),sale,variant,runId,actor]);
    if(table==='integration_runtime_settings')await db.query("INSERT INTO integration_runtime_settings(provider,company_id,environment,seller_id,reads_enabled,writes_enabled,orders_enabled,paused,authorized_by) VALUES('trendyol',$1,'stage','12345',true,true,true,false,$2)",[owner.companyId,actor]);
    counts=await businessCounts(db);assert.equal(counts[table],1);assert.throws(()=>assertEmptySeedTarget(counts),/verified empty business dataset/);
   }finally{await db.query('ROLLBACK');}
  }
  await db.query('BEGIN');try{await db.query('CREATE TABLE unexpected_recovery_data(id integer)');await assert.rejects(assertRecoveryTableInventory(db),/exact migrated application table set/);}finally{await db.query('ROLLBACK');}
  await db.query('BEGIN');try{await db.query('ALTER TABLE inventory_variant_details RENAME TO hidden_variant_details');await assert.rejects(assertRecoveryTableInventory(db),/exact migrated application table set/);}finally{await db.query('ROLLBACK');}
  await assertRecoveryTableInventory(db);assertEmptySeedTarget(await businessCounts(db));await assertCompanyMetadata(db);assert.deepEqual(await migrationDigest(root),expectedMigrations);
  const report={status:'passed',at:new Date().toISOString(),syntheticOnly:true,database,port:54329,migrations:15,currentBackupTables:38,sampleBusinessTables:35,addedTablesIndividuallyCountedAndGuarded:added,unknownAndPartialTableSetRejected:true,immutableCompanyPreserved:true,normalDatabaseContacted:false,servicesStarted:false,initialSnapshotSha256:initial.sha256};
  await fs.writeFile(path.join(task,'evidence/zn-delivery-20261025/Native-Recovery-Schema-20261025.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));
 }finally{await db?.end();await admin.end();}
});
