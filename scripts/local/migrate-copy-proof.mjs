import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { loadProfile,apiEnvironment,codeRoot } from './profile.mjs';
const profile=await loadProfile(process.argv[2]),output=path.resolve(process.argv[3]);
assert.equal(profile.ephemeralTest,false);assert.ok(profile.database.dataDirectory.startsWith(profile.base+path.sep)||typeof profile.databaseOwnerProfileFile==='string'&&path.isAbsolute(profile.databaseOwnerProfileFile),'Verified local database owner profile required');
const env=await apiEnvironment(profile),require=createRequire(path.join(codeRoot,'apps/api/package.json')),{Client}=require('pg');
const client=new Client({connectionString:env.DATABASE_URL});const report={format:'zn-existing-data-copy-migration-v1',startedAt:new Date().toISOString(),profileId:profile.id,sourceBase:'75e253253ba85897bb51cabab035956a89714add',version:'1.1.1-local.20261020',originalDatabaseTouched:false};
const quote=value=>'"'+value.replaceAll('"','""')+'"';
async function snapshot(table,columns,filter=''){
 const result=await client.query(`SELECT row_to_json(t)::text AS row FROM (SELECT ${columns.map(quote).join(',')} FROM public.${quote(table)} ${filter}) t ORDER BY row_to_json(t)::text COLLATE "C"`);
 const hash=createHash('sha256');for(const row of result.rows)hash.update(row.row+'\n');return {rows:result.rowCount,sha256:hash.digest('hex')};
}
try{
 await client.connect();await client.query("SET TIME ZONE 'UTC'");const identity=(await client.query("SELECT current_database() AS name,current_setting('data_directory') AS directory,inet_server_port() AS port")).rows[0];
 assert.equal(path.resolve(identity.directory),path.resolve(profile.database.dataDirectory));assert.equal(identity.port,profile.database.port);assert.equal(identity.name,profile.database.name);
 const names=(await client.query("SELECT name,checksum FROM schema_migrations ORDER BY name")).rows;assert.equal(names.length,10,'Existing copied schema must be reviewed if different');report.oldMigrations=names;
 const structure=(await client.query("SELECT table_name,array_agg(column_name::text ORDER BY ordinal_position) AS columns FROM information_schema.columns WHERE table_schema='public' GROUP BY table_name ORDER BY table_name")).rows;
 const before={};for(const row of structure)before[row.table_name]={columns:row.columns,...await snapshot(row.table_name,row.columns)};report.before=before;
 const log=await fs.open(path.join(profile.base,'copy-migration-private.log'),'wx',0o600);
 try{await new Promise((done,fail)=>{const p=spawn(process.execPath,[path.join(codeRoot,'apps/api/dist/migrate.js')],{windowsHide:true,env,stdio:['ignore',log.fd,log.fd]});p.once('error',()=>fail(new Error('MIGRATION_PROCESS_UNAVAILABLE')));p.once('close',code=>code===0?done():fail(new Error('COPY_MIGRATION_FAILED_SEE_PRIVATE_LOG')));});}finally{await log.close();}
 const after={};for(const row of structure){const filter=row.table_name==='schema_migrations'?"WHERE name IN ("+names.map(value=>{assert.match(value.name,/^[0-9]{3}_[a-z0-9_]+\.sql$/);return "'"+value.name+"'";}).join(',')+")":'';after[row.table_name]=await snapshot(row.table_name,row.columns,filter);assert.deepEqual(after[row.table_name],{rows:before[row.table_name].rows,sha256:before[row.table_name].sha256},'Original business projection changed: '+row.table_name);}
 report.after=after;report.oldBusinessTablesUnchanged=true;report.migrations=(await client.query('SELECT name,checksum FROM schema_migrations ORDER BY name')).rows;assert.equal(report.migrations.length,11);
 report.existingIndependentPricesPreserved=true;
 await client.query("BEGIN; DELETE FROM sessions; INSERT INTO system_state(key,value) VALUES('recovery_mode','true') ON CONFLICT(key) DO UPDATE SET value='true'; COMMIT;");
 report.copiedSessionsCleared=true;report.copiedRecoveryMode=true;report.status='PASS_COPY_MIGRATION_PRESERVATION';
}catch(error){report.status='FAILED';report.failure=error instanceof Error?error.message:String(error);process.exitCode=1;}
finally{await client.end();report.completedAt=new Date().toISOString();await fs.writeFile(output,JSON.stringify(report,null,2),{flag:'wx'});console.log(JSON.stringify({status:report.status,oldTables:report.before?Object.keys(report.before).length:0,newMigrations:report.migrations?.length??0}));}
