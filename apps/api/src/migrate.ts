import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Db, hash } from './db.js';
import { apiRoot, settings, checkConfiguration } from './config.js';
import { companyId, ZENTRA_COMPANY_ID, readBoundCompany } from './company-boundary.js';
checkConfiguration();
if (companyId(settings.companyId) !== ZENTRA_COMPANY_ID) throw new Error('MIGRATION_COMPANY_UNSUPPORTED');
const db=Db.forMigrations();
try { await db.tx(async c=>{
 await c.query("SELECT pg_advisory_xact_lock(hashtextextended('zentra-migrations',0))");
 if ((await c.query("SELECT to_regclass('public.inventory_company') AS binding")).rows[0]?.binding)
  await readBoundCompany(c, settings.companyId);
 await c.query('CREATE TABLE IF NOT EXISTS schema_migrations(name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())');
 const dir=resolve(apiRoot,'migrations');
 for(const name of (await readdir(dir)).filter(x=>x.endsWith('.sql')).sort()) {
  const sql=await readFile(resolve(dir,name),'utf8');const checksum=hash(sql);
  const old=await c.query('SELECT checksum FROM schema_migrations WHERE name=$1',[name]);
  if(old.rowCount){if(old.rows[0].checksum!==checksum)throw new Error(`Uygulanmış migration değiştirildi: ${name}`);continue;}
  await c.query(sql);await c.query('INSERT INTO schema_migrations(name,checksum) VALUES($1,$2)',[name,checksum]);console.log(`Migration: ${name}`);
 }
}); } finally {await db.onModuleDestroy();}
