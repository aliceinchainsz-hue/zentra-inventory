import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import pg from 'pg';

test('the exact supported restore SQL pauses and audits copied grants atomically and keeps recovery fail-closed', {skip:process.env.ZENTRA_INTEGRATION_TEST!=='true'},async()=>{
 const url=new URL(process.env.DATABASE_URL??'');assert.equal(url.hostname,'127.0.0.1');assert.ok(['54329','54332','54339'].includes(url.port));assert.match(url.pathname,/^\/zentra_test_[0-9]+$/);
 const root=path.resolve(import.meta.dirname,'../../..'),source=await fs.readFile(path.join(root,'scripts/local/restore.ps1'),'utf8');
 const sql=source.match(/\$pausedPolicies=Local-Sql \$database @'\r?\n([\s\S]*?)\r?\n'@/)?.[1];assert.ok(sql,'The actual supported restore policy statement must be present');
 const db=new pg.Client({connectionString:url.href});await db.connect();
 try{
  const identity=(await db.query('SELECT current_database() AS name,inet_server_port() AS port')).rows[0];assert.equal(identity.name,url.pathname.slice(1));assert.equal(identity.port,Number(url.port));
  const actor=randomUUID(),company='a7cb1858-1e5d-4a1d-a682-9d3f5d9cd3dd';
  await db.query("INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,'Synthetic restore policy','not-a-login-hash','admin')",[actor,actor+'@synthetic.invalid']);
  await db.query("INSERT INTO inventory_integrations(provider,company_id,environment,seller_id) VALUES('trendyol',$1,'stage','12345')",[company]);
  await db.query("INSERT INTO integration_runtime_settings(provider,company_id,environment,seller_id,version,reads_enabled,writes_enabled,orders_enabled,paused,authorized_by) VALUES('trendyol',$1,'stage','12345',7,true,true,true,false,$2)",[company,actor]);
  // The supported copy is quarantined before migrations or this policy step.
  await db.query("UPDATE system_state SET value='true' WHERE key='recovery_mode'");
  const result=await db.query(sql);assert.equal(Number(result.rows[0].count),1);
  const policy=(await db.query("SELECT * FROM integration_runtime_settings WHERE provider='trendyol'")).rows[0];assert.equal(policy.version,8);assert.equal(policy.reads_enabled,false);assert.equal(policy.writes_enabled,false);assert.equal(policy.orders_enabled,false);assert.equal(policy.paused,true);assert.equal(policy.authorized_by,actor);
  const audit=(await db.query("SELECT * FROM audit_logs WHERE action='integration.runtime.recovery-paused'")).rows;assert.equal(audit.length,1);assert.equal(audit[0].actor_id,null);assert.equal(audit[0].created_at.getTime(),policy.updated_at.getTime());
  assert.deepEqual(audit[0].detail.before,{version:7,readsEnabled:true,writesEnabled:true,ordersEnabled:true,paused:false});assert.deepEqual(audit[0].detail.after,{version:8,readsEnabled:false,writesEnabled:false,ordersEnabled:false,paused:true});assert.equal(audit[0].detail.automaticResumeAllowed,false);
  await db.query('BEGIN');try{await db.query('DELETE FROM integration_runtime_settings');assert.equal(Number((await db.query(sql)).rows[0].count),0);assert.equal((await db.query('SELECT count(*)::int AS n FROM audit_logs')).rows[0].n,1);}finally{await db.query('ROLLBACK');}
  await db.query('UPDATE integration_runtime_settings SET reads_enabled=true,writes_enabled=true,orders_enabled=true,paused=false,version=9');
  await db.query("CREATE FUNCTION synthetic_restore_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic restore audit failure'; END $$");
  await db.query('CREATE TRIGGER synthetic_restore_audit_failure BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION synthetic_restore_audit_failure()');
  try{await assert.rejects(db.query(sql),/synthetic restore audit failure/);}finally{await db.query('DROP TRIGGER synthetic_restore_audit_failure ON audit_logs');await db.query('DROP FUNCTION synthetic_restore_audit_failure()');}
  const retained=(await db.query("SELECT version,reads_enabled,writes_enabled,orders_enabled,paused FROM integration_runtime_settings WHERE provider='trendyol'")).rows[0];assert.deepEqual(retained,{version:9,reads_enabled:true,writes_enabled:true,orders_enabled:true,paused:false});
  assert.equal((await db.query('SELECT count(*)::int AS n FROM audit_logs')).rows[0].n,1);assert.equal((await db.query("SELECT value FROM system_state WHERE key='recovery_mode'")).rows[0].value,true);
 }finally{await db.end();}
});
