import { testDatabasePort } from './integration-test-port.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import pg from 'pg';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { Db, hash } from '../src/db.js';
import { CatalogService } from '../src/catalog.js';
import { ProductEditsService } from '../src/product-edits.js';
import { PRODUCT_EDIT_RESPONSE_BYTES_MAX, productEditIntentJson } from '../src/product-edit-input.js';
import { settings } from '../src/config.js';
import type { Actor } from '../src/auth.js';

// Definitions only: root executes these against its disposable guarded database.
const enabled = process.env.ZENTRA_INTEGRATION_TEST === 'true';
type Product = { id: string; version: number; name: string; description: string; brand: string; category: string; images: string[]; variants: { id: string }[] };
const code = (error: unknown, expected: string) => error instanceof ConflictException && (error.getResponse() as { code?: string }).code === expected;
async function isolated(run: (db: Db, catalog: CatalogService, edits: ProductEditsService) => Promise<void>) {
  const configured = new URL(settings.databaseUrl);
  assert.match(configured.pathname, /^\/zentra_test_[0-9]+$/);
  assert.ok(['127.0.0.1', 'localhost'].includes(configured.hostname)); assert.equal(configured.port, String(testDatabasePort()));
  const schema = `zn_product_edit_test_${randomUUID().replaceAll('-', '')}`, admin = new pg.Pool({ connectionString: settings.databaseUrl });
  let db: Db | undefined, created = false;
  try {
    const connected = (await admin.query('SELECT current_database() AS name,host(inet_server_addr()) AS host,inet_server_port() AS port')).rows[0];
    assert.match(connected.name, /^zentra_test_[0-9]+$/); assert.equal(connected.host, '127.0.0.1'); assert.equal(connected.port, testDatabasePort());
    await admin.query(`CREATE SCHEMA ${schema}`); created = true;
    db = Object.create(Db.prototype) as Db;
    Object.defineProperty(db, 'pool', { value: new pg.Pool({ connectionString: settings.databaseUrl, max: 10, options: `-c search_path=${schema}` }) });
    const migrations = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(migrations)).filter(file => file.endsWith('.sql')).sort()) await db.query(await readFile(new URL(file, migrations), 'utf8'));
    await run(db, new CatalogService(db), new ProductEditsService(db));
  } finally {
    try { await db?.onModuleDestroy(); } finally {
      assert.match(schema, /^zn_product_edit_test_[0-9a-f]{32}$/);
      try { if (created) await admin.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await admin.end(); }
    }
  }
}
async function user(db: Db, role: Actor['role'] = 'admin', active = true): Promise<Actor> {
  const actor: Actor = { id: randomUUID(), email: `${randomUUID()}@example.invalid`, name: 'Metadata test', role };
  await db.query('INSERT INTO users(id,email,name,password_hash,role,active) VALUES($1,$2,$3,$4,$5,$6)', [actor.id, actor.email, actor.name, 'not-a-login-hash', role, active]); return actor;
}
async function fixture(db: Db, catalog: CatalogService, actor: Actor, desired = true): Promise<Product> {
  const product = await catalog.create({ name: 'Original metadata product', description: 'Original description', brand: 'ZN', category: 'Test', modelCode: randomUUID(), images: ['/images/Original.JPG'], variants: [{ sku: `MiXeD-${randomUUID()}`, barcode: `000${randomUUID().replaceAll('-', '')}`, options: { Beden: ' 36 ' }, priceCents: 1000, listPriceCents: 1200, initialStock: 20 }] }, actor, randomUUID()) as unknown as Product;
  await db.query("UPDATE products SET status='active',website_published=true,trendyol_desired=$2 WHERE id=$1", [product.id, desired]);
  await db.query('UPDATE inventory_balances SET reserved=2,allocated=3,safety=1 WHERE variant_id=$1', [product.variants[0]!.id]);
  return product;
}
async function untouched(db: Db) {
  const rows: Record<string, unknown> = {};
  for (const table of ['variants', 'inventory_balances', 'inventory_movements', 'inventory_reservations', 'stock_issues', 'sales', 'sale_lines', 'channel_listings', 'external_orders', 'external_packages', 'external_order_lines']) rows[table] = (await db.query(`SELECT * FROM ${table} ORDER BY row_to_json(${table})::text`)).rows;
  return rows;
}
async function effects(db: Db, productId: string) {
  return { product: (await db.query('SELECT * FROM products WHERE id=$1', [productId])).rows[0],
    jobs: (await db.query('SELECT * FROM sync_jobs WHERE product_id=$1 ORDER BY id', [productId])).rows,
    audits: (await db.query("SELECT * FROM audit_logs WHERE action='product.edit' ORDER BY id")).rows,
    records: (await db.query("SELECT * FROM idempotency_records WHERE scope LIKE 'product-edit:%' ORDER BY scope,key")).rows, untouched: await untouched(db) };
}
async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try { return await Promise.race([promise, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Isolated metadata latch did not arrive.')), 4000); })]); }
  finally { if (timer) clearTimeout(timer); }
}
function observe(db: Db, intercept: (sql: string, invoke: () => unknown) => unknown) {
  const original = db.tx, real = db.tx.bind(db);
  db.tx = (async run => real(async client => run(new Proxy(client, { get(target, property) {
    if (property === 'query') return (...args: unknown[]) => intercept(String(args[0]), () => Reflect.apply(target.query, target, args));
    const value = Reflect.get(target, property); return typeof value === 'function' ? value.bind(target) : value;
  } })))) as Db['tx'];
  return () => { db.tx = original; };
}

test('partial edit acknowledges only submitted fields and preserves inherited long metadata, stock and identities', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), operator = await user(db, 'operator'), product = await fixture(db, catalog, actor);
  const inherited = { description: 'legacy'.repeat(6000), brand: 'b'.repeat(150), category: 'c'.repeat(250), images: Array(12).fill('/images/Inherited.JPG') };
  await db.query('UPDATE products SET description=$2,brand=$3,category=$4,images=$5 WHERE id=$1', [product.id, inherited.description, inherited.brand, inherited.category, JSON.stringify(inherited.images)]);
  const protectedRows = await untouched(db), key = randomUUID(), result = await catalog.edit(product.id, { name: '  Saved product  ', version: product.version }, operator, key);
  assert.deepEqual(result.intent, { name: 'Saved product' }); assert.equal(result.beforeVersion, 1); assert.equal(result.afterVersion, 2); assert.equal(result.actorId, operator.id);
  const current = await catalog.get(product.id) as unknown as Product;
  for (const field of ['description', 'brand', 'category', 'images'] as const) assert.deepEqual(current[field], inherited[field]);
  assert.equal(current.name, 'Saved product'); assert.deepEqual(await untouched(db), protectedRows);
  const all = await effects(db, product.id); assert.equal(all.jobs.length, 1); assert.equal(all.jobs[0].id, result.contentJobId); assert.equal(all.jobs[0].kind, 'content'); assert.equal(all.jobs[0].status, 'pending'); assert.equal(all.jobs[0].target_version, 2); assert.equal(all.jobs[0].variant_id, null); assert.deepEqual(all.jobs[0].payload, {contentFields:['title']});
  assert.equal(all.audits.length, 1); assert.deepEqual(all.audits[0].detail, { before: { name: product.name, brand: inherited.brand, category: inherited.category }, after: { name: 'Saved product', version: 1 } });
  assert.equal(all.records.length, 1); assert.equal(all.records[0].request_hash, hash(productEditIntentJson(result.intent)));
  assert.equal(JSON.stringify(result).includes(inherited.description), false);
}));

test('concurrent same-key edits replay the original acknowledgement after later edits and independent local archival', { skip: !enabled }, async () => isolated(async (db, catalog, edits) => {
  const actor = await user(db), product = await fixture(db, catalog, actor), key = randomUUID(), body = { name: 'Original committed name', images: ['/images/First.JPG', '/images/Second.JPG'], version: 1 };
  const results = await Promise.all(Array.from({ length: 8 }, (_unused, index) => catalog.edit(index % 2 ? product.id.toUpperCase() : product.id, body, index % 2 ? { ...actor, id: actor.id.toUpperCase() } : actor, key)));
  for (const result of results) assert.deepEqual(result, results[0]);
  const initial = await effects(db, product.id); assert.equal(initial.product.version, 2); assert.equal(initial.jobs.length, 1); assert.equal(initial.audits.length, 1); assert.equal(initial.records.length, 1);
  await catalog.edit(product.id, { name: 'Later name', description: 'Later description', version: 2 }, actor, randomUUID());
  const beforeArchive = await effects(db,product.id);
  await catalog.archive(product.id, actor, randomUUID());
  const beforeReplay = await effects(db, product.id);
  // Local archival is not a request to remove the external/site listing (#48).
  assert.equal(beforeReplay.product.inventory_archived,true);
  assert.equal(beforeReplay.product.status,beforeArchive.product.status);
  assert.equal(beforeReplay.product.website_published,beforeArchive.product.website_published);
  assert.equal(beforeReplay.product.trendyol_desired,beforeArchive.product.trendyol_desired);
  assert.deepEqual(beforeReplay.jobs,beforeArchive.jobs);
  assert.deepEqual(await catalog.edit(product.id.toUpperCase(), { ...body, version: 999 }, { ...actor, id: actor.id.toUpperCase() }, key), results[0]);
  assert.deepEqual(await edits.attempt(product.id, actor, key), { state: 'committed', actorId: actor.id, productId: product.id, idempotencyKey: key, result: results[0] });
  assert.deepEqual(await effects(db, product.id), beforeReplay); assert.equal(beforeReplay.product.name, 'Later name');
}));

test('same-key changed, omitted or reordered intent conflicts atomically while refreshed version replays', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(db, catalog, actor), key = randomUUID();
  const body = { name: '  Saved name ', brand: ' MiXeD ', images: ['/images/First.JPG', '/images/Second.JPG'], version: 1 };
  const result = await catalog.edit(product.id, body, actor, key), before = await effects(db, product.id);
  for (const patch of [{ name: 'Different name' }, { brand: 'MiXeD' }, { description: '' }, { images: [...body.images].reverse() }]) await assert.rejects(() => catalog.edit(product.id, { ...body, ...patch, version: 2 }, actor, key), error => code(error, 'IDEMPOTENCY_CONFLICT'));
  const { brand: _brand, ...omitted } = body;
  await assert.rejects(() => catalog.edit(product.id, { ...omitted, version: 2 }, actor, key), error => code(error, 'IDEMPOTENCY_CONFLICT'));
  assert.deepEqual(await catalog.edit(product.id, { ...body, name: 'Saved name', version: 2 }, actor, key), result);
  assert.deepEqual(await effects(db, product.id), before);
}));

test('actor, product and opaque key case remain distinct idempotency scopes', { skip: !enabled }, async () => isolated(async (db, catalog, edits) => {
  const actor = await user(db), other = await user(db, 'operator'), product = await fixture(db, catalog, actor), second = await fixture(db, catalog, actor), key = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const first = await catalog.edit(product.id, { name: 'First', version: 1 }, actor, key);
  const upper = await catalog.edit(product.id, { name: 'Upper key', version: first.afterVersion }, actor, key.toUpperCase());
  const differentActor = await catalog.edit(product.id, { name: 'Other actor', version: upper.afterVersion }, other, key);
  await catalog.edit(second.id, { name: 'Other product', version: 1 }, actor, key);
  assert.equal(differentActor.afterVersion, 4); assert.equal((await effects(db, product.id)).records.length, 4);
  assert.deepEqual(await edits.attempt(second.id, other, key), { state: 'unconfirmed', actorId: other.id, productId: second.id, idempotencyKey: key });
}));

test('identical values and an empty patch still commit one revision and audit each without unwanted jobs', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(db, catalog, actor, false);
  const same = await catalog.edit(product.id, { name: product.name, description: product.description, brand: product.brand, category: product.category, images: product.images, version: 1 }, actor, randomUUID());
  const key = randomUUID(), empty = await catalog.edit(product.id, { version: same.afterVersion }, actor, key);
  assert.equal(same.afterVersion, 2); assert.equal(empty.afterVersion, 3); assert.deepEqual(empty.intent, {}); assert.equal(same.contentJobId, null); assert.equal(empty.contentJobId, null);
  const before = await effects(db, product.id); assert.equal(before.jobs.length, 0); assert.equal(before.audits.length, 2); assert.equal(before.records.length, 2);
  assert.deepEqual(await catalog.edit(product.id, { version: 99 }, actor, key), empty); assert.deepEqual(await effects(db, product.id), before);
}));

test('overridden central fields and identity-only edits never resend channel photos or unrelated content', { skip: !enabled }, async () => isolated(async (db, catalog) => {
 const actor=await user(db),product=await fixture(db,catalog,actor);
 await db.query('UPDATE products SET trendyol_override=$2 WHERE id=$1',[product.id,JSON.stringify({title:'Channel title',images:['/images/channel.png']})]);
 const first=await catalog.edit(product.id,{name:'Central-only title',images:['/images/new-central.png'],brand:'New central brand',category:'New central category',version:1},actor,randomUUID());
 assert.equal(first.contentJobId,null);
 const second=await catalog.edit(product.id,{description:'Changed explicit description',version:2},actor,randomUUID());
 const jobs=(await effects(db,product.id)).jobs;assert.equal(jobs.length,1);assert.equal(jobs[0].id,second.contentJobId);assert.deepEqual(jobs[0].payload,{contentFields:['description']});
}));

test('catalog-only staff may save locally but cannot enqueue an external content update', { skip: !enabled }, async () => isolated(async (db, catalog) => {
 const admin=await user(db),operator=await user(db,'operator'),product=await fixture(db,catalog,admin);
 await db.query('UPDATE users SET capability_overrides=$2 WHERE id=$1',[operator.id,JSON.stringify({'channel.publish':false})]);
 const result=await catalog.edit(product.id,{name:'Local edit awaiting channel review',version:1},operator,randomUUID());assert.equal(result.contentJobId,null);
 const row=(await db.query('SELECT name,trendyol_content_pending,trendyol_content_fields FROM products WHERE id=$1',[product.id])).rows[0];assert.deepEqual(row,{name:'Local edit awaiting channel review',trendyol_content_pending:true,trendyol_content_fields:['title']});
 assert.equal((await db.query("SELECT count(*)::int AS n FROM sync_jobs WHERE channel='trendyol' AND kind='content'")).rows[0].n,0);
}));

test('stale, unsupported, invalid, inactive and exhausted edits leave all effects unchanged', { skip: !enabled }, async () => isolated(async (db, catalog, edits) => {
  const actor = await user(db), inactive = await user(db, 'admin', false), product = await fixture(db, catalog, actor), before = await effects(db, product.id);
  await assert.rejects(() => catalog.edit(product.id, { name: 'Stale', version: 99 }, actor, randomUUID()), error => code(error, 'PRODUCT_EDIT_REVIEW_CHANGED'));
  for (const patch of [{ balance: 1 }, { sku: 'new' }, { modelCode: 'new' }, { status: 'active' }, { images: ['https://u:p@example.invalid/A.jpg'] }, { brand: null }]) await assert.rejects(() => catalog.edit(product.id, { name: 'Never saved', version: 1, ...patch }, actor, randomUUID()));
  await assert.rejects(() => catalog.edit(product.id, { name: 'Never saved', version: 1 }, actor, undefined));
  await assert.rejects(() => catalog.edit(randomUUID(), { name: 'Never saved', version: 1 }, actor, randomUUID()));
  await assert.rejects(() => catalog.edit(product.id, { name: 'Never saved', version: 1 }, inactive, randomUUID()), ForbiddenException);
  await assert.rejects(() => edits.attempt(product.id, inactive, randomUUID()), ForbiddenException);
  assert.deepEqual(await effects(db, product.id), before);
  await db.query('UPDATE products SET version=2147483647 WHERE id=$1', [product.id]); const exhausted = await effects(db, product.id);
  await assert.rejects(() => catalog.edit(product.id, { version: 2147483647 }, actor, randomUUID()), error => code(error, 'PRODUCT_EDIT_LIMIT_EXCEEDED')); assert.deepEqual(await effects(db, product.id), exhausted);
}));

test('late audit failure rolls back metadata revision, pending job and durable operation together', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(db, catalog, actor);
  await db.query("CREATE FUNCTION fail_product_edit_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='product.edit' THEN RAISE EXCEPTION 'Isolated metadata audit failure'; END IF; RETURN NEW; END; $$");
  await db.query('CREATE TRIGGER fail_product_edit_audit BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION fail_product_edit_audit()');
  const before = await effects(db, product.id); await assert.rejects(() => catalog.edit(product.id, { name: 'Rollback', version: 1 }, actor, randomUUID())); assert.deepEqual(await effects(db, product.id), before);
}));

test('malformed or coherently altered stored acknowledgements fail closed for replay and read-only recovery', { skip: !enabled }, async () => isolated(async (db, catalog, edits) => {
  const actor = await user(db), product = await fixture(db, catalog, actor), key = randomUUID(), body = { name: 'Recorded name', version: 1 };
  const result = await catalog.edit(product.id, body, actor, key), operationScope = `product-edit:${actor.id}:${product.id}`;
  for (const damaged of [{}, { ...result, customer: { secret: 'never-return' } }, { ...result, afterVersion: 99 }, { ...result, productId: randomUUID() },
    { ...result, intent: { name: 'Coherently replaced name' } }, { ...result, unexpected: 'x'.repeat(PRODUCT_EDIT_RESPONSE_BYTES_MAX + 1) }]) {
    await db.query('UPDATE idempotency_records SET response=$3 WHERE scope=$1 AND key=$2', [operationScope, key, JSON.stringify(damaged)]);
    const before = await effects(db, product.id);
    await assert.rejects(() => edits.attempt(product.id, actor, key), ConflictException);
    await assert.rejects(() => catalog.edit(product.id, body, actor, key), ConflictException);
    assert.deepEqual(await effects(db, product.id), before);
  }
  await db.query('UPDATE idempotency_records SET response=$3,request_hash=$4 WHERE scope=$1 AND key=$2', [operationScope, key, JSON.stringify(result), '0'.repeat(64)]);
  const before = await effects(db, product.id); await assert.rejects(() => edits.attempt(product.id, actor, key), ConflictException); assert.deepEqual(await effects(db, product.id), before);
}));

test('read-only same-key check waits for an in-flight edit and sees its committed receipt', { skip: !enabled }, async () => isolated(async (db, catalog, edits) => {
  const actor = await user(db), product = await fixture(db, catalog, actor), key = randomUUID();
  let inserted!: () => void, release!: () => void, waited!: () => void, advisoryCalls = 0;
  const reached = new Promise<void>(resolve => { inserted = resolve; }), gate = new Promise<void>(resolve => { release = resolve; }), readerWaiting = new Promise<void>(resolve => { waited = resolve; });
  const restore = observe(db, (sql, invoke) => {
    if (sql.startsWith('INSERT INTO idempotency_records')) return (async () => { inserted(); await gate; return invoke(); })();
    if (sql.includes('pg_advisory_xact_lock') && ++advisoryCalls === 2) waited();
    return invoke();
  });
  const writer = catalog.edit(product.id, { name: 'Commit after reader waits', version: 1 }, actor, key);
  let reader: ReturnType<ProductEditsService['attempt']> | undefined;
  try {
    await bounded(reached); reader = edits.attempt(product.id, actor, key); await bounded(readerWaiting); release();
    const result = await bounded(writer), recovered = await bounded(reader);
    assert.deepEqual(recovered, { state: 'committed', actorId: actor.id, productId: product.id, idempotencyKey: key, result });
    const all = await effects(db, product.id); assert.equal(all.audits.length, 1); assert.equal(all.jobs.length, 1); assert.equal(all.records.length, 1);
  } finally { release(); await Promise.allSettled([writer, ...(reader ? [reader] : [])]); restore(); }
}));

test('read-only advisory wait rechecks revoked access before exposing an existing receipt', { skip: !enabled }, async () => isolated(async (db, catalog, edits) => {
  const actor = await user(db), product = await fixture(db, catalog, actor), key = randomUUID(); await catalog.edit(product.id, { name: 'Saved name', version: 1 }, actor, key);
  const held = await db.pool.connect(); let waited!: () => void, reader: ReturnType<ProductEditsService['attempt']> | undefined;
  const waiting = new Promise<void>(resolve => { waited = resolve; });
  const restore = observe(db, (sql, invoke) => { if (sql.includes('pg_advisory_xact_lock')) waited(); return invoke(); });
  try {
    await held.query('BEGIN'); await held.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`product-edit:${actor.id}:${product.id}:${key}`]);
    reader = edits.attempt(product.id, actor, key); const rejected = assert.rejects(reader, ForbiddenException);
    await bounded(waiting); await db.query('UPDATE users SET active=false WHERE id=$1', [actor.id]); await held.query('COMMIT'); await bounded(rejected);
    assert.equal((await effects(db, product.id)).audits.length, 1);
  } finally { await held.query('ROLLBACK'); held.release(); if (reader) await Promise.allSettled([reader]); restore(); }
}));

test('a current-role change waiting ahead of the edit user lock prevents any first write', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(db, catalog, actor), before = await effects(db, product.id), held = await db.pool.connect();
  let waited!: () => void, writer: ReturnType<CatalogService['edit']> | undefined;
  const waiting = new Promise<void>(resolve => { waited = resolve; });
  const restore = observe(db, (sql, invoke) => { if (sql.includes('FROM users') && sql.endsWith('FOR SHARE')) waited(); return invoke(); });
  try {
    await held.query('BEGIN'); await held.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [actor.id]);
    writer = catalog.edit(product.id, { name: 'Never authorized', version: 1 }, actor, randomUUID()); const rejected = assert.rejects(writer, ForbiddenException);
    await bounded(waiting); await held.query('UPDATE users SET active=false WHERE id=$1', [actor.id]); await held.query('COMMIT'); await bounded(rejected);
    assert.deepEqual(await effects(db, product.id), before);
  } finally { await held.query('ROLLBACK'); held.release(); if (writer) await Promise.allSettled([writer]); restore(); }
}));
