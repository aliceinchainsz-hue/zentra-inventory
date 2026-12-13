import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { BACKUP_TABLES, CURRENT_BACKUP_TABLES, BACKUP_INPUT_PINS, BackupProofError, currentDatabaseSnapshot, currentSnapshotProjection, assertCurrentSnapshotEqual, currentTableRowsSql, databaseSnapshot, snapshotProjection } from '../src/backup-proof.js';

const added = ['product_publication_reviews','inventory_variant_details','inventory_return_inspections','inventory_pick_events','integration_runtime_settings'];
const root=path.resolve(import.meta.dirname,'../../..');
function fixture(){
 const rows:Record<string,string[]>=Object.fromEntries(CURRENT_BACKUP_TABLES.map(table=>[table,[]]));
 rows.inventory_company=['{"singleton":true,"id":"a7cb1858-1e5d-4a1d-a682-9d3f5d9cd3dd","slug":"zentra-inventory","display_name":"Zentra Inventory","account_kind":"owner-free"}'];
 rows.users=['{"id":"synthetic","capability_overrides":{"stock.adjust":false},"access_version":3}'];
 rows.integration_runtime_settings=['{"provider":"trendyol","version":7,"reads_enabled":true,"writes_enabled":true,"orders_enabled":true,"paused":false}'];
 rows.schema_migrations=['{"name":"015_user_permissions.sql","checksum":"synthetic"}'];
 return {rows,schema:['{"kind":"trigger","name":"inventory_returns_immutable"}']};
}
const rejects=(fn:()=>unknown,code:string)=>assert.throws(fn,(error:unknown)=>error instanceof BackupProofError&&error.code===code);
test('current backup inventory covers every actual migration table while legacy contract remains exact',async()=>{
 const dir=path.join(root,'apps/api/migrations'),names=(await fs.readdir(dir)).filter(name=>name.endsWith('.sql')).sort();assert.equal(names.length,19);
 const declared=['schema_migrations'];
 for(const name of names){const text=(await fs.readFile(path.join(dir,name),'utf8')).replace(/\/\*[\s\S]*?\*\//g,'').replace(/--[^\r\n]*/g,'');declared.push(...[...text.matchAll(/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?"?([a-z_][a-z0-9_]*)"?/gi)].map(match=>match[1].toLowerCase()));}
 assert.equal(CURRENT_BACKUP_TABLES.length,43);assert.equal(new Set(declared).size,declared.length);assert.deepEqual(CURRENT_BACKUP_TABLES,[...declared].sort());
 assert.equal(BACKUP_TABLES.length,25);assert.equal(Object.keys(BACKUP_INPUT_PINS).filter(name=>name.startsWith('apps/api/migrations/')).length,4);
 for(const table of added)assert.ok(CURRENT_BACKUP_TABLES.includes(table));
});
test('every current table including additive histories and permissions affects the exact snapshot',()=>{
 const {rows,schema}=fixture(),before=currentDatabaseSnapshot('zentra_test_1',rows,schema);
 for(const table of CURRENT_BACKUP_TABLES){const changed=currentDatabaseSnapshot('zentra_restore_copy',{...rows,[table]:[...rows[table],'{"changed":true}']},schema);rejects(()=>assertCurrentSnapshotEqual(before,changed),'DATABASE_FINGERPRINT_CHANGED');}
 assertCurrentSnapshotEqual(before,currentDatabaseSnapshot('another-synthetic-copy',rows,schema));
 rejects(()=>assertCurrentSnapshotEqual(before,currentDatabaseSnapshot('copy',rows,['{"kind":"trigger","name":"altered"}'])),'DATABASE_FINGERPRINT_CHANGED');
});
test('legacy, current, partial and unknown table inventories never silently mix',()=>{
 const {rows,schema}=fixture(),current=currentDatabaseSnapshot('current',rows,schema);
 const legacyRows=Object.fromEntries(BACKUP_TABLES.map(table=>[table,rows[table]])),legacy=databaseSnapshot('legacy',legacyRows,schema);
 assert.equal(currentSnapshotProjection(current),current);assert.equal(snapshotProjection(legacy),legacy);
 rejects(()=>currentSnapshotProjection(legacy),'INVALID_SNAPSHOT');rejects(()=>snapshotProjection(current),'INVALID_SNAPSHOT');
 rejects(()=>currentDatabaseSnapshot('copy',{...rows,unknown_table:[]},schema),'TABLE_SET_CHANGED');
 for(const table of CURRENT_BACKUP_TABLES){const missing={...rows};delete missing[table];rejects(()=>currentDatabaseSnapshot('copy',missing,schema),'TABLE_SET_CHANGED');}
 rejects(()=>currentTableRowsSql('integration_runtime_settings;DROP DATABASE zentra'),'UNKNOWN_TABLE');
 assert.match(currentTableRowsSql('inventory_company'),/public\."inventory_company"/);
});
