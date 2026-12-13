import { Injectable, OnModuleDestroy } from '@nestjs/common';
import pg from 'pg';
import type { PoolClient, QueryResultRow } from 'pg';
import { settings } from './config.js';
import { createHash, randomUUID } from 'node:crypto';
import { ConflictException, BadRequestException } from '@nestjs/common';
import { readBoundCompany } from './company-boundary.js';
export type Tx = PoolClient;
// Entity UUIDs are case-insensitive; operation keys and user content remain opaque.
export const canonicalUuid = (id:string) => id.toLowerCase();
export const hash = (value:string) => createHash('sha256').update(value).digest('hex');
function canonical(value:unknown):unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,canonical(v)]));
  return value;
}
@Injectable()
export class Db implements OnModuleDestroy {
  private readonly companyId = settings.companyId;
  private migrationOnly = false;
  // Trusted migration entry only: a new DB has no binding until migration 005.
  // Runtime API/worker services always construct the normal guarded Db.
  static forMigrations(): Db { const db = new Db(); db.migrationOnly = true; return db; }
  readonly pool = new pg.Pool({connectionString:settings.databaseUrl, max:20, connectionTimeoutMillis:5000});
  async connect(): Promise<PoolClient> {
    const c = await this.pool.connect();
    try { if (!this.migrationOnly) await readBoundCompany(c, this.companyId ?? settings.companyId); return c; }
    catch (error) { c.release(); throw error; }
  }
  async companyProfile() {
    const c = await this.pool.connect();
    try { return await readBoundCompany(c, this.companyId ?? settings.companyId); } finally { c.release(); }
  }
  async query<T extends QueryResultRow=QueryResultRow>(text:string, values?:unknown[]) {
    const c = await this.connect();
    try { return await c.query<T>(text, values); } finally { c.release(); }
  }
  async tx<T>(fn:(client:Tx)=>Promise<T>):Promise<T> {
    const c = await this.connect();
    try { await c.query('BEGIN'); await c.query("SET LOCAL lock_timeout = '5s'"); const r=await fn(c); await c.query('COMMIT'); return r; }
    catch(e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  }
  async onModuleDestroy(){await this.pool.end();}
}
export async function idempotent<T>(c:Tx,scope:string,key:string|undefined,body:unknown,fn:()=>Promise<T>):Promise<T> {
  if (!key || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(key)) throw new BadRequestException('Geçerli Idempotency-Key (UUID) gerekli.');
  await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`${scope}:${key}`]);
  const requestHash=hash(JSON.stringify(canonical(body)));
  const old=await c.query('SELECT * FROM idempotency_records WHERE scope=$1 AND key=$2',[scope,key]);
  if(old.rowCount) {if(old.rows[0].request_hash!==requestHash) throw new ConflictException({message:'Bu işlem anahtarı farklı veriyle kullanıldı.',code:'IDEMPOTENCY_CONFLICT'});return old.rows[0].response as T;}
  const response=await fn();
  await c.query('INSERT INTO idempotency_records(scope,key,request_hash,response) VALUES($1,$2,$3,$4)',[scope,key,requestHash,JSON.stringify(response)]);
  return response;
}
export async function audit(c:Tx,actor:string|null,action:string,id:string,detail:unknown={}) {
  await c.query('INSERT INTO audit_logs(id,actor_id,action,entity_id,detail) VALUES($1,$2,$3,$4,$5)',[randomUUID(),actor,action,id,JSON.stringify(detail)]);
}
export async function enqueue(c:Tx,kind:string,productId:string|null,variantId:string|null,version:number,payload:unknown={}) {
  if(process.env.INVENTORY_MANAGED_CHANNELS_MODE==='new-products'&&productId){
    const managed=(await c.query('SELECT product_id FROM managed_products WHERE product_id=$1',[productId])).rows[0];
    if(managed){const latest=(await c.query('SELECT id FROM managed_channel_jobs WHERE product_id=$1 ORDER BY revision DESC LIMIT 1',[productId])).rows[0];if(latest)return latest.id as string;
      // No Trendyol intent is required for an Inventory/site-only record.
      return productId;
    }
  }
  const id=randomUUID();
  await c.query('INSERT INTO sync_jobs(id,kind,product_id,variant_id,target_version,payload) VALUES($1,$2,$3,$4,$5,$6)',[id,kind,productId,variantId,version,JSON.stringify(payload)]);return id;
}
