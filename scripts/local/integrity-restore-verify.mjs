import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
const [runtimeRoot,sourceFile,outFile,restoredFile,beforeFile]=process.argv.slice(2);
const {loadProfile,apiEnvironment}=await import(pathToFileURL(path.join(runtimeRoot,'scripts/local/profile.mjs')).href);
const source=await loadProfile(sourceFile);assert.equal(source.ephemeralTest,true);assert.equal(source.database.name,'nhinv_integrity_test');
const {Client}=createRequire(path.join(runtimeRoot,'apps/api/package.json'))('pg'),hash=value=>createHash('sha256').update(value).digest('hex');
async function snapshot(profile){
 const db=new Client({connectionString:(await apiEnvironment(profile)).DATABASE_URL});await db.connect();
 try{const tables={},raw={};for(const {tablename} of (await db.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows){assert.match(tablename,/^[a-z_]+$/);const rows=(await db.query('SELECT row_to_json(t)::text AS row FROM '+tablename+' t ORDER BY row_to_json(t)::text COLLATE "C"')).rows.map(r=>r.row);raw[tablename]=rows;tables[tablename]={rows:rows.length,sha256:hash(JSON.stringify(rows))};}
 const schema=(await db.query("SELECT table_name,column_name,udt_name,is_nullable,column_default FROM information_schema.columns WHERE table_schema='public' ORDER BY table_name,ordinal_position")).rows;
 const photos=[];for(const name of (await fs.readdir(path.join(profile.filesRoot,profile.companyId,'images'))).sort()){const bytes=await fs.readFile(path.join(profile.filesRoot,profile.companyId,'images',name));photos.push({name,bytes:bytes.length,sha256:hash(bytes)});}
 return {tables,raw,schemaSha256:hash(JSON.stringify(schema)),photos,sha256:hash(JSON.stringify({tables,schema,photos}))};
 }finally{await db.end();}
}
const a=await snapshot(source),report={format:'zn-integrity-restore-comparison-v1',checkedAt:new Date().toISOString(),syntheticOnly:true,sourceHash:a.sha256,sourceTables:a.tables,sourceSchemaSha256:a.schemaSha256,photos:a.photos};
if(restoredFile){
 const prior=JSON.parse(await fs.readFile(beforeFile,'utf8'));assert.equal(a.sha256,prior.sourceHash,'Original test DB/media changed during restore');
 const restored=await loadProfile(restoredFile);assert.equal(restored.ephemeralTest,true);assert.match(restored.database.name,/^nhinv_restore_[a-f0-9]{16}$/);
 const b=await snapshot(restored);assert.deepEqual(Object.keys(a.tables),Object.keys(b.tables));
 for(const table of Object.keys(a.tables))if(!['sessions','system_state'].includes(table))assert.deepEqual(a.raw[table],b.raw[table],table);
 assert.equal(b.tables.sessions.rows,0);const expected=a.raw.system_state.map(s=>{const r=JSON.parse(s);if(r.key==='recovery_mode')r.value=true;return r;}).sort((a,b)=>a.key.localeCompare(b.key));
 assert.deepEqual(b.raw.system_state.map(s=>JSON.parse(s)).sort((a,b)=>a.key.localeCompare(b.key)),expected);
 assert.equal(b.schemaSha256,a.schemaSha256);assert.deepEqual(b.photos,a.photos);assert.equal(a.photos.length,4);
 const product=JSON.parse(a.raw.products[0]);assert.equal(product.images.length,1);assert.ok(a.photos.some(p=>'/images/'+p.name===product.images[0]));
 report.restoredProfileId=restored.id;report.businessTablesCompared=Object.keys(a.tables).length-2;report.sourceUnchangedDuringRestore=true;report.status='PASS_PRE_DUMP_PHOTO_REFERENCE_INCLUDED_AND_FULL_RESTORE_PRESERVATION';
}else report.status='SOURCE_SNAPSHOT_BEFORE_RESTORE';
await fs.writeFile(outFile,JSON.stringify(report,null,2));console.log(JSON.stringify({status:report.status,sourceHash:report.sourceHash,tables:Object.keys(a.tables).length,photos:a.photos.length,businessTablesCompared:report.businessTablesCompared}));
