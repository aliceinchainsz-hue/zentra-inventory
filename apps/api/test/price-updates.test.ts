import { testDatabasePort } from './integration-test-port.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import pg from 'pg';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { Db, hash } from '../src/db.js';
import { CatalogService } from '../src/catalog.js';
import { CheckoutService } from '../src/checkout.js';
import { SyncService } from '../src/sync.js';
import { MappingService } from '../src/mapping.js';
import { PriceUpdatesService } from '../src/price-updates.js';
import { settings } from '../src/config.js';
import type { Actor } from '../src/auth.js';

// Isolated runtime definitions. Root owns execution against the guarded acceptance database.
const enabled = process.env.ZENTRA_INTEGRATION_TEST === 'true';
type Prices = { priceCents: number; listPriceCents: number; version: number; productVersion: number };
type PriceResult = { ok: true; variantId: string; productId: string; actorId: string; idempotencyKey: string; changed: boolean; intent: { priceCents: number; listPriceCents: number }; before: Prices; after: Prices; priceJobId: string | null };
type Product = { id: string; version: number; variants: { id: string; priceCents: number; listPriceCents: number; version: number }[] };
const conflict = (error: unknown) => error instanceof ConflictException;
const price = async (catalog: CatalogService, id: string, body: unknown, actor: Actor, key: string) => Reflect.apply(catalog.price, catalog, [id, body, actor, key]) as Promise<PriceResult>;
async function isolated(run: (db: Db, catalog: CatalogService) => Promise<void>) {
  assert.match(new URL(settings.databaseUrl).pathname, /^\/zentra_test_[0-9]+$/);
  const schema = `zn_price_consistency_test_${randomUUID().replaceAll('-', '')}`, admin = new pg.Pool({ connectionString: settings.databaseUrl });
  let db: Db | undefined, created = false;
  try {
    const connected = (await admin.query('SELECT current_database() AS name,host(inet_server_addr()) AS host,inet_server_port() AS port')).rows[0];
    assert.match(connected.name, /^zentra_test_[0-9]+$/); assert.equal(connected.host, '127.0.0.1'); assert.equal(connected.port, testDatabasePort());
    await admin.query(`CREATE SCHEMA ${schema}`); created = true;
    db = Object.create(Db.prototype) as Db;
    Object.defineProperty(db, 'pool', { value: new pg.Pool({ connectionString: settings.databaseUrl, max: 6, options: `-c search_path=${schema}` }) });
    const migrations = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(migrations)).filter(file => file.endsWith('.sql')).sort()) await db.query(await readFile(new URL(file, migrations), 'utf8'));
    await run(db, new CatalogService(db));
  } finally {
    try { await db?.onModuleDestroy(); } finally {
      assert.match(schema, /^zn_price_consistency_test_[0-9a-f]{32}$/);
      try { if (created) await admin.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await admin.end(); }
    }
  }
}
async function user(db: Db, role: Actor['role'] = 'admin', active = true): Promise<Actor> {
  const actor: Actor = { id: randomUUID(), email: `${randomUUID()}@example.invalid`, name: 'Price test', role };
  await db.query('INSERT INTO users(id,email,name,password_hash,role,active) VALUES($1,$2,$3,$4,$5,$6)', [actor.id, actor.email, actor.name, 'not-a-login-hash', role, active]); return actor;
}
async function fixture(db: Db, catalog: CatalogService, actor: Actor) {
  const product = await catalog.create({ name: 'TEST Price product', brand: 'ZN', category: 'Test', modelCode: randomUUID(), images: ['https://images.example.invalid/test.jpg'], variants: [{ sku: `MiXeD-${randomUUID()}`, barcode: `000AbC${randomUUID().slice(0, 12)}`, options: { size: '36', color: ' Mavi ' }, priceCents: 1000, listPriceCents: 1200, vatRate: 10, origin: 'TR', initialStock: 30 }] }, actor, randomUUID()) as unknown as Product;
  await db.query("UPDATE products SET status='active',website_published=true,trendyol_desired=true WHERE id=$1", [product.id]);
  await db.query('UPDATE inventory_balances SET reserved=1,allocated=3,safety=2 WHERE variant_id=$1', [product.variants[0]!.id]);
  return product;
}
async function stock(db: Db) {
  const result: Record<string, unknown> = {};
  for (const table of ['inventory_balances', 'inventory_movements', 'inventory_reservations', 'stock_issues', 'sales', 'sale_lines', 'external_orders', 'external_packages', 'external_order_lines', 'channel_listings']) result[table] = (await db.query(`SELECT * FROM ${table} ORDER BY row_to_json(${table})::text`)).rows;
  return result;
}
async function effects(db: Db, productId: string) {
  return { product: (await db.query('SELECT * FROM products WHERE id=$1', [productId])).rows[0], variants: (await db.query('SELECT * FROM variants WHERE product_id=$1 ORDER BY id', [productId])).rows, jobs: (await db.query("SELECT * FROM sync_jobs WHERE product_id=$1 OR (channel='website' AND kind='catalog_snapshot' AND payload->'causeProductIds' ? ($1::uuid)::text) ORDER BY id", [productId])).rows, websiteRevision: (await db.query("SELECT value FROM system_state WHERE key='website_publication_revision_v1'")).rows, audits: (await db.query("SELECT * FROM audit_logs WHERE action='variant.price' ORDER BY id")).rows, attempts: (await db.query("SELECT * FROM idempotency_records WHERE scope LIKE 'variant-price:%' ORDER BY scope,key")).rows, stock: await stock(db) };
}
async function current(catalog: CatalogService, productId: string) { return await catalog.get(productId) as unknown as Product; }
async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try { return await Promise.race([promise, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Isolated concurrency latch did not arrive.')), 4000); })]); }
  finally { if (timer) clearTimeout(timer); }
}
function observeQuery(db: Db, pattern: RegExp, occurrences = 1) {
  const original = db.tx, realTx = db.tx.bind(db); let count = 0, reached!: () => void;
  const seen = new Promise<void>(resolve => { reached = resolve; });
  db.tx = (async run => realTx(async client => run(new Proxy(client, { get(target, property) {
    if (property === 'query') return (...args: unknown[]) => {
      const result = Reflect.apply(target.query, target, args);
      if (typeof args[0] === 'string' && pattern.test(args[0]) && ++count >= occurrences) reached();
      return result;
    };
    const value = Reflect.get(target, property); return typeof value === 'function' ? value.bind(target) : value;
  } })))) as Db['tx'];
  return { seen, restore() { db.tx = original; } };
}

test('a real price change advances parent and variant once while preserving all stock, sale and identity fields', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const admin = await user(db), operator = await user(db, 'operator'), product = await fixture(db, catalog, admin), variant = product.variants[0]!, key = randomUUID();
  const originalStock = await stock(db), originalVariant = (await db.query('SELECT * FROM variants WHERE id=$1', [variant.id])).rows[0];
  const result = await price(catalog, variant.id, { priceCents: 1100, listPriceCents: 1300, version: variant.version }, operator, key);
  assert.equal(result.ok, true); assert.equal(result.changed, true); assert.equal(result.variantId, variant.id); assert.equal(result.productId, product.id); assert.equal(result.actorId, operator.id); assert.equal(result.idempotencyKey, key);
  assert.deepEqual(result.intent, { priceCents: 1100, listPriceCents: 1300 }); assert.deepEqual(result.before, { priceCents: 1000, listPriceCents: 1200, version: 1, productVersion: product.version });
  assert.deepEqual(result.after, { priceCents: 1100, listPriceCents: 1300, version: 2, productVersion: product.version + 1 });
  assert.deepEqual(await stock(db), originalStock);
  const after = (await db.query('SELECT * FROM variants WHERE id=$1', [variant.id])).rows[0]; for (const field of ['sku', 'barcode', 'options', 'vat_rate', 'origin', 'product_id']) assert.deepEqual(after[field], originalVariant[field]);
  const jobs = (await db.query('SELECT * FROM sync_jobs WHERE product_id=$1', [product.id])).rows; assert.equal(jobs.length, 1); assert.equal(jobs[0].id, result.priceJobId); assert.equal(jobs[0].kind, 'price'); assert.equal(jobs[0].target_version, 2);
  const audits = (await db.query("SELECT * FROM audit_logs WHERE action='variant.price'")).rows; assert.equal(audits.length, 1); assert.equal(JSON.stringify(audits[0].detail).includes(key), false);
}));

test('INV-005: a linked variant moves its Trendyol price pair with the website price and queues one price job', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const admin = await user(db), product = await fixture(db, catalog, admin), variant = product.variants[0]!;
  assert.equal((await db.query('SELECT trendyol_price_linked FROM variants WHERE id=$1', [variant.id])).rows[0].trendyol_price_linked, true);
  const result = await price(catalog, variant.id, { priceCents: 1500, listPriceCents: 1700, version: variant.version }, admin, randomUUID());
  assert.equal(result.changed, true); assert.notEqual(result.priceJobId, null);
  const row = (await db.query('SELECT price_cents,list_price_cents,trendyol_price_cents,trendyol_list_price_cents FROM variants WHERE id=$1', [variant.id])).rows[0];
  assert.deepEqual(row, { price_cents: 1500, list_price_cents: 1700, trendyol_price_cents: 1500, trendyol_list_price_cents: 1700 });
}));

test('INV-005: an independent Trendyol price stays unchanged and a website-only edit queues no marketplace price job', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const admin = await user(db), product = await fixture(db, catalog, admin), variant = product.variants[0]!;
  await db.query('UPDATE variants SET trendyol_price_cents=900,trendyol_list_price_cents=1100,trendyol_price_linked=false WHERE id=$1', [variant.id]);
  const result = await price(catalog, variant.id, { priceCents: 1500, listPriceCents: 1700, version: variant.version }, admin, randomUUID());
  assert.equal(result.changed, true); assert.equal(result.priceJobId, null);
  const row = (await db.query('SELECT price_cents,trendyol_price_cents,trendyol_list_price_cents FROM variants WHERE id=$1', [variant.id])).rows[0];
  assert.deepEqual(row, { price_cents: 1500, trendyol_price_cents: 900, trendyol_list_price_cents: 1100 });
  assert.equal((await db.query("SELECT count(*)::int AS n FROM sync_jobs WHERE product_id=$1 AND kind='price'", [product.id])).rows[0].n, 0);
}));

test('same-key concurrent and refreshed replay returns the original result without extra jobs, revisions or audits', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(db, catalog, actor), variant = product.variants[0]!, key = randomUUID(), body = { priceCents: 1100, listPriceCents: 1300, version: variant.version };
  const results = await Promise.all(Array.from({ length: 5 }, () => price(catalog, variant.id, body, actor, key))); for (const result of results) assert.deepEqual(result, results[0]);
  const fresh = (await current(catalog, product.id)).variants[0]!;
  await price(catalog, variant.id, { priceCents: 1400, listPriceCents: 1500, version: fresh.version }, actor, randomUUID());
  const before = await effects(db, product.id), latest = (await current(catalog, product.id)).variants[0]!;
  assert.deepEqual(await price(catalog, variant.id.toUpperCase(), { ...body, version: latest.version }, { ...actor, id: actor.id.toUpperCase() }, key), results[0]);
  assert.deepEqual(await effects(db, product.id), before);
  await assert.rejects(() => price(catalog, variant.id, { ...body, priceCents: 1150, version: latest.version }, actor, key), error => conflict(error) && ((error as ConflictException).getResponse() as { code?: string }).code === 'IDEMPOTENCY_CONFLICT');
}));

test('actor scopes and exact key case distinguish new price intents instead of merging them', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), other = await user(db, 'operator'), product = await fixture(db, catalog, actor), id = product.variants[0]!.id, key = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const first = await price(catalog, id, { priceCents: 1100, listPriceCents: 1300, version: 1 }, actor, key);
  const second = await price(catalog, id, { priceCents: 1200, listPriceCents: 1400, version: first.after.version }, actor, key.toUpperCase());
  const third = await price(catalog, id, { priceCents: 1250, listPriceCents: 1450, version: second.after.version }, other, key);
  assert.equal(third.after.version, 4); assert.equal((await db.query("SELECT count(*)::int AS n FROM idempotency_records WHERE scope LIKE 'variant-price:%'")).rows[0].n, 3);
}));

test('exact no-op is durably replayable without revision, queue or audit changes', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(db, catalog, actor), id = product.variants[0]!.id, key = randomUUID(), body = { priceCents: 1000, listPriceCents: 1200, version: 1 };
  const result = await price(catalog, id, body, actor, key); assert.equal(result.changed, false); assert.deepEqual(result.before, result.after); assert.equal(result.priceJobId, null);
  assert.equal((await current(catalog, product.id)).version, product.version); assert.equal((await db.query('SELECT count(*)::int AS n FROM sync_jobs')).rows[0].n, 0); assert.equal((await db.query("SELECT count(*)::int AS n FROM audit_logs WHERE action='variant.price'")).rows[0].n, 0);
  assert.deepEqual(await price(catalog, id, { ...body, version: 99 }, actor, key), result);
}));

test('stale, malformed, unsupported and inactive price writes leave every effect unchanged', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), inactive = await user(db, 'admin', false), product = await fixture(db, catalog, actor), id = product.variants[0]!.id, before = await effects(db, product.id);
  await assert.rejects(() => price(catalog, id, { priceCents: 1100, listPriceCents: 1300, version: 99 }, actor, randomUUID()), conflict);
  for (const change of [{ priceCents: 0 }, { priceCents: 100000001 }, { priceCents: 1.5 }, { listPriceCents: 900 }, { sku: 'changed' }, { vatRate: 20 }, { origin: 'US' }, { options: {} }, { balance: 100 }]) await assert.rejects(() => price(catalog, id, { priceCents: 1100, listPriceCents: 1300, version: 1, ...change }, actor, randomUUID()));
  await assert.rejects(() => price(catalog, id, { priceCents: 1100, listPriceCents: 1300, version: 1 }, inactive, randomUUID()), ForbiddenException);
  await assert.rejects(() => price(catalog, id, { priceCents: 1100, listPriceCents: 1300, version: 1 }, actor, undefined as unknown as string));
  assert.deepEqual(await effects(db, product.id), before);
}));

test('checked-out original unit prices and totals remain pinned after catalog price changes', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(db, catalog, actor), id = product.variants[0]!.id;
  const sale = await new CheckoutService(db).create({ items: [{ variantId: id, quantity: 2 }] }, randomUUID());
  const beforeStock = await stock(db); await price(catalog, id, { priceCents: 1750, listPriceCents: 1800, version: 1 }, actor, randomUUID());
  assert.equal((await db.query('SELECT unit_price_cents FROM sale_lines WHERE sale_id=$1', [sale.id])).rows[0].unit_price_cents, 1000); assert.equal((await db.query('SELECT total_cents FROM sales WHERE id=$1', [sale.id])).rows[0].total_cents, 2000);
  assert.deepEqual(await stock(db), beforeStock);
}));

test('late audit failure rolls back both revisions, queue and idempotency without stock side effects', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(db, catalog, actor), id = product.variants[0]!.id;
  await db.query("CREATE FUNCTION fail_price_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='variant.price' THEN RAISE EXCEPTION 'Isolated price audit failure'; END IF; RETURN NEW; END; $$");
  await db.query('CREATE TRIGGER fail_price_audit BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION fail_price_audit()');
  const before = await effects(db, product.id); await assert.rejects(() => price(catalog, id, { priceCents: 1100, listPriceCents: 1300, version: 1 }, actor, randomUUID())); assert.deepEqual(await effects(db, product.id), before);
}));

test('parent or variant revision exhaustion fails safely before any partial price effect', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db);
  for (const target of ['products', 'variants']) {
    const product = await fixture(db, catalog, actor), id = product.variants[0]!.id;
    await db.query(`UPDATE ${target} SET version=2147483647 WHERE id=$1`, [target === 'products' ? product.id : id]);
    const before = await effects(db, product.id); await assert.rejects(() => price(catalog, id, { priceCents: 1100, listPriceCents: 1300, version: target === 'variants' ? 2147483647 : 1 }, actor, randomUUID()), conflict); assert.deepEqual(await effects(db, product.id), before);
  }
}));

test('queued and terminal parked publish evidence survives price changes while resumable dispatched publication blocks first execution', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db);
  for (const status of ['pending', 'blocked', 'failed', 'partial_failed', 'processing', 'dispatching', 'polling', 'verifying', 'unknown']) {
    const product = await fixture(db, catalog, actor), jobId = randomUUID();
    await db.query("INSERT INTO sync_jobs(id,kind,product_id,target_version,status,dispatch_token,phase,dispatch_payload) VALUES($1,'publish',$2,1,$3,$4,'verify',$5)", [jobId, product.id, status, randomUUID(), JSON.stringify({ operation: 'create', items: [{ salePrice: 10, listPrice: 12, quantity: 0 }] })]);
    const before = await effects(db, product.id); await assert.rejects(() => price(catalog, product.variants[0]!.id, { priceCents: 1100, listPriceCents: 1300, version: 1 }, actor, randomUUID()), conflict); assert.deepEqual(await effects(db, product.id), before);
  }
  for (const [status, dispatched] of [['pending', false], ['blocked', false], ['succeeded', true], ['superseded', true], ['manual_review', true]] as const) {
    const product = await fixture(db, catalog, actor), jobId = randomUUID(); await db.query("INSERT INTO sync_jobs(id,kind,product_id,target_version,status,dispatch_token,dispatch_payload) VALUES($1,'publish',$2,1,$3,$4,$5)", [jobId, product.id, status, dispatched ? randomUUID() : null, JSON.stringify({ operation: 'create', items: [{ salePrice: 10, listPrice: 12, quantity: 0 }] })]);
    const before = (await db.query('SELECT * FROM sync_jobs WHERE id=$1', [jobId])).rows[0]; await price(catalog, product.variants[0]!.id, { priceCents: 1100, listPriceCents: 1300, version: 1 }, actor, randomUUID()); assert.deepEqual((await db.query('SELECT * FROM sync_jobs WHERE id=$1', [jobId])).rows[0], before);
  }
}));

test('original committed price replays even after a newer unverified product dispatch', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(db, catalog, actor), id = product.variants[0]!.id, key = randomUUID(), body = { priceCents: 1100, listPriceCents: 1300, version: 1 };
  const committed = await price(catalog, id, body, actor, key); await db.query("INSERT INTO sync_jobs(id,kind,product_id,target_version,status,dispatch_token) VALUES($1,'publish',$2,$3,'unknown',$4)", [randomUUID(), product.id, committed.after.productVersion, randomUUID()]);
  const before = await effects(db, product.id); assert.deepEqual(await price(catalog, id, { ...body, version: committed.after.version }, actor, key), committed); assert.deepEqual(await effects(db, product.id), before);
}));

test('a captured create plan cannot dispatch old prices after the price mutation advances its parent revision', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(db, catalog, actor), id = product.variants[0]!.id, jobId = randomUUID(), lease = randomUUID();
  await db.query("INSERT INTO sync_jobs(id,kind,product_id,target_version,status,lease_token,lease_until) VALUES($1,'publish',$2,1,'processing',$3,now()+interval '90 seconds')", [jobId, product.id, lease]);
  const oldPlan = { operation: 'create', version: product.version, items: [{ barcode: (await db.query('SELECT barcode FROM variants WHERE id=$1', [id])).rows[0].barcode, salePrice: 10, listPrice: 12, quantity: 0 }] };
  const changed = await price(catalog, id, { priceCents: 1100, listPriceCents: 1300, version: 1 }, actor, randomUUID());
  let writes = 0;
  const client = { async createProducts(items: unknown[]) { writes++; assert.deepEqual(items, [{ ...oldPlan.items[0], salePrice: 11, listPrice: 13 }]); return { batchRequestId: 'mock-current-price' }; } };
  const sync = new SyncService(db), dispatch = (sync as unknown as { dispatch: (...args: unknown[]) => Promise<void> }).dispatch;
  const oldJob = (await db.query('SELECT * FROM sync_jobs WHERE id=$1', [jobId])).rows[0]; await Reflect.apply(dispatch, sync, [oldJob, oldPlan, client]);
  assert.equal(writes, 0); let saved = (await db.query('SELECT * FROM sync_jobs WHERE id=$1', [jobId])).rows[0]; assert.equal(saved.status, 'retrying'); assert.equal(saved.dispatch_token, null); assert.equal((await db.query('SELECT count(*)::int AS n FROM sync_dispatches')).rows[0].n, 0);
  await db.query("UPDATE sync_jobs SET status='processing',lease_token=$2,lease_until=now()+interval '90 seconds' WHERE id=$1", [jobId, randomUUID()]); saved = (await db.query('SELECT * FROM sync_jobs WHERE id=$1', [jobId])).rows[0];
  await Reflect.apply(dispatch, sync, [saved, { ...oldPlan, version: changed.after.productVersion, items: [{ ...oldPlan.items[0], salePrice: 11, listPrice: 13 }] }, client]); assert.equal(writes, 1);
  saved = (await db.query('SELECT * FROM sync_jobs WHERE id=$1', [jobId])).rows[0]; assert.equal(saved.status, 'polling'); assert.equal(saved.dispatch_payload.items[0].salePrice, 11); assert.equal(saved.dispatch_payload.items[0].quantity, 0);
}));

test('a price waiting on its parent has not taken a conflicting variant lock first', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(db, catalog, actor), id = product.variants[0]!.id;
  const holder = await db.pool.connect(), probe = await db.pool.connect();
  const observed = observeQuery(db, /FROM\s+products\b[\s\S]*FOR\s+UPDATE/i); let pending: Promise<PriceResult> | undefined;
  try {
    await holder.query('BEGIN'); await holder.query('SELECT id FROM products WHERE id=$1 FOR UPDATE', [product.id]);
    pending = price(catalog, id, { priceCents: 1100, listPriceCents: 1300, version: 1 }, actor, randomUUID());
    // Observe real query submission instead of racing a sleep against lock entry.
    await bounded(observed.seen);
    await probe.query('BEGIN'); await probe.query('SELECT id FROM variants WHERE id=$1 FOR UPDATE NOWAIT', [id]); await probe.query('ROLLBACK');
    await holder.query('COMMIT'); const result = await pending; assert.equal(result.changed, true);
  } finally {
    observed.restore(); await probe.query('ROLLBACK'); probe.release(); await holder.query('ROLLBACK'); holder.release(); await pending?.catch(() => undefined);
  }
}));

test('concurrent existing mapping and price use the same parent-first order and one reviewed revision wins', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(db, catalog, actor), id = product.variants[0]!.id;
  const sync = new SyncService(db);
  sync.references = async () => ({ categories: [{ id: 11, name: 'Test', subCategories: [] }], brandIds: [5], brands:[{id:5,name:'ZN'}], attributesByCategory: { 11: [] }, valuesByAttribute: {} });
  const mapping = new MappingService(db, sync), holder = await db.pool.connect();
  const observed = observeQuery(db, /FROM\s+products\b[\s\S]*FOR\s+UPDATE/i, 2); let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
  const beforeStock = await stock(db);
  try {
    await holder.query('BEGIN'); await holder.query('SELECT id FROM products WHERE id=$1 FOR UPDATE', [product.id]);
    pending = Promise.allSettled([
      price(catalog, id, { priceCents: 1100, listPriceCents: 1300, version: 1 }, actor, randomUUID()),
      mapping.save(id, { mapping: { categoryId: 11, brandId: 5, attributes: [] }, version: 1 }, actor),
    ]);
    await bounded(observed.seen); await holder.query('COMMIT'); const outcomes = await pending;
    assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1);
    const failure = outcomes.find(item => item.status === 'rejected') as PromiseRejectedResult; assert.ok(failure.reason instanceof ConflictException);
    const fresh = await current(catalog, product.id); assert.equal(fresh.version, product.version + 1); assert.equal(fresh.variants[0]!.version, 2);
    // Mapping is permitted to change its listing mapping; neither operation changes inventory or sales.
    const afterStock = await stock(db); delete beforeStock.channel_listings; delete afterStock.channel_listings; assert.deepEqual(afterStock, beforeStock);
    const jobs = (await db.query('SELECT * FROM sync_jobs ORDER BY id')).rows, trendyolJobs = jobs.filter(job => job.channel === 'trendyol'), websiteJobs = jobs.filter(job => job.channel === 'website');
    const priceWon = outcomes[0]!.status === 'fulfilled';
    assert.equal(trendyolJobs.length, 1); assert.equal(trendyolJobs[0].kind, priceWon ? 'price' : 'publish'); assert.equal(trendyolJobs[0].product_id, product.id); assert.equal(trendyolJobs[0].target_version, 2);
    assert.equal(websiteJobs.length, priceWon ? 1 : 0); assert.equal(jobs.length, trendyolJobs.length + websiteJobs.length);
    if (priceWon) { const intent = websiteJobs[0]; assert.equal(intent.kind, 'catalog_snapshot'); assert.equal(intent.product_id, null); assert.equal(intent.variant_id, null); assert.equal(intent.status, 'pending'); assert.equal(intent.dispatch_token, null); assert.equal(intent.payload.format, 'zn-website-publication-intent-v1'); assert.deepEqual(intent.payload.causeProductIds, [product.id]); assert.equal(intent.payload.initiatorId, actor.id); assert.equal(intent.payload.snapshot, undefined); }
  } finally { observed.restore(); await holder.query('ROLLBACK'); holder.release(); await pending?.catch(() => undefined); }
}));

test('a publish dispatch committed under its shared parent lock blocks a waiting new price without changing lineage', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(db, catalog, actor), id = product.variants[0]!.id, holder = await db.pool.connect();
  const observed = observeQuery(db, /FROM\s+products\b[\s\S]*FOR\s+UPDATE/i); let pending: Promise<PromiseSettledResult<PriceResult>[]> | undefined;
  const jobId = randomUUID(), token = randomUUID(), payload = { operation: 'create', items: [{ barcode: '000-preserved', salePrice: 10, listPrice: 12, quantity: 0 }] };
  try {
    await holder.query('BEGIN'); await holder.query('SELECT id FROM products WHERE id=$1 FOR SHARE', [product.id]);
    await holder.query("INSERT INTO sync_jobs(id,kind,product_id,target_version,status,dispatch_token,dispatch_payload) VALUES($1,'publish',$2,1,'dispatching',$3,$4)", [jobId, product.id, token, JSON.stringify(payload)]);
    pending = Promise.allSettled([price(catalog, id, { priceCents: 1100, listPriceCents: 1300, version: 1 }, actor, randomUUID())]);
    await bounded(observed.seen); await holder.query('COMMIT');
    const before = await effects(db, product.id), [outcome] = await pending;
    assert.equal(outcome!.status, 'rejected'); assert.ok((outcome as PromiseRejectedResult).reason instanceof ConflictException);
    assert.deepEqual(await effects(db, product.id), before); const saved = (await db.query('SELECT * FROM sync_jobs WHERE id=$1', [jobId])).rows[0];
    assert.equal(saved.dispatch_token, token); assert.deepEqual(saved.dispatch_payload, payload);
  } finally { observed.restore(); await holder.query('ROLLBACK'); holder.release(); await pending?.catch(() => undefined); }
}));

test('active role revalidation waits for an in-progress user removal and rejects price and recovery', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(db, catalog, actor), id = product.variants[0]!.id, holder = await db.pool.connect();
  const observed = observeQuery(db, /FROM\s+users\b[\s\S]*FOR\s+SHARE/i); let pending: Promise<PromiseSettledResult<PriceResult>[]> | undefined;
  const before = await effects(db, product.id), key = randomUUID();
  try {
    await holder.query('BEGIN'); await holder.query('UPDATE users SET active=false WHERE id=$1', [actor.id]);
    pending = Promise.allSettled([price(catalog, id, { priceCents: 1100, listPriceCents: 1300, version: 1 }, actor, key)]);
    await bounded(observed.seen); await holder.query('COMMIT'); const [outcome] = await pending;
    assert.equal(outcome!.status, 'rejected'); assert.ok((outcome as PromiseRejectedResult).reason instanceof ForbiddenException);
    await assert.rejects(() => new PriceUpdatesService(db).attempt(id, actor, key), ForbiddenException); assert.deepEqual(await effects(db, product.id), before);
  } finally { observed.restore(); await holder.query('ROLLBACK'); holder.release(); await pending?.catch(() => undefined); }
}));

test('attempt lookup is actor-target-key scoped, retains absence and recovers the original result without effects', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), other = await user(db, 'operator'), product = await fixture(db, catalog, actor), second = await fixture(db, catalog, actor);
  const id = product.variants[0]!.id, key = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', service = new PriceUpdatesService(db);
  const unconfirmed = { state: 'unconfirmed', actorId: actor.id, variantId: id, idempotencyKey: key };
  const before = await effects(db, product.id); assert.deepEqual(await service.attempt(id, actor, key), unconfirmed); assert.deepEqual(await effects(db, product.id), before);
  const result = await price(catalog, id, { priceCents: 1100, listPriceCents: 1300, version: 1 }, actor, key), committedEffects = await effects(db, product.id);
  assert.deepEqual(await service.attempt(id.toUpperCase(), { ...actor, id: actor.id.toUpperCase() }, key), { state: 'committed', actorId: actor.id, variantId: id, idempotencyKey: key, result });
  for (const [target, reader, operation] of [[id, other, key], [second.variants[0]!.id, actor, key], [id, actor, key.toUpperCase()]] as const) assert.equal((await service.attempt(target, reader, operation)).state, 'unconfirmed');
  assert.deepEqual(await effects(db, product.id), committedEffects);
  await price(catalog, id, { priceCents: 1400, listPriceCents: 1500, version: 2 }, actor, randomUUID());
  assert.deepEqual((await service.attempt(id, actor, key) as { result: PriceResult }).result, result);
}));

test('attempt lookup waits for its actual in-flight writer and sees commit while never converting absence into proof', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(db, catalog, actor), id = product.variants[0]!.id, key = randomUUID(), holder = await db.pool.connect();
  const observed = observeQuery(db, /FROM\s+products\b[\s\S]*FOR\s+UPDATE/i); let writer: Promise<PriceResult> | undefined, reader: Promise<unknown> | undefined;
  try {
    await holder.query('BEGIN'); await holder.query('SELECT id FROM products WHERE id=$1 FOR UPDATE', [product.id]);
    writer = price(catalog, id, { priceCents: 1100, listPriceCents: 1300, version: 1 }, actor, key); await bounded(observed.seen);
    reader = new PriceUpdatesService(db).attempt(id, actor, key); await holder.query('COMMIT');
    const result = await writer; assert.deepEqual(await reader, { state: 'committed', actorId: actor.id, variantId: id, idempotencyKey: key, result });
    const freshKey = randomUUID(); assert.equal((await new PriceUpdatesService(db).attempt(id, actor, freshKey)).state, 'unconfirmed');
    assert.equal((await db.query('SELECT count(*)::int AS n FROM idempotency_records WHERE key=$1', [freshKey])).rows[0].n, 0);
  } finally { observed.restore(); await holder.query('ROLLBACK'); holder.release(); await writer?.catch(() => undefined); await reader?.catch(() => undefined); }
}));

test('corrupted committed recovery is rejected instead of leaking extras or claiming a different price transition', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(db, catalog, actor), id = product.variants[0]!.id, key = randomUUID();
  const result = await price(catalog, id, { priceCents: 1100, listPriceCents: 1300, version: 1 }, actor, key);
  await db.query("UPDATE idempotency_records SET response=$3 WHERE scope=$1 AND key=$2", [`variant-price:${actor.id}:${id}`, key, JSON.stringify({ ...result, sessionToken: 'private', intent: { ...result.intent, providerSecret: 'private' } })]);
  assert.deepEqual((await new PriceUpdatesService(db).attempt(id, actor, key) as { result: PriceResult }).result, result);
  await db.query("UPDATE idempotency_records SET response=$3 WHERE scope=$1 AND key=$2", [`variant-price:${actor.id}:${id}`, key, JSON.stringify({ ...result, after: { ...result.after, productVersion: result.before.productVersion } })]);
  const before = await effects(db, product.id); await assert.rejects(() => new PriceUpdatesService(db).attempt(id, actor, key), conflict);
  await assert.rejects(() => price(catalog, id, { priceCents: 1100, listPriceCents: 1300, version: 2 }, actor, key), conflict); assert.deepEqual(await effects(db, product.id), before);
}));

test('coherently altered durable price intent is rejected by read recovery and original-input replay with unchanged request hash', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(db, catalog, actor), id = product.variants[0]!.id, key = randomUUID();
  const body = { priceCents: 1100, listPriceCents: 1300, version: 1 }, service = new PriceUpdatesService(db);
  const result = await price(catalog, id, body, actor, key), scope = `variant-price:${actor.id}:${id}`;
  const original = (await db.query('SELECT request_hash,response FROM idempotency_records WHERE scope=$1 AND key=$2', [scope, key])).rows[0];
  // Check compatibility against the real existing canonical idempotency writer.
  assert.equal(original.request_hash, hash('{"listPriceCents":1300,"priceCents":1100}'));
  const altered = { ...result, intent: { priceCents: 1150, listPriceCents: 1350 }, after: { ...result.after, priceCents: 1150, listPriceCents: 1350 } };
  // Keep every identity, revision transition and job valid; modify only coherent
  // intent/after prices. The stored original request hash must stay unchanged.
  await db.query('UPDATE idempotency_records SET response=$3 WHERE scope=$1 AND key=$2', [scope, key, JSON.stringify(altered)]);
  assert.equal((await db.query('SELECT request_hash FROM idempotency_records WHERE scope=$1 AND key=$2', [scope, key])).rows[0].request_hash, original.request_hash);
  const before = await effects(db, product.id);
  await assert.rejects(() => service.attempt(id, actor, key), conflict);
  await assert.rejects(() => price(catalog, id, { ...body, version: result.after.version }, actor, key), conflict);
  assert.deepEqual(await effects(db, product.id), before);
  await db.query('UPDATE idempotency_records SET response=$3 WHERE scope=$1 AND key=$2', [scope, key, JSON.stringify(result)]);
  const restored = await effects(db, product.id);
  assert.deepEqual((await service.attempt(id, actor, key) as { result: PriceResult }).result, result);
  assert.deepEqual(await price(catalog, id, { ...body, version: 99 }, actor, key), result);
  assert.deepEqual(await effects(db, product.id), restored);
}));

test('a newer local price preserves the old dispatched price payload and its original verification target', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(db, catalog, actor), id = product.variants[0]!.id, jobId = randomUUID();
  const barcode = (await db.query('SELECT barcode FROM variants WHERE id=$1', [id])).rows[0].barcode;
  const payload = { operation: 'price', items: [{ barcode, salePrice: 10, listPrice: 12 }] };
  await db.query("INSERT INTO sync_jobs(id,kind,product_id,variant_id,target_version,status,phase,lease_token,lease_until,dispatch_token,dispatch_payload) VALUES($1,'price',$2,$3,1,'verifying','verify',$4,now()+interval '90 seconds',$5,$6)", [jobId, product.id, id, randomUUID(), randomUUID(), JSON.stringify(payload)]);
  const original = (await db.query('SELECT * FROM sync_jobs WHERE id=$1', [jobId])).rows[0], beforeStock = await stock(db);
  const changed = await price(catalog, id, { priceCents: 1100, listPriceCents: 1300, version: 1 }, actor, randomUUID());
  assert.deepEqual((await db.query('SELECT * FROM sync_jobs WHERE id=$1', [jobId])).rows[0], original);
  const sync = new SyncService(db), verify = (sync as unknown as { verify: (...args: unknown[]) => Promise<void> }).verify;
  const client = { async getInventoryAndPrice() { return { content: [{ variants: [{ barcode, salePrice: 10, listPrice: 12 }] }] }; } };
  await Reflect.apply(verify, sync, [original, client]);
  const saved = (await db.query('SELECT * FROM sync_jobs WHERE id=$1', [jobId])).rows[0];
  assert.equal(saved.status, 'succeeded'); assert.deepEqual(saved.dispatch_payload, payload); assert.equal(saved.dispatch_token, original.dispatch_token);
  const fresh = await current(catalog, product.id); assert.equal(fresh.variants[0]!.priceCents, 1100); assert.equal(fresh.version, changed.after.productVersion);
  assert.equal((await db.query('SELECT status FROM sync_jobs WHERE id=$1', [changed.priceJobId])).rows[0].status, 'pending');
  const afterStock = await stock(db); delete beforeStock.channel_listings; delete afterStock.channel_listings; assert.deepEqual(afterStock, beforeStock);
}));

test('concurrent checkout and price commit one valid price snapshot without changing held-sale totals afterward', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(db, catalog, actor), id = product.variants[0]!.id;
  const [sale, result] = await Promise.all([
    new CheckoutService(db).create({ items: [{ variantId: id, quantity: 2 }] }, randomUUID()),
    price(catalog, id, { priceCents: 1100, listPriceCents: 1300, version: 1 }, actor, randomUUID()),
  ]);
  const line = (await db.query('SELECT quantity,unit_price_cents FROM sale_lines WHERE sale_id=$1', [sale.id])).rows[0];
  assert.ok([1000, 1100].includes(line.unit_price_cents)); assert.equal(line.quantity, 2); assert.equal(sale.totalCents, 2 * line.unit_price_cents);
  const balance = (await db.query('SELECT * FROM inventory_balances WHERE variant_id=$1', [id])).rows[0];
  assert.equal(balance.balance, 30); assert.equal(balance.reserved, 3); assert.equal(balance.allocated, 3); assert.equal(balance.safety, 2); assert.equal(balance.suspended, false);
  const originalStock = await stock(db); await price(catalog, id, { priceCents: 1500, listPriceCents: 1600, version: result.after.version }, actor, randomUUID());
  assert.equal((await db.query('SELECT total_cents FROM sales WHERE id=$1', [sale.id])).rows[0].total_cents, sale.totalCents);
  assert.equal((await db.query('SELECT unit_price_cents FROM sale_lines WHERE sale_id=$1', [sale.id])).rows[0].unit_price_cents, line.unit_price_cents);
  assert.deepEqual(await stock(db), originalStock);
}));
