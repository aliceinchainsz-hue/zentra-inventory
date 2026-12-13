import 'reflect-metadata';
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { Db, enqueue } from '../src/db.js';
import { SyncService, DatabaseTrendyolQuota } from '../src/sync.js';
import { TrendyolClient, TrendyolError, AmbiguousWriteError, parseBatchResult } from '../src/channels/index.js';
import type { Actor } from '../src/auth.js';
import { settings } from '../src/config.js';
import { syntheticIntegration } from './fixtures/integration-binding.js';
import { IntegrationOwnershipError } from '../src/company-integration.js';

const enabled = process.env.ZENTRA_INTEGRATION_TEST === 'true';
const schema = `zn_sync_test_${randomUUID().replaceAll('-', '')}`;
const db = Object.create(Db.prototype) as Db;
const actor: Actor = { id: randomUUID(), email: 'sync@example.invalid', name: 'Sync test', role: 'admin' };
let admin: pg.Pool;
const environmentKeys = ['TRENDYOL_ENVIRONMENT', 'TRENDYOL_SELLER_ID', 'TRENDYOL_API_KEY', 'TRENDYOL_API_SECRET', 'TRENDYOL_WRITES_ENABLED', 'TRENDYOL_COMPANY_ID'];
const oldEnvironment = environmentKeys.map((key) => process.env[key]);

before(async () => {
  if (!enabled) return;
  assert.match(new URL(settings.databaseUrl).pathname, /^\/zentra_test_/, 'Queue tests require the isolated test database');
  admin = new pg.Pool({ connectionString: settings.databaseUrl });
  await admin.query(`CREATE SCHEMA ${schema}`);
  Object.defineProperty(db, 'pool', { value: new pg.Pool({ connectionString: settings.databaseUrl, options: `-c search_path=${schema}` }) });
  await syntheticIntegration(db);
  for (const name of ['001_core.sql', '002_sync.sql','015_user_permissions.sql']) await db.query(await readFile(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  await db.query('INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,$4,$5)', [actor.id, actor.email, actor.name, 'not-a-login-hash', actor.role]);
});

beforeEach(async () => {
  if (!enabled) return;
  process.env.TRENDYOL_ENVIRONMENT = 'stage'; process.env.TRENDYOL_SELLER_ID = '123';
  process.env.TRENDYOL_API_KEY = 'mock-key'; process.env.TRENDYOL_API_SECRET = 'mock-secret'; process.env.TRENDYOL_WRITES_ENABLED = 'true';
  delete process.env.TRENDYOL_COMPANY_ID;
  await db.query("UPDATE sync_jobs SET status='superseded',lease_token=NULL,lease_until=NULL");
  await db.query("UPDATE system_state SET value='false' WHERE key='recovery_mode'");
});

after(async () => {
  environmentKeys.forEach((key, index) => { if (oldEnvironment[index] === undefined) delete process.env[key]; else process.env[key] = oldEnvironment[index]; });
  if (!enabled) return;
  await db.onModuleDestroy();
  assert.match(schema, /^zn_sync_test_[0-9a-f]{32}$/);
  await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
});

async function fixture(allocated = 0, desired = true) {
  const productId = randomUUID(), variantId = randomUUID(), barcode = `SYNC-${randomUUID().slice(0, 12)}`;
  await db.query("INSERT INTO products(id,name,description,brand,category,model_code,images,trendyol_desired,status) VALUES($1,'Elbise','Pamuk elbise','ZN','Elbise',$2,$3,$4,'active')", [productId, barcode, JSON.stringify(['https://images.example.com/dress.jpg']), desired]);
  await db.query('INSERT INTO variants(id,product_id,sku,barcode,price_cents,list_price_cents,vat_rate,origin) VALUES($1,$2,$3,$3,1000,1200,10,$4)', [variantId, productId, barcode, 'TR']);
  await db.query('INSERT INTO inventory_balances(variant_id,balance,allocated) VALUES($1,20,$2)', [variantId, allocated]);
  await db.query('INSERT INTO channel_listings(variant_id) VALUES($1)', [variantId]);
  return { productId, variantId, barcode };
}
async function jobFor(f: Awaited<ReturnType<typeof fixture>>, kind: string, version = 1, payload: unknown = {}) {
  return db.tx((c) => enqueue(c, kind, f.productId, ['price', 'allocation_increase', 'allocation_reduce'].includes(kind) ? f.variantId : null, version, payload));
}
async function job(id: string) { return (await db.query('SELECT * FROM sync_jobs WHERE id=$1', [id])).rows[0]; }
async function due(id: string) { await db.query('UPDATE sync_jobs SET next_attempt_at=now() WHERE id=$1', [id]); }
function client(methods: Partial<TrendyolClient>): TrendyolClient { return methods as TrendyolClient; }
const remote = (barcode: string, archived = false) => ({ barcode, approved: true, archived, contentId: 10, listingId: 'listing', state: archived ? 'ARCHIVED' as const : 'APPROVED' as const });

test('queue writes reject a freshly revoked publication capability even for an old administrator Actor', {skip:!enabled},async()=>{
 const f=await fixture(),id=await jobFor(f,'price'),sync=new SyncService(db);await db.query("UPDATE sync_jobs SET status='blocked' WHERE id=$1",[id]);
 try{await db.query('UPDATE users SET capability_overrides=$2 WHERE id=$1',[actor.id,JSON.stringify({'channel.publish':false})]);await assert.rejects(sync.retry(id,actor));await assert.rejects(sync.batch({ids:[id]},'retry',actor,randomUUID()));await assert.rejects(sync.pause(true,actor,randomUUID()));assert.equal((await job(id)).status,'blocked');}
 finally{await db.query('UPDATE users SET capability_overrides=NULL WHERE id=$1',[actor.id]);}
});

test('queue: missing credentials produces explicit blocked without contacting a provider', { skip: !enabled }, async () => {
  const f = await fixture(), id = await jobFor(f, 'price'); delete process.env.TRENDYOL_API_KEY;
  const sync = new SyncService(db, () => { throw new Error('Must not construct client'); });
  await sync.tick(); assert.equal((await job(id)).status, 'blocked'); assert.equal((await sync.status()).mode, 'not_connected');
});

test('queue: recovery mode prevents writes and claims', { skip: !enabled }, async () => {
  const f = await fixture(), id = await jobFor(f, 'price');
  await db.query("UPDATE system_state SET value='true' WHERE key='recovery_mode'");
  const sync = new SyncService(db, () => { throw new Error('Must not contact provider'); });
  assert.deepEqual(await sync.tick(), { processed: 0 }); assert.equal((await job(id)).status, 'pending');
});

test('company binding: wrong seller and company block transport, taxonomy cache and quota writes', { skip: !enabled }, async () => {
  for (const wrong of ['seller','company']) {
    process.env.TRENDYOL_SELLER_ID='123'; delete process.env.TRENDYOL_COMPANY_ID;
    if(wrong==='seller') process.env.TRENDYOL_SELLER_ID='456';
    else process.env.TRENDYOL_COMPANY_ID='b87089dd-4fcb-4f22-9795-a1caf3f1447b';
    const f=await fixture(),id=await jobFor(f,'price');let constructed=0;
    const sync=new SyncService(db,()=>{constructed++;throw new Error('Wrong account must not create transport');});
    const events=(await db.query('SELECT count(*)::int AS n FROM integration_rate_events')).rows[0].n;
    await sync.tick();assert.equal((await job(id)).status,'blocked');assert.equal(constructed,0);
    assert.equal((await sync.status()).mode,'blocked');assert.equal((await sync.status()).accountBound,false);
    assert.equal((await sync.status()).writesEnabled,false);
    await assert.rejects(sync.cachedTaxonomy(),IntegrationOwnershipError);
    await assert.rejects(new DatabaseTrendyolQuota(db,'stage').acquire({sellerId:process.env.TRENDYOL_SELLER_ID!,group:'productRead',operation:'getProduct'}),IntegrationOwnershipError);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM integration_rate_events')).rows[0].n,events);
  }
});

test('company binding: failed ownership cannot reject an accepted dispatch or enable another write', { skip: !enabled }, async () => {
  const f=await fixture(),id=await jobFor(f,'price');let writes=0,constructed=0;
  const sync=new SyncService(db,()=>{constructed++;return client({async getProduct(){return remote(f.barcode);},async updatePrices(){writes++;return {batchRequestId:'owned-batch'};}});});
  await sync.tick();assert.equal((await job(id)).status,'polling');await due(id);
  process.env.TRENDYOL_SELLER_ID='456';await sync.tick();
  assert.equal((await job(id)).status,'manual_review');assert.equal((await job(id)).batch_id,'owned-batch');
  assert.equal((await db.query('SELECT status,batch_id FROM sync_dispatches WHERE job_id=$1',[id])).rows[0].status,'accepted');
  await assert.rejects(sync.retry(id,actor));process.env.TRENDYOL_SELLER_ID='123';
  await jobFor(f,'price',2);assert.deepEqual(await sync.tick(),{processed:0});assert.equal(writes,1);assert.equal(constructed,1);
});

test('company binding: transport receives the configuration captured before an asynchronous guard', { skip: !enabled }, async () => {
  const f=await fixture(),id=await jobFor(f,'price'),original=db.companyProfile;
  db.companyProfile=async function(){const result=await original.call(this);process.env.TRENDYOL_SELLER_ID='456';process.env.TRENDYOL_API_KEY='changed-synthetic';return result;};
  try {
    const sync=new SyncService(db,configuration=>{assert.equal(configuration.sellerId,'123');assert.equal(configuration.key,'mock-key');return client({async getProduct(){return remote(f.barcode);},async updatePrices(){return {batchRequestId:'snapshot-batch'};}});});
    await sync.tick();assert.equal((await job(id)).status,'polling');
  } finally {db.companyProfile=original;}
});

test('queue: accepted price batch is durable, polled, read back and never sends quantity', { skip: !enabled }, async () => {
  const f = await fixture(), id = await jobFor(f, 'price'); let writes = 0;
  const sync = new SyncService(db, () => client({
    async getProduct() { return remote(f.barcode); },
    async updatePrices(items) { writes++; assert.deepEqual(items, [{ barcode: f.barcode, listPrice: 12, salePrice: 10 }]); return { batchRequestId: 'batch-price' }; },
    async getBatch() { return parseBatchResult({ batchRequestId: 'batch-price', items: [{ requestItem: { barcode: f.barcode }, status: 'SUCCESS' }] }, [f.barcode]); },
    async getInventoryAndPrice() { return { content: [{ variants: [{ barcode: f.barcode, salePrice: 10, listPrice: 12 }] }] }; },
  }));
  await sync.tick(); assert.equal((await job(id)).status, 'polling'); assert.equal((await job(id)).batch_id, 'batch-price');
  assert.equal((await db.query('SELECT status FROM sync_dispatches WHERE job_id=$1', [id])).rows[0].status, 'accepted');
  await due(id); await sync.tick(); assert.equal((await job(id)).status, 'verifying');
  await sync.tick(); assert.equal((await job(id)).status, 'succeeded'); assert.equal(writes, 1);
  assert.equal((await db.query('SELECT observed_price_cents FROM channel_listings WHERE variant_id=$1', [f.variantId])).rows[0].observed_price_cents, 1000);
});

test('queue: uncertain writes cannot be retried and channel allocation stays held', { skip: !enabled }, async () => {
  const f = await fixture(5), id = await jobFor(f, 'price'); let writes = 0;
  const sync = new SyncService(db, () => client({ async getProduct() { return remote(f.barcode); }, async updatePrices() { writes++; throw new AmbiguousWriteError(); } }));
  await sync.tick(); assert.equal((await job(id)).status, 'unknown');
  await assert.rejects(sync.retry(id, actor)); await sync.tick(); assert.equal(writes, 1);
  assert.equal((await db.query('SELECT allocated FROM inventory_balances WHERE variant_id=$1', [f.variantId])).rows[0].allocated, 5);
});

test('queue: accepted work paused for missing credentials blocks newer writes and resumes reads only', { skip: !enabled }, async () => {
  const f = await fixture(), id = await jobFor(f, 'price'); let writes = 0;
  const sync = new SyncService(db, () => client({ async getProduct() { return remote(f.barcode); },
    async updatePrices() { writes++; return { batchRequestId: 'paused-batch' }; },
    async getBatch() { return parseBatchResult({ batchRequestId: 'paused-batch', items: [{ requestItem: { barcode: f.barcode }, status: 'SUCCESS' }] }); },
  }));
  await sync.tick(); await due(id); delete process.env.TRENDYOL_API_KEY; await sync.tick();
  assert.equal((await job(id)).status, 'blocked');
  const newer = await jobFor(f, 'price', 2); process.env.TRENDYOL_API_KEY = 'mock-key';
  assert.deepEqual(await sync.tick(), { processed: 0 }); assert.equal((await job(newer)).status, 'pending');
  assert.equal((await sync.retry(id, actor)).state, 'polling'); await sync.tick();
  assert.equal((await job(id)).status, 'verifying'); assert.equal(writes, 1);
});

test('queue: stale dispatch worker preserves late batch evidence but cannot finalize its job', { skip: !enabled }, async () => {
  const f = await fixture(), id = await jobFor(f, 'price');
  let reached!: () => void, release!: () => void;
  const dispatched = new Promise<void>((resolve) => { reached = resolve; });
  const response = new Promise<void>((resolve) => { release = resolve; });
  const sync = new SyncService(db, () => client({ async getProduct() { return remote(f.barcode); }, async updatePrices() { reached(); await response; return { batchRequestId: 'late-batch' }; } }));
  const running = sync.tick(); await dispatched;
  await db.query("UPDATE sync_jobs SET lease_until=now()-interval '1 second' WHERE id=$1", [id]);
  await sync.tick(); assert.equal((await job(id)).status, 'unknown');
  release(); await running;
  assert.equal((await job(id)).status, 'unknown'); assert.equal((await job(id)).batch_id, null);
  assert.equal((await db.query('SELECT batch_id FROM sync_dispatches WHERE job_id=$1', [id])).rows[0].batch_id, 'late-batch');
});

test('queue: latest price coalesces older work; different taxonomy payloads are retained', { skip: !enabled }, async () => {
  const f = await fixture(), old = await jobFor(f, 'price');
  await db.query('UPDATE variants SET price_cents=1100,version=2 WHERE id=$1', [f.variantId]);
  const latest = await jobFor(f, 'price', 2);
  const sync = new SyncService(db, () => client({ async getProduct() { return remote(f.barcode); }, async updatePrices(items) { assert.equal(items[0]!.salePrice, 11); return { batchRequestId: 'latest-batch' }; } }));
  await sync.tick(); assert.equal((await job(old)).status, 'superseded'); assert.equal((await job(latest)).status, 'polling');
  const cats = await db.tx((c) => enqueue(c, 'taxonomy_refresh', null, null, 1, { part: 'categories' }));
  const brands = await db.tx((c) => enqueue(c, 'taxonomy_refresh', null, null, 1, { part: 'brands', page: 0 }));
  const taxonomy = new SyncService(db, () => client({ async getCategories() { return { categories: [] }; }, async getBrands() { return { brands: [] }; } }));
  await taxonomy.tick(); await taxonomy.tick(); assert.equal((await job(cats)).status, 'succeeded'); assert.equal((await job(brands)).status, 'succeeded');
});

test('queue: allocation review does not block an archive and archive never releases A', { skip: !enabled }, async () => {
  const f = await fixture(7, false), allocation = await jobFor(f, 'allocation_reduce', 1, { quantity: 0 });
  const sync = new SyncService(db, () => client({ async getProduct() { return remote(f.barcode, true); } }));
  await sync.tick(); assert.equal((await job(allocation)).status, 'manual_review');
  const archive = await jobFor(f, 'archive'); await sync.tick();
  assert.equal((await job(archive)).status, 'manual_review');
  const listing = (await db.query('SELECT observed_state FROM channel_listings WHERE variant_id=$1', [f.variantId])).rows[0];
  assert.equal(listing.observed_state, 'archived');
  assert.equal((await db.query('SELECT allocated FROM inventory_balances WHERE variant_id=$1', [f.variantId])).rows[0].allocated, 7);
});

test('queue: publication blocks missing mapping and submits validated mapped products with zero stock', { skip: !enabled }, async () => {
  const f = await fixture(), id = await jobFor(f, 'publish');
  let requests = 0;
  const transport = (async (input: string | URL | Request, init?: RequestInit) => {
    requests++;
    const path=new URL(String(input)).pathname;
    if(path.endsWith('/brands/by-name'))return Response.json([{id:5,name:'ZN'}]);
    if(path.endsWith('/approved')||path.endsWith('/unapproved'))return Response.json({content:[],totalElements:0,totalPages:0,page:0});
    if (init?.method === 'GET') return Response.json({}, { status: 404 });
    const body = JSON.parse(String(init?.body)); assert.equal(body.items[0].quantity, 0); assert.equal(body.items[0].dimensionalWeight, 2.5);
    return Response.json({ batchRequestId: 'create-batch' });
  }) as typeof fetch;
  const sync = new SyncService(db, () => new TrendyolClient({ sellerId: '123', key: 'mock', secret: 'mock', writesEnabled: true }, transport));
  await sync.tick(); assert.equal((await job(id)).status, 'blocked'); assert.equal(requests, 0);
  await db.query('UPDATE channel_listings SET mapping=$2 WHERE variant_id=$1', [f.variantId, JSON.stringify({ categoryId: 11, brandId: 5, attributes: [], dimensionalWeight: 2.5 })]);
  for (const [key, payload] of Object.entries({ categories: { categories: [{ id: 11, name: 'Elbise', subCategories: [] }] }, 'brands:0': { brands: [{ id: 5, name: 'ZN' }] }, 'attributes:11': { categoryAttributes: [] } })) {
    await db.query('INSERT INTO channel_taxonomy_cache(cache_key,payload) VALUES($1,$2) ON CONFLICT(cache_key) DO UPDATE SET payload=EXCLUDED.payload,refreshed_at=now()', [`trendyol:stage:123:${key}`, JSON.stringify(payload)]);
  }
  await sync.retry(id, actor); await sync.tick();
  assert.equal((await job(id)).status, 'polling'); assert.equal((await job(id)).dispatch_payload.items[0].quantity, 0); assert.equal(requests, 7);
});

test('queue: shared sliding price quota is seller and barcode specific', { skip: !enabled }, async () => {
  const quota = new DatabaseTrendyolQuota(db, 'stage');
  for (let i = 0; i < 30; i++) await quota.acquire({ sellerId: '123', group: 'inventoryPriceWrite', operation: 'updatePrices', priceBarcodes: ['ZN-1'] });
  await assert.rejects(quota.acquire({ sellerId: '123', group: 'inventoryPriceWrite', operation: 'updatePrices', priceBarcodes: ['ZN-1'] }), (error: unknown) => error instanceof TrendyolError && error.code === 'RATE_LIMITED');
  await quota.acquire({ sellerId: '123', group: 'inventoryPriceWrite', operation: 'updatePrices', priceBarcodes: ['ZN-2'] });
});

test('queue: two workers never dispatch two concurrent jobs for the same product', { skip: !enabled }, async () => {
  const f = await fixture(); await jobFor(f, 'price');
  // Different kind prevents coalescing, but still shares the product serialization boundary.
  await jobFor(f, 'publish'); let reads = 0;
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const sync = new SyncService(db, () => client({ async getProduct() { reads++; await wait; return remote(f.barcode); }, async updatePrices() { return { batchRequestId: 'single-flight' }; } }));
  const first = sync.tick(), second = sync.tick();
  await new Promise((resolve) => setTimeout(resolve, 50)); release();
  await Promise.allSettled([first, second]);
  assert.equal(reads, 1);
  assert.equal((await db.query("SELECT count(*)::int AS count FROM sync_jobs WHERE product_id=$1 AND status IN ('processing','dispatching','polling','verifying')", [f.productId])).rows[0].count, 1);
});
