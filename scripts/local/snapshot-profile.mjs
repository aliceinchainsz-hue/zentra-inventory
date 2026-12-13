import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {loadProfile,apiEnvironment,codeRoot} from './profile.mjs';
const profile=await loadProfile(process.argv[2]),require=createRequire(path.join(codeRoot,'apps/api/package.json')),{Client}=require('pg'),client=new Client({connectionString:(await apiEnvironment(profile)).DATABASE_URL});
const quote=value=>'"'+value.replaceAll('"','""')+'"',result={format:'zn-profile-logical-snapshot-v1',profileId:profile.id,createdAt:new Date().toISOString(),tables:{}};
try{await client.connect();const actual=(await client.query("SELECT current_database() AS name,current_setting('data_directory') AS directory,inet_server_port() AS port")).rows[0];assert.equal(actual.name,profile.database.name);assert.equal(actual.port,profile.database.port);assert.equal(path.resolve(actual.directory),path.resolve(profile.database.dataDirectory));await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
 await client.query("SET LOCAL TIME ZONE 'UTC'");
 const structure=(await client.query("SELECT c.table_name,array_agg(c.column_name::text ORDER BY c.ordinal_position) AS columns FROM information_schema.columns c JOIN information_schema.tables t USING(table_catalog,table_schema,table_name) WHERE c.table_schema='public' AND t.table_type='BASE TABLE' GROUP BY c.table_name ORDER BY c.table_name")).rows;
 for(const table of structure){const rows=(await client.query(`SELECT row_to_json(t)::text AS row FROM (SELECT ${table.columns.map(quote).join(',')} FROM public.${quote(table.table_name)}) t ORDER BY row_to_json(t)::text COLLATE "C"`)).rows,hash=createHash('sha256');for(const row of rows)hash.update(row.row+'\n');result.tables[table.table_name]={columns:table.columns,rows:rows.length,sha256:hash.digest('hex')};}
 await client.query('COMMIT');result.sha256=createHash('sha256').update(JSON.stringify(result.tables)).digest('hex');await fs.writeFile(process.argv[3],JSON.stringify(result,null,2),{flag:'wx'});console.log(JSON.stringify({sha256:result.sha256,tables:structure.length,users:result.tables.users?.rows??null,products:result.tables.products?.rows??null,sales:result.tables.sales?.rows??null}));
}finally{await client.end();}
