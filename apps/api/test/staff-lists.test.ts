import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile,readdir } from 'node:fs/promises';
import pg from 'pg';
import { BadRequestException, ConflictException, ForbiddenException, type INestApplication } from '@nestjs/common';
import { ZodError } from 'zod';
import { Db, hash } from '../src/db.js';
import { settings } from '../src/config.js';
import { StaffListsService, type StaffPage } from '../src/staff-lists.js';
import type { Actor } from '../src/auth.js';

const enabled = process.env.ZENTRA_INTEGRATION_TEST === 'true';
const actor: Actor = { id: randomUUID(), email: `staff-page-admin-${randomUUID()}@example.invalid`, name: 'Staff paging admin', role: 'admin' };
const operator: Actor = { id: randomUUID(), email: `staff-page-operator-${randomUUID()}@example.invalid`, name: 'Staff paging operator', role: 'operator' };
const id = (prefix: string, index: number) => `${prefix}-0000-4000-8000-${String(index).padStart(12, '0')}`;
type Page = StaffPage<Record<string, unknown>>;
type Reader = (query: Record<string, string>, user: Actor) => Promise<Page>;
const changed = (error: unknown) => error instanceof ConflictException && (error.getResponse() as { code?: string }).code === 'STAFF_LIST_CHANGED';

test('staff query validation rejects ambiguous limits, repeated fields and unsupported filters before accessing the database', async () => {
  const neverDb = { tx: () => { throw new Error('Unexpected database access'); } } as unknown as Db;
  const reader = new StaffListsService(neverDb);
  for (const limit of ['0', '101', '-1', '1.0', '01', '', 100, ['2']]) await assert.rejects(() => reader.products({ limit }, actor), ZodError);
  for (const query of [{ search: 'x'.repeat(201) }, { search: ['a', 'b'] }, { sort: 'name' }, { cursor: '' }, { cursor: 'x'.repeat(1025) }]) await assert.rejects(() => reader.products(query, actor), ZodError);
  await assert.rejects(() => reader.movements({ variantId: 'bad-uuid' }, actor), ZodError);
  await assert.rejects(() => reader.audit({ search: 'x' }, actor), ZodError);
  await assert.rejects(() => reader.issues({ resolved: '1' }, actor), ZodError);
  for (const cursor of ['%', 'e30=', Buffer.from('{}').toString('base64url'), Buffer.from('not JSON').toString('base64url')]) await assert.rejects(() => reader.products({ cursor }, actor), BadRequestException);
});

test('service defenses preserve admin-only audit access and reject unknown roles before any read', async () => {
  const neverDb = { tx: () => { throw new Error('Unexpected database access'); } } as unknown as Db;
  const reader = new StaffListsService(neverDb);
  await assert.rejects(() => reader.audit({}, operator), ForbiddenException);
  for (const resource of ['products', 'orders', 'movements', 'audit', 'issues'] as const) await assert.rejects(() => reader[resource]({}, { ...actor, role: 'viewer' } as unknown as Actor), ForbiddenException);
});

// Every fixture is created in its own schema inside the isolated acceptance DB.
// Validate both configured and actual DB identity before the first fixture write.
async function isolated(run: (db: Db, reader: StaffListsService) => Promise<void>) {
  assert.match(new URL(settings.databaseUrl).pathname, /^\/zentra_test_[0-9]+$/);
  const schema = `zn_staff_page_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: settings.databaseUrl });
  let db: Db | undefined, created = false;
  try {
    assert.match((await admin.query('SELECT current_database() AS name')).rows[0].name, /^zentra_test_[0-9]+$/);
    await admin.query(`CREATE SCHEMA ${schema}`); created = true;
    db = Object.create(Db.prototype) as Db;
    Object.defineProperty(db, 'pool', { value: new pg.Pool({ connectionString: settings.databaseUrl, options: `-c search_path=${schema}` }) });
    const migrations=new URL('../migrations/',import.meta.url);
    for(const name of(await readdir(migrations)).filter(name=>name.endsWith('.sql')).sort())await db.query(await readFile(new URL(name,migrations),'utf8'));
    for (const user of [actor, operator]) await db.query('INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,$4,$5)', [user.id, user.email, user.name, 'not-a-login-hash', user.role]);
    await run(db, new StaffListsService(db));
  } finally {
    await db?.onModuleDestroy();
    assert.match(schema, /^zn_staff_page_[0-9a-f]{32}$/);
    if (created) await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
}

async function products(db: Db, count: number, tied = false) {
  await db.query(`INSERT INTO products(id,name,brand,category,model_code,created_at)
    SELECT ('00000000-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid,'Ürün '||i,'ZN','Giyim','MODEL-'||i,
    '2026-01-01T00:00:00.123000Z'::timestamptz + CASE WHEN $2 THEN interval '0' ELSE i * interval '1 microsecond' END FROM generate_series(1,$1::int) i`, [count, tied]);
  await db.query(`INSERT INTO variants(id,product_id,sku,barcode,price_cents,list_price_cents,vat_rate,origin)
    SELECT ('1000000a-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid,('00000000-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid,
    'SKU-'||i,'BAR-'||i,1000,1000,20,'TR' FROM generate_series(1,$1::int) i`, [count]);
  await db.query('INSERT INTO inventory_balances(variant_id,balance) SELECT id,5 FROM variants');
}
async function sales(db: Db, count: number, tied = false) {
  await db.query(`INSERT INTO sales(id,channel,external_id,token_hash,status,total_cents,created_at)
    SELECT ('20000000-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid,CASE WHEN i%2=0 THEN 'website' ELSE 'trendyol' END,
    'REF-'||i,'private-checkout-hash-'||i,'pending',1234,
    '2026-01-01T00:00:00.123000Z'::timestamptz + CASE WHEN $2 THEN interval '0' ELSE i * interval '1 microsecond' END FROM generate_series(1,$1::int) i`, [count, tied]);
  await db.query("INSERT INTO external_orders(sale_id,seller_id,order_number) SELECT id,'test-seller','ORDER-'||external_id FROM sales WHERE channel='trendyol'");
}
async function logs(db: Db, count: number, tied = false) {
  const at = "'2026-01-01T00:00:00.123000Z'::timestamptz + CASE WHEN $2 THEN interval '0' ELSE i * interval '1 microsecond' END";
  await db.query(`INSERT INTO inventory_movements(id,variant_id,kind,delta,balance_after,reference,reason,actor_id,created_at)
    SELECT ('30000000-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid,$3,'paging-fixture',0,5,'MOVE-'||i,'Read-only paging fixture',$4,${at} FROM generate_series(1,$1::int) i`, [count, tied, id('1000000a', 1), actor.id]);
  await db.query(`INSERT INTO audit_logs(id,actor_id,action,entity_id,detail,created_at)
    SELECT ('40000000-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid,$3,'paging.fixture','AUDIT-'||i,'{}'::jsonb,${at} FROM generate_series(1,$1::int) i`, [count, tied, actor.id]);
  await db.query(`INSERT INTO stock_issues(id,variant_id,reference,kind,detail,created_at)
    SELECT ('50000000-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid,$3,'ISSUE-'||i,'paging_fixture','Fixture review',${at} FROM generate_series(1,$1::int) i`, [count, tied, id('1000000a', 1)]);
}
async function all(read: Reader, query: Record<string, string> = {}, user = actor) {
  const items: Record<string, unknown>[] = [];
  let cursor: string | null = null, asOf = '', total = -1, pages = 0;
  do {
    const page = await read({ ...query, ...(cursor ? { cursor } : {}) }, user);
    assert.ok(page.items.length <= Number(query.limit ?? 100));
    assert.equal(typeof page.pageCursor, 'string');
    assert.match(page.asOf, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    if (!pages) { asOf = page.asOf; total = page.total; } else { assert.equal(page.asOf, asOf); assert.equal(page.total, total); }
    items.push(...page.items); cursor = page.nextCursor; pages++;
    assert.ok(pages <= Math.ceil(total / Number(query.limit ?? 100)) + 1, 'Continuation cannot loop or exceed bounded page count.');
  } while (cursor);
  return { items, total, asOf, pages };
}
const expected = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => id(prefix, count - index));

test('all five readers reach overflow records beyond former caps with bounded pages and no duplicated or missing IDs', { skip: !enabled }, async () => isolated(async (db, reader) => {
  await products(db, 505); await sales(db, 205); await logs(db, 305);
  for (const [resource, prefix, count] of [['products', '00000000', 505], ['orders', '20000000', 205], ['movements', '30000000', 305], ['audit', '40000000', 305], ['issues', '50000000', 305]] as const) {
    const result = await all(reader[resource].bind(reader));
    assert.equal(result.total, count); assert.equal(result.pages, Math.ceil(count / 100));
    assert.deepEqual(result.items.map(item => item.id), expected(prefix, count));
    assert.equal(new Set(result.items.map(item => item.id)).size, count);
  }
  assert.deepEqual((await all(reader.products.bind(reader), { search: 'SKU-1' }, operator)).items.map(item => item.id), expected('00000000', 505).filter(value => /^1/.test(String(Number(value.slice(-12))))));
  const oldOrder = await reader.orders({ search: 'ORDER-REF-1' }, operator);
  assert.equal(oldOrder.total, 56); assert.ok(oldOrder.items.some(item => item.id === id('20000000', 1)));
  await db.query('UPDATE variants SET barcode=$2 WHERE id=$1', [id('1000000a', 1), '000Older_Barcode']);
  assert.deepEqual((await reader.products({ search: '000older_barcode' }, operator)).items.map(item => item.id), [id('00000000', 1)]);
}));

test('tied timestamps order by UUID and microseconds within one millisecond retain their exact cursor position', { skip: !enabled }, async () => isolated(async (db, reader) => {
  await products(db, 4, true); await sales(db, 4, true); await logs(db, 4, true);
  for (const [resource, prefix] of [['products', '00000000'], ['orders', '20000000'], ['movements', '30000000'], ['audit', '40000000'], ['issues', '50000000']] as const) assert.deepEqual((await all(reader[resource].bind(reader), { limit: '1' })).items.map(item => item.id), expected(prefix, 4));
  await db.query("UPDATE products SET created_at='2026-01-01T00:00:00.123999Z' WHERE id=$1", [id('00000000', 1)]);
  await db.query("UPDATE products SET created_at='2026-01-01T00:00:00.123001Z' WHERE id=$1", [id('00000000', 2)]);
  const first = await reader.products({ limit: '1' }, actor);
  assert.equal(first.items[0].id, id('00000000', 1));
  const payload = JSON.parse(Buffer.from(first.nextCursor!, 'base64url').toString('utf8'));
  assert.equal(payload.after.createdAt, '2026-01-01T00:00:00.123999Z');
  assert.deepEqual((await all(reader.products.bind(reader), { limit: '1' })).items.map(item => item.id), [id('00000000', 1), id('00000000', 2), id('00000000', 4), id('00000000', 3)]);
}));

test('private product search preserves Turkish literal fields and finds model, deep SKU and barcode records without wildcard or description matches', { skip: !enabled }, async () => isolated(async (db, reader) => {
  await products(db, 6);
  await db.query("UPDATE products SET name=CASE WHEN id=$1 THEN $6 WHEN id=$2 THEN $7 WHEN id=$3 THEN $8 ELSE name END,brand=CASE WHEN id=$4 THEN 'ÖZELMARKA' ELSE brand END,category=CASE WHEN id=$5 THEN 'ÇOCUK' ELSE category END,description='SadeceAçıklama',model_code='SadeceModel-'||id WHERE true", [id('00000000', 1), id('00000000', 2), id('00000000', 3), id('00000000', 4), id('00000000', 5), 'İPEK', 'IPLIK', "Etiket %_' özel"]);
  await db.query("UPDATE variants SET sku=' MiXeD_SKU ',barcode='000AbC_İĞNE' WHERE id=$1", [id('1000000a', 6)]);
  for (const [search, index] of [['ipek', 1], ['ıplık', 2], ["%_'", 3], ['özelmarka', 4], ['çocuk', 5], ['mixed_sku', 6], ['000abc_iğne', 6]] as const) assert.deepEqual((await reader.products({ search }, operator)).items.map(item => item.id), [id('00000000', index)]);
  for (const search of ['iplik', 'SadeceAçıklama', ' ipek ']) assert.equal((await reader.products({ search }, actor)).total, 0);
  assert.deepEqual((await reader.products({search:'SadeceModel'},actor)).items.map(item=>item.id),expected('00000000',6));
  assert.deepEqual((await reader.products({search:'SadeceModel-'+id('00000000',3)},actor)).items.map(item=>item.id),[id('00000000',3)]);
  assert.equal((await reader.products({ search: '%' }, actor)).total, 1);
  assert.equal((await reader.products({ search: '_' }, actor)).total, 2);
}));

test('private sales search covers ID, external reference, order number and channel with literal Turkish/wildcard matching and no checkout secrets', { skip: !enabled }, async () => isolated(async (db, reader) => {
  await sales(db, 4);
  await db.query('UPDATE sales SET external_id=$2 WHERE id=$1', [id('20000000', 1), "İPEK%_' opaque"]);
  await db.query('UPDATE external_orders SET order_number=$2 WHERE sale_id=$1', [id('20000000', 3), 'IPLIK-3']);
  for (const search of ['ipek', "%_'", id('20000000', 1).toUpperCase()]) assert.deepEqual((await reader.orders({ search }, operator)).items.map(item => item.id), [id('20000000', 1)]);
  assert.deepEqual((await reader.orders({ search: 'ıplık' }, actor)).items.map(item => item.id), [id('20000000', 3)]);
  assert.equal((await reader.orders({ search: 'iplik' }, actor)).total, 0);
  assert.deepEqual((await reader.orders({ search: 'website' }, actor)).items.map(item => item.id), [id('20000000', 4), id('20000000', 2)]);
  const page = await reader.orders({}, actor);
  assert.doesNotMatch(JSON.stringify(page), /token_hash|private-checkout-hash|customer|password|csrf/i);
  for (const item of page.items) assert.equal(item.totalCents, item.channel === 'website' ? 1234 : null);
}));

test('cursor scope rejects changed resource, filter, page size, actor or role and malformed/future/tampered anchors safely', { skip: !enabled }, async () => isolated(async (db, reader) => {
  await products(db, 3); await sales(db, 3); await logs(db, 3);
  const first = await reader.products({ limit: '1', search: 'Ürün' }, actor), cursor = first.nextCursor!;
  for (const [read, query, user] of [
    [reader.orders.bind(reader), { limit: '1', search: 'Ürün', cursor }, actor],
    [reader.products.bind(reader), { limit: '2', search: 'Ürün', cursor }, actor],
    [reader.products.bind(reader), { limit: '1', search: 'ürün', cursor }, actor],
    [reader.products.bind(reader), { limit: '1', search: 'Ürün', cursor }, operator],
    [reader.products.bind(reader), { limit: '1', search: 'Ürün', cursor }, { ...actor, role: 'operator' }],
  ] as Array<[Reader, Record<string, string>, Actor]>) await assert.rejects(() => read(query, user), BadRequestException);
  assert.equal((await reader.products({ limit: '1', search: 'Ürün', cursor }, { ...actor, id: actor.id.toUpperCase() })).items[0].id, id('00000000', 2));
  const original = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  for (const transform of [
    (value: typeof original) => ({ ...value, asOf: '2026-01-02T00:00:00.000000Z' }),
    (value: typeof original) => ({ ...value, asOf: '9999-01-01T00:00:00.000000Z' }),
    (value: typeof original) => ({ ...value, asOf: '2026-02-30T00:00:00.000000Z' }),
    (value: typeof original) => ({ ...value, asOf: value.asOf.replace(/\d{3}Z$/, 'Z') }),
    (value: typeof original) => ({ ...value, after: { ...value.after, id: randomUUID() } }),
    (value: typeof original) => ({ ...value, after: { ...value.after, createdAt: '2026-01-01T00:00:00.123001Z' } }),
    (value: typeof original) => ({ ...value, unsupported: true }),
  ]) await assert.rejects(() => reader.products({ limit: '1', search: 'Ürün', cursor: Buffer.from(JSON.stringify(transform(original))).toString('base64url') }, actor), BadRequestException);
  const movement = await reader.movements({ limit: '1', variantId: id('1000000a', 1) }, actor);
  assert.equal((await reader.movements({ limit: '1', variantId: id('1000000a', 1).toUpperCase(), cursor: movement.nextCursor! }, actor)).items.length, 1);
  await assert.rejects(() => reader.movements({ limit: '1', variantId: id('1000000a', 2), cursor: movement.nextCursor! }, actor), BadRequestException);
}));

test('cohort excludes newly inserted records until refresh while existing stock, prices, sale status and metadata remain live', { skip: !enabled }, async () => isolated(async (db, reader) => {
  await products(db, 3); await sales(db, 3);
  const productPage = await reader.products({ limit: '1' }, actor), salePage = await reader.orders({ limit: '1' }, actor);
  await db.query('INSERT INTO products(id,name,brand,category,model_code,created_at) VALUES($1,$2,$3,$4,$5,$6::timestamptz + interval \'1 microsecond\')', [id('00000000', 4), 'Yeni ürün', 'ZN', 'Giyim', 'MODEL-4', productPage.asOf]);
  await db.query("INSERT INTO sales(id,channel,status,created_at) VALUES($1,'website','pending',$2::timestamptz + interval '1 microsecond')", [id('20000000', 4), salePage.asOf]);
  await db.query("UPDATE products SET name='Düzenlenmiş ürün',version=version+1 WHERE id=$1", [id('00000000', 2)]);
  await db.query('UPDATE variants SET price_cents=1900,list_price_cents=1900,version=version+1 WHERE id=$1', [id('1000000a', 2)]);
  await db.query('UPDATE inventory_balances SET balance=9,reserved=2,safety=1,allocated=1,version=version+1 WHERE variant_id=$1', [id('1000000a', 2)]);
  await db.query("UPDATE sales SET status='paid',updated_at=now() WHERE id=$1", [id('20000000', 2)]);
  const nextProduct = await reader.products({ limit: '1', cursor: productPage.nextCursor! }, actor);
  assert.equal(nextProduct.total, 3); assert.equal(nextProduct.asOf, productPage.asOf); assert.equal(nextProduct.items[0].id, id('00000000', 2));
  assert.equal(nextProduct.items[0].name, 'Düzenlenmiş ürün');
  const variant = (nextProduct.items[0].variants as Array<Record<string, unknown>>)[0]; assert.equal(variant.priceCents, 1900); assert.equal(variant.available, 5);
  const nextSale = await reader.orders({ limit: '1', cursor: salePage.nextCursor! }, actor);
  assert.equal(nextSale.total, 3); assert.equal(nextSale.items[0].id, id('20000000', 2)); assert.equal(nextSale.items[0].status, 'paid');
  assert.equal(nextProduct.pageCursor, productPage.nextCursor);
  const previous = await reader.products({ limit: '1', cursor: productPage.pageCursor }, actor);
  assert.equal(previous.total, 3); assert.equal(previous.asOf, productPage.asOf); assert.equal(previous.items[0].id, id('00000000', 3));
  assert.equal(previous.pageCursor, productPage.pageCursor);
  assert.equal((await reader.products({}, actor)).total, 4); assert.equal((await reader.orders({}, actor)).total, 4);
}));

test('search membership changes or resolved issues require typed restart while nonmembership edits keep cursors usable', { skip: !enabled }, async () => isolated(async (db, reader) => {
  await products(db, 3); await sales(db, 3); await logs(db, 3);
  const first = await reader.products({ search: 'Ürün', limit: '1' }, actor);
  await db.query('UPDATE products SET name=$2 WHERE id=$1', [id('00000000', 2), 'Ürün yeni ad']);
  assert.equal((await reader.products({ search: 'Ürün', limit: '1', cursor: first.nextCursor! }, actor)).items[0].name, 'Ürün yeni ad');
  await db.query('UPDATE products SET name=$2 WHERE id=$1', [id('00000000', 1), 'Artık eşleşmeyen']);
  await assert.rejects(() => reader.products({ search: 'Ürün', limit: '1', cursor: first.nextCursor! }, actor), changed);
  assert.equal((await reader.products({ search: 'Ürün' }, actor)).total, 2);
  const orders = await reader.orders({ search: 'REF-', limit: '1' }, actor);
  await db.query('UPDATE sales SET external_id=$2 WHERE id=$1', [id('20000000', 2), 'Removed membership']);
  await assert.rejects(() => reader.orders({ search: 'REF-', limit: '1', cursor: orders.nextCursor! }, actor), changed);
  const issues = await reader.issues({ limit: '1' }, actor);
  await db.query('UPDATE stock_issues SET resolved_at=now() WHERE id=$1', [id('50000000', 2)]);
  await assert.rejects(() => reader.issues({ limit: '1', cursor: issues.nextCursor! }, actor), changed);
  assert.equal((await reader.issues({}, operator)).total, 2);
}));

test('joined issue identity survives product paging, variantless issues remain explicit, and reads change no persisted stock or audit rows', { skip: !enabled }, async () => isolated(async (db, reader) => {
  await products(db, 505); await logs(db, 2);
  await db.query('INSERT INTO stock_issues(id,reference,kind,detail) VALUES($1,$2,$3,$4)', [randomUUID(), 'UNMAPPED', 'unmapped_barcode', 'Unknown incoming barcode']);
  const before = await db.query('SELECT (SELECT count(*) FROM audit_logs) AS audits,(SELECT count(*) FROM inventory_movements) AS movements,(SELECT sum(balance) FROM inventory_balances) AS balance,(SELECT sum(reserved) FROM inventory_balances) AS reserved');
  const firstProducts = await reader.products({}, operator); assert.equal(firstProducts.items.some(item => item.id === id('00000000', 1)), false);
  const issues = await reader.issues({}, operator);
  const mapped = issues.items.find(item => item.reference === 'ISSUE-1')!;
  assert.equal(mapped.productId, id('00000000', 1)); assert.equal(mapped.productName, 'Ürün 1'); assert.equal(mapped.sku, 'SKU-1');
  const unmapped = issues.items.find(item => item.reference === 'UNMAPPED')!;
  assert.equal(unmapped.variant_id, null); assert.equal(unmapped.productId, null); assert.equal(unmapped.productName, null); assert.equal(unmapped.sku, null);
  await reader.audit({}, actor); await reader.movements({}, actor);
  assert.deepEqual((await db.query('SELECT (SELECT count(*) FROM audit_logs) AS audits,(SELECT count(*) FROM inventory_movements) AS movements,(SELECT sum(balance) FROM inventory_balances) AS balance,(SELECT sum(reserved) FROM inventory_balances) AS reserved')).rows, before.rows);
}));

let httpDb: Db | undefined, app: INestApplication | undefined, base = '', httpAdmin: pg.Pool | undefined, httpSchema = '', httpSchemaCreated = false;
const adminToken = randomBytes(32).toString('hex'), operatorToken = randomBytes(32).toString('hex'), csrf = randomBytes(32).toString('hex');
async function http() {
  if (app) return;
  assert.match(new URL(settings.databaseUrl).pathname, /^\/zentra_test_[0-9]+$/);
  httpAdmin = new pg.Pool({ connectionString: settings.databaseUrl });
  assert.match((await httpAdmin.query('SELECT current_database() AS name')).rows[0].name, /^zentra_test_[0-9]+$/);
  httpSchema = `zn_staff_http_${randomUUID().replaceAll('-', '')}`;
  await httpAdmin.query(`CREATE SCHEMA ${httpSchema}`); httpSchemaCreated = true;
  httpDb = Object.create(Db.prototype) as Db;
  Object.defineProperty(httpDb, 'pool', { value: new pg.Pool({ connectionString: settings.databaseUrl, options: `-c search_path=${httpSchema}` }) });
  const migrations=new URL('../migrations/',import.meta.url);
  for(const name of(await readdir(migrations)).filter(name=>name.endsWith('.sql')).sort())await httpDb.query(await readFile(new URL(name,migrations),'utf8'));
  for (const [user, token] of [[actor, adminToken], [operator, operatorToken]] as const) {
    await httpDb.query('INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,$4,$5)', [user.id, user.email, user.name, 'not-a-login-hash', user.role]);
    await httpDb.query("INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [hash(token), user.id, csrf]);
  }
  process.env.ZENTRA_NO_LISTEN = 'true'; const { bootstrap } = await import('../src/main.js'); app = await bootstrap(0); base = (await app.getUrl()) + '/api';
  // Swap the app's still-unused pool, keeping every injected service on one
  // isolated schema. Concurrent acceptance files cannot change these counts.
  const applicationDb = app.get(Db);
  await applicationDb.onModuleDestroy();
  Object.defineProperty(applicationDb, 'pool', { value: new pg.Pool({ connectionString: settings.databaseUrl, options: `-c search_path=${httpSchema}` }) });
}
after(async () => {
  await app?.close(); await httpDb?.onModuleDestroy();
  if (httpSchemaCreated) { assert.match(httpSchema, /^zn_staff_http_[0-9a-f]{32}$/); await httpAdmin!.query(`DROP SCHEMA ${httpSchema} CASCADE`); }
  await httpAdmin?.end();
});

test('HTTP readers require current sessions and audit role, expose bounded metadata, preserve users/dashboard and return safe cursor errors', { skip: !enabled }, async () => {
  await http();
  await products(httpDb!, 105); await sales(httpDb!, 5); await logs(httpDb!, 3);
  await httpDb!.query(`INSERT INTO users(id,email,name,password_hash,role)
    SELECT ('60000000-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid,'paging-staff-'||i||'@example.invalid','Paging staff '||i,'not-a-login-hash',CASE WHEN i=1 THEN 'admin' ELSE 'operator' END FROM generate_series(1,102) i`);
  for (const route of ['/products', '/orders', '/inventory/movements', '/inventory/issues', '/audit']) {
    assert.equal((await fetch(base + route + '?cursor=invalid')).status, 401);
    const admin = await fetch(base + route + '?limit=1', { headers: { Cookie: `zn_session=${adminToken}` } }); assert.equal(admin.status, 200);
    const body = await admin.json(); assert.ok(body.items.length <= 1); assert.equal(typeof body.total, 'number'); assert.equal(typeof body.asOf, 'string'); assert.equal(typeof body.pageCursor, 'string'); assert.ok(body.nextCursor === null || typeof body.nextCursor === 'string');
    const op = await fetch(base + route + '?limit=1', { headers: { Cookie: `zn_session=${operatorToken}` } }); assert.equal(op.status, route === '/audit' ? 403 : 200);
    const invalid = await fetch(base + route + '?cursor=invalid', { headers: { Cookie: `zn_session=${adminToken}` } }); assert.equal(invalid.status, 400); assert.deepEqual(Object.keys(await invalid.json()), ['message']);
  }
  for (const suffix of ['?limit=101', '?limit=1&limit=2', '?search=a&search=b', '?unexpected=1']) assert.equal((await fetch(base + '/products' + suffix, { headers: { Cookie: `zn_session=${adminToken}` } })).status, 400);
  const users = await (await fetch(base + '/users', { headers: { Cookie: `zn_session=${adminToken}` } })).json();
  assert.ok(users.items.some((user: { id: string }) => user.id === actor.id)); assert.ok(users.items.some((user: { id: string }) => user.id === operator.id)); assert.equal(users.nextCursor, undefined);
  assert.equal(users.items.length, 104); assert.equal(users.items.filter((user: { role: string; active: boolean }) => user.active && user.role === 'admin').length, 2);
  const dashboard = await (await fetch(base + '/dashboard', { headers: { Cookie: `zn_session=${adminToken}` } })).json();
  const counts = (await httpDb!.query('SELECT (SELECT count(*)::int FROM products) AS products,(SELECT count(*)::int FROM variants) AS variants,(SELECT coalesce(sum(balance),0)::int FROM inventory_balances) AS "stockUnits"')).rows[0];
  assert.equal(dashboard.products, counts.products); assert.equal(dashboard.variants, counts.variants); assert.equal(dashboard.stockUnits, counts.stockUnits);
});

test('HTTP preserves typed membership-restart code and invalidates cursor scope after same-account role change or session revocation', { skip: !enabled }, async () => {
  await http();
  const suffix = randomUUID(), ids = [randomUUID(), randomUUID(), randomUUID()];
  for (const product of ids) await httpDb!.query('INSERT INTO products(id,name,brand,category,model_code) VALUES($1,$2,$3,$4,$5)', [product, `Paging ${suffix}`, 'ZN', 'Test', product]);
  const headers = { Cookie: `zn_session=${adminToken}` }, query = new URLSearchParams({ search: suffix, limit: '1' });
  const first = await (await fetch(base + '/products?' + query, { headers })).json(); assert.equal(first.total, 3);
  await httpDb!.query('UPDATE products SET name=$2 WHERE id=$1', [ids[0], 'Membership removed']);
  query.set('cursor', first.nextCursor);
  const changedResponse = await fetch(base + '/products?' + query, { headers }); assert.equal(changedResponse.status, 409);
  const error = await changedResponse.json(); assert.equal(error.code, 'STAFF_LIST_CHANGED'); assert.deepEqual(Object.keys(error).sort(), ['code', 'message']);
  query.delete('cursor'); const refreshed = await (await fetch(base + '/products?' + query, { headers })).json(); assert.equal(refreshed.total, 2); query.set('cursor', refreshed.nextCursor);
  await httpDb!.query("UPDATE users SET role='operator' WHERE id=$1", [actor.id]);
  try {
    assert.equal((await fetch(base + '/products?' + query, { headers })).status, 400);
    assert.equal((await fetch(base + '/audit', { headers })).status, 403);
    await httpDb!.query('UPDATE users SET active=false WHERE id=$1', [actor.id]);
    assert.equal((await fetch(base + '/products?' + query, { headers })).status, 401);
  } finally { await httpDb!.query("UPDATE users SET role='admin',active=true WHERE id=$1", [actor.id]); }
});

// Stock attention tests appended after the unchanged original staff-list tests.
import type { Tx } from '../src/db.js';

type StockFixture = Record<string, unknown> & { id: string; createdAt: string; stockId: string | null };
const stockNow = '2026-05-01T12:30:45.654321Z';
function stockFixture(index: number, overrides: Record<string, unknown> = {}): StockFixture {
  const variantId = id('7000000a', index);
  return { id: variantId, stockId: variantId, productId: id('80000000', index), productName: `Stok ürünü ${index}`, name: `Stok ürünü ${index}`,
    brand: 'ZN', category: 'Giyim', productStatus: 'draft', sku: `STOCK-SKU-${index}`, barcode: `000-STOCK-${index}`, options: {},
    balance: 10, reserved: 1, safety: 2, allocated: 3, suspended: false, createdAt: `2026-01-01T00:00:00.123${String(index).padStart(3, '0')}Z`, ...overrides };
}
function stockMock(rows: StockFixture[], afterFacts?: () => void) {
  const queries: Array<{ sql: string; values?: unknown[] }> = [];
  const db = {
    query: () => { throw Error('Stock reads must use the transaction client.'); },
    tx: async (read: (client: Tx) => Promise<unknown>) => {
      const snapshot = structuredClone(rows);
      let readonly = false;
      const client = { query: async (sql: string, values?: unknown[]) => {
        queries.push({ sql, values });
        if (sql === 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY') { readonly = true; return { rows: [] }; }
        assert.equal(readonly, true, 'Read-only snapshot must be selected before metadata or payload queries.');
        assert.match(sql, /^SELECT /);
        if (sql.includes('clock_timestamp()')) return { rows: [{ value: stockNow }] };
        assert.match(sql, /FROM variants v JOIN products p ON p.id=v.product_id LEFT JOIN inventory_balances b ON b.variant_id=v.id/);
        if (sql.includes('WHERE v.created_at<=$1::timestamptz')) {
          assert.equal(values?.length, 1); assert.equal(typeof values?.[0], 'string');
          const result = snapshot.filter(row => row.createdAt <= String(values![0]));
          afterFacts?.(); return { rows: result };
        }
        assert.match(sql, /WHERE v.id=ANY\(\$1::uuid\[\]\)/);
        const selectedIds = values?.[0];
        assert.ok(Array.isArray(selectedIds) && selectedIds.length <= 100);
        return { rows: snapshot.filter(row => (selectedIds as string[]).includes(row.id)).reverse() };
      } } as unknown as Tx;
      return read(client);
    },
  } as unknown as Db;
  return { reader: new StaffListsService(db), queries };
}

test('stock query validation rejects invalid limits, state, repeated fields and unsupported selectors before DB access', async () => {
  const reader = new StaffListsService({ tx: () => { throw Error('Unexpected stock DB access'); } } as unknown as Db);
  for (const limit of ['0', '101', '-1', '1.0', '01', '', 100, ['2']]) await assert.rejects(() => reader.stock({ limit }, actor), ZodError);
  for (const query of [{ state: 'low' }, { state: 'ALL' }, { state: '' }, { state: ['all', 'deficit'] }, { search: ['x', 'y'] }, { search: 'x'.repeat(201) }, { variantId: randomUUID() }, { productId: randomUUID() }, { sort: 'sku' }, { cursor: '' }, { cursor: 'x'.repeat(1025) }]) await assert.rejects(() => reader.stock(query, actor), ZodError);
  for (const cursor of ['%', 'e30=', Buffer.from('{}').toString('base64url')]) await assert.rejects(() => reader.stock({ cursor }, actor), BadRequestException);
});

test('stock list permits admin/operator and rejects absent or unsupported actors before DB access', async () => {
  const { reader } = stockMock([]);
  for (const user of [actor, operator]) assert.deepEqual((await reader.stock({}, user)).summary, { variants: 0, unavailable: 0, suspended: 0, deficit: 0 });
  const never = new StaffListsService({ tx: () => { throw Error('Unexpected stock DB access'); } } as unknown as Db);
  await assert.rejects(() => never.stock({}, null as unknown as Actor), ForbiddenException);
  await assert.rejects(() => never.stock({}, { ...actor, role: 'viewer' } as unknown as Actor), ForbiddenException);
});

test('stock derives overlapping attention states and exact row payload without hiding draft/archived or suspended positive stock', async () => {
  const rows = [stockFixture(1), stockFixture(2, { balance: 6, productStatus: 'active' }), stockFixture(3, { balance: 1, reserved: 2, safety: 3, allocated: 4 }),
    stockFixture(4, { balance: 100, reserved: 0, safety: 0, allocated: 0, suspended: true, productStatus: 'archived' }),
    stockFixture(5, { balance: -3, reserved: 2, safety: 1, allocated: 1, suspended: true, options: { Beden: 'XL', Renk: 'İPEK' } })];
  const { reader, queries } = stockMock(rows);
  const expectedSummary = { variants: 5, unavailable: 4, suspended: 2, deficit: 2 };
  for (const [state, selected] of [['all', [5, 4, 3, 2, 1]], ['unavailable', [5, 4, 3, 2]], ['suspended', [5, 4]], ['deficit', [5, 3]]] as const) {
    const page = await reader.stock({ state }, operator);
    assert.deepEqual(page.summary, expectedSummary); assert.equal(page.total, selected.length);
    assert.deepEqual(page.items.map(row => row.id), selected.map(index => id('7000000a', index)));
  }
  const page = await reader.stock({}, actor), last = page.items[0];
  assert.deepEqual(Object.keys(last).sort(), ['id', 'productId', 'productName', 'productStatus', 'sku', 'barcode', 'options', 'balance', 'reserved', 'safety', 'allocated', 'suspended', 'available', 'capacityGap', 'createdAt'].sort());
  assert.equal(last.available, 0); assert.equal(last.capacityGap, 7); assert.deepEqual(last.options, { Beden: 'XL', Renk: 'İPEK' });
  assert.equal(page.items.find(row => row.id === id('7000000a', 1))!.available, 4);
  assert.equal(page.items.find(row => row.id === id('7000000a', 4))!.capacityGap, 0);
  assert.ok(queries.some(query => query.sql.includes('to_char(v.created_at')));
  assert.ok(queries.every(query => !/UPDATE|INSERT|DELETE|FOR UPDATE|COALESCE\(b\./.test(query.sql)));
});

test('stock search is Turkish literal, keeps opaque SKU/barcode spaces/wildcards and selects only matching sibling variant', async () => {
  const sameProduct = id('80000000', 1);
  const rows = [stockFixture(1, { productId: sameProduct, productName: 'İPEK', name: 'İPEK', sku: " MiXeD%_'SKU ", barcode: '000AbC_İĞNE' }),
    stockFixture(2, { productId: sameProduct, productName: 'İPEK', name: 'İPEK', sku: 'SIBLING', barcode: '000SIBLING' }),
    stockFixture(3, { productName: 'IPLIK', name: 'IPLIK', brand: 'ÖZELMARKA', category: 'ÇOCUK', options: { Note: 'OnlyOptionSearch' } })];
  const { reader } = stockMock(rows);
  for (const search of ["mixed%_'sku", " MiXeD%_'SKU ", '000abc_iğne', "%_'", '%', "_'SKU "]) assert.deepEqual((await reader.stock({ search }, actor)).items.map(row => row.id), [id('7000000a', 1)]);
  assert.deepEqual((await reader.stock({ search: 'ipek' }, actor)).items.map(row => row.id), [id('7000000a', 2), id('7000000a', 1)]);
  for (const search of ['ıplık', 'özelmarka', 'çocuk']) assert.deepEqual((await reader.stock({ search }, actor)).items.map(row => row.id), [id('7000000a', 3)]);
  for (const search of ['iplik', ' ipek ', 'OnlyOptionSearch']) assert.equal((await reader.stock({ search }, actor)).total, 0);
  assert.equal((await reader.stock({ search: 'x'.repeat(200) }, actor)).total, 0);
});

test('stock default/max pages are bounded while summary and total cover the complete search cohort', async () => {
  const rows = Array.from({ length: 105 }, (_, index) => stockFixture(index + 1, { balance: 0 }));
  const { reader } = stockMock(rows);
  const first = await reader.stock({}, actor);
  assert.equal(first.items.length, 100); assert.equal(first.total, 105); assert.deepEqual(first.summary, { variants: 105, unavailable: 105, suspended: 0, deficit: 105 });
  const next = await reader.stock({ cursor: first.nextCursor! }, actor);
  assert.equal(next.items.length, 5); assert.equal(next.nextCursor, null); assert.equal(next.pageCursor, first.nextCursor); assert.equal(next.asOf, first.asOf);
  assert.equal(new Set([...first.items, ...next.items].map(row => row.id)).size, 105);
  assert.deepEqual((await reader.stock({ search: 'unmatched' }, actor)).summary, { variants: 0, unavailable: 0, suspended: 0, deficit: 0 });
});

test('stock cursor binds state, search, limit, current actor/role and resource with canonical actor UUIDs', async () => {
  const { reader } = stockMock([stockFixture(1, { suspended: true }), stockFixture(2, { suspended: true }), stockFixture(3, { suspended: true })]);
  const first = await reader.stock({ limit: '1', state: 'suspended', search: 'STOCK-' }, actor), cursor = first.nextCursor!;
  for (const [query, user] of [[{ limit: '1', state: 'all', search: 'STOCK-', cursor }, actor], [{ limit: '1', state: 'suspended', search: 'stock-', cursor }, actor],
    [{ limit: '2', state: 'suspended', search: 'STOCK-', cursor }, actor], [{ limit: '1', state: 'suspended', search: 'STOCK-', cursor }, operator],
    [{ limit: '1', state: 'suspended', search: 'STOCK-', cursor }, { ...actor, role: 'operator' }]] as Array<[Record<string, string>, Actor]>) await assert.rejects(() => reader.stock(query, user), BadRequestException);
  await assert.rejects(() => reader.products({ limit: '1', search: 'STOCK-', cursor }, actor), BadRequestException);
  assert.equal((await reader.stock({ limit: '1', state: 'suspended', search: 'STOCK-', cursor }, { ...actor, id: actor.id.toUpperCase() })).items[0].id, id('7000000a', 2));
  const payload = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  assert.equal(payload.resource, 'stock'); assert.equal(payload.after.createdAt, '2026-01-01T00:00:00.123003Z');
  for (const altered of [{ ...payload, asOf: '9999-01-01T00:00:00.000000Z' }, { ...payload, after: { ...payload.after, createdAt: '2026-01-01T00:00:00.123Z' } }, { ...payload, state: 'suspended' }]) await assert.rejects(() => reader.stock({ limit: '1', state: 'suspended', search: 'STOCK-', cursor: Buffer.from(JSON.stringify(altered)).toString('base64url') }, actor), BadRequestException);
});

test('stock selected-membership revision survives live values and outside-filter summary edits but rejects membership changes', async () => {
  const rows = [stockFixture(1), stockFixture(2, { suspended: true }), stockFixture(3, { suspended: true })];
  const { reader } = stockMock(rows);
  const first = await reader.stock({ limit: '1', state: 'suspended' }, actor);
  rows[1].balance = 99; rows[0].balance = -100;
  const next = await reader.stock({ limit: '1', state: 'suspended', cursor: first.nextCursor! }, actor);
  assert.equal(next.items[0].balance, 99); assert.equal(next.items[0].available, 0); assert.equal(next.items[0].capacityGap, 0);
  assert.deepEqual(next.summary, { variants: 3, unavailable: 3, suspended: 2, deficit: 1 });
  rows[1].suspended = false;
  await assert.rejects(() => reader.stock({ limit: '1', state: 'suspended', cursor: first.nextCursor! }, actor), changed);
  assert.equal((await reader.stock({ state: 'suspended' }, actor)).total, 1);
});

test('stock preserves tied UUID and microsecond positions, frozen cohort and previous-page token', async () => {
  const rows = [stockFixture(1, { createdAt: '2026-01-01T00:00:00.123999Z' }), stockFixture(2, { createdAt: '2026-01-01T00:00:00.123001Z' }), stockFixture(3, { createdAt: '2026-01-01T00:00:00.123001Z' })];
  const { reader } = stockMock(rows);
  const first = await reader.stock({ limit: '1' }, actor);
  rows.push(stockFixture(4, { createdAt: '2026-05-01T12:30:45.654322Z' }));
  const next = await reader.stock({ limit: '1', cursor: first.nextCursor! }, actor);
  assert.equal(next.total, 3); assert.equal(next.items[0].id, id('7000000a', 3)); assert.equal(next.asOf, first.asOf);
  assert.equal((await reader.stock({ limit: '1', cursor: first.pageCursor }, actor)).items[0].id, id('7000000a', 1));
});

test('stock refuses missing/noninteger/null balance metadata and invalid full row metadata without fabricating zeroes', async () => {
  for (const invalid of [{ stockId: null }, { balance: null }, { reserved: -1 }, { safety: '2' }, { allocated: 1.5 }, { suspended: null }, { balance: 2147483648 }]) {
    const { reader } = stockMock([stockFixture(1, invalid)]);
    await assert.rejects(() => reader.stock({}, actor), ConflictException);
  }
  for (const invalid of [{ productId: null }, { options: ['not-a-record'] }, { options: { size: 3 } }, { productStatus: 'unknown' }, { createdAt: '2026-01-01T00:00:00.123Z' }]) {
    const { reader } = stockMock([stockFixture(1, invalid)]);
    await assert.rejects(() => reader.stock({}, actor), ConflictException);
  }
});

test('stock avoids int32 arithmetic overflow and keeps summary/items in one read-only client snapshot', async () => {
  const rows = [stockFixture(1, { balance: -2147483648, reserved: 2147483647, safety: 2147483647, allocated: 2147483647 })];
  const { reader } = stockMock(rows, () => { rows[0].balance = 2147483647; rows[0].reserved = 0; rows[0].safety = 0; rows[0].allocated = 0; });
  const page = await reader.stock({}, actor);
  assert.equal(page.items[0].capacityGap, 8589934589); assert.equal(page.items[0].available, 0); assert.deepEqual(page.summary, { variants: 1, unavailable: 1, suspended: 0, deficit: 1 });
  const refreshed = await reader.stock({}, actor); assert.equal(refreshed.items[0].available, 2147483647); assert.equal(refreshed.items[0].capacityGap, 0);
});

test('adding stock preserves exact scope JSON and response keys of all five legacy cursor resources', async () => {
  const db = { tx: async (read: (client: Tx) => Promise<unknown>) => read({ query: async (sql: string) => ({ rows: sql.includes('clock_timestamp()') ? [{ value: stockNow }] : [] }) } as unknown as Tx) } as unknown as Db;
  const reader = new StaffListsService(db);
  for (const resource of ['products', 'orders', 'movements', 'audit', 'issues'] as const) {
    const raw = ['products', 'orders'].includes(resource) ? { limit: '1', search: 'Opaque %_' } : { limit: '1' };
    const page = await reader[resource](raw, actor), payload = JSON.parse(Buffer.from(page.pageCursor, 'base64url').toString('utf8'));
    assert.deepEqual(Object.keys(page).sort(), ['items', 'total', 'pageCursor', 'nextCursor', 'asOf'].sort());
    assert.deepEqual(Object.keys(payload), ['v', 'resource', 'scope', 'asOf', 'revision', 'after']);
    assert.equal(payload.scope, hash(JSON.stringify({ resource, actorId: actor.id.toLowerCase(), role: actor.role, limit: 1, search: ['products', 'orders'].includes(resource) ? 'Opaque %_' : null, variantId: null, asOf: stockNow })));
    await assert.rejects(() => reader.stock({ limit: '1', cursor: page.pageCursor }, actor), BadRequestException);
    await assert.rejects(() => reader[resource]({ ...raw, state: 'all' }, actor), ZodError);
  }
});

test('stock integration reaches every variant beyond the current product page with exact tied/microsecond cursor positions', { skip: !enabled }, async () => isolated(async (db, reader) => {
  await products(db, 505, true);
  await db.query("UPDATE variants SET created_at='2026-01-01T00:00:00.123000Z'");
  const result = await all(reader.stock.bind(reader), { limit: '100' }, operator);
  assert.equal(result.total, 505); assert.equal(result.pages, 6); assert.deepEqual(result.items.map(row => row.id), expected('1000000a', 505));
  assert.deepEqual((await reader.stock({}, operator)).summary, { variants: 505, unavailable: 0, suspended: 0, deficit: 0 });
  const productPage = await reader.products({}, operator); assert.equal(productPage.items.some(row => row.id === id('00000000', 1)), false);
  assert.deepEqual((await all(reader.stock.bind(reader), { search: 'SKU-1' }, operator)).items.map(row => row.id), expected('1000000a', 505).filter(value => /^1/.test(String(Number(value.slice(-12))))));
  await db.query("UPDATE variants SET created_at='2026-01-01T00:00:00.123999Z' WHERE id=$1", [id('1000000a', 1)]);
  const first = await reader.stock({ limit: '1' }, actor); assert.equal(first.items[0].id, id('1000000a', 1));
  assert.equal(JSON.parse(Buffer.from(first.nextCursor!, 'base64url').toString('utf8')).after.createdAt, '2026-01-01T00:00:00.123999Z');
}));

test('stock integration derives overlap, capacity gap and suspended positive availability across product statuses', { skip: !enabled }, async () => isolated(async (db, reader) => {
  await products(db, 5);
  await db.query("UPDATE products SET status=CASE WHEN id=$1 THEN 'archived' WHEN id=$2 THEN 'active' ELSE 'draft' END", [id('00000000', 4), id('00000000', 2)]);
  const balances = [[10, 1, 2, 3, false], [6, 1, 2, 3, false], [1, 2, 3, 4, false], [100, 0, 0, 0, true], [0, 2, 1, 1, true]]; // INV-002: balance is never negative
  for (const [index, values] of balances.entries()) await db.query('UPDATE inventory_balances SET balance=$2,reserved=$3,safety=$4,allocated=$5,suspended=$6 WHERE variant_id=$1', [id('1000000a', index + 1), ...values]);
  const summary = { variants: 5, unavailable: 4, suspended: 2, deficit: 2 };
  for (const [state, count] of [['all', 5], ['unavailable', 4], ['suspended', 2], ['deficit', 2]] as const) {
    const page = await reader.stock({ state, limit: '1' }, operator); assert.equal(page.total, count); assert.deepEqual(page.summary, summary);
  }
  const rows = (await reader.stock({}, actor)).items;
  assert.equal(rows.find(row => row.id === id('1000000a', 4))!.productStatus, 'archived');
  assert.equal(rows.find(row => row.id === id('1000000a', 4))!.available, 0); assert.equal(rows.find(row => row.id === id('1000000a', 4))!.capacityGap, 0);
  assert.equal(rows.find(row => row.id === id('1000000a', 5))!.capacityGap, 4);
  await db.query('UPDATE inventory_balances SET balance=0,reserved=2147483647,safety=2147483647,allocated=2147483647 WHERE variant_id=$1', [id('1000000a', 1)]);
  assert.equal((await reader.stock({ search: 'SKU-1' }, actor)).items[0].capacityGap, 6442450941);
}));

test('stock integration searches literal Turkish product and current variant fields without sibling/options/model/description leakage', { skip: !enabled }, async () => isolated(async (db, reader) => {
  await products(db, 3);
  await db.query('UPDATE products SET name=$2,brand=$3,category=$4,description=$5,model_code=$6 WHERE id=$1', [id('00000000', 1), 'İPEK', 'ÖZELMARKA', 'ÇOCUK', 'OnlyDescriptionStock', 'OnlyModelStock']);
  await db.query('UPDATE variants SET sku=$2,barcode=$3,options=$4 WHERE id=$1', [id('1000000a', 1), " MiXeD%_'SKU ", '000AbC_İĞNE', JSON.stringify({ Note: 'OnlyOptionStock' })]);
  await db.query("INSERT INTO variants(id,product_id,sku,barcode,options,price_cents,list_price_cents,vat_rate,origin) VALUES($1,$2,'SIBLING-STOCK','000SiblingStock','{\"size\":\"L\"}',1000,1000,20,'TR')", [id('1100000a', 1), id('00000000', 1)]);
  await db.query('INSERT INTO inventory_balances(variant_id,balance) VALUES($1,8)', [id('1100000a', 1)]);
  for (const search of ["mixed%_'sku", " MiXeD%_'SKU ", '000abc_iğne', "%_'", '%']) assert.deepEqual((await reader.stock({ search }, operator)).items.map(row => row.id), [id('1000000a', 1)]);
  for (const search of ['ipek', 'özelmarka', 'çocuk']) assert.equal((await reader.stock({ search }, actor)).total, 2);
  for (const search of [' ipek ', 'OnlyDescriptionStock', 'OnlyModelStock', 'OnlyOptionStock']) assert.equal((await reader.stock({ search }, actor)).total, 0);
}));

test('stock integration binds state/actor and invalidates selected membership while refreshing outside-state summary', { skip: !enabled }, async () => isolated(async (db, reader) => {
  await products(db, 3);
  await db.query('UPDATE inventory_balances SET suspended=true WHERE variant_id=ANY($1::uuid[])', [[id('1000000a', 2), id('1000000a', 3)]]);
  const first = await reader.stock({ limit: '1', state: 'suspended' }, actor);
  await db.query('UPDATE inventory_balances SET balance=99 WHERE variant_id=$1', [id('1000000a', 2)]);
  await db.query('UPDATE inventory_balances SET balance=0,reserved=100 WHERE variant_id=$1', [id('1000000a', 1)]);
  const next = await reader.stock({ limit: '1', state: 'suspended', cursor: first.nextCursor! }, actor);
  assert.equal(next.items[0].balance, 99); assert.deepEqual(next.summary, { variants: 3, unavailable: 3, suspended: 2, deficit: 1 });
  await assert.rejects(() => reader.stock({ limit: '1', state: 'all', cursor: first.nextCursor! }, actor), BadRequestException);
  await assert.rejects(() => reader.stock({ limit: '1', state: 'suspended', cursor: first.nextCursor! }, operator), BadRequestException);
  await db.query('UPDATE inventory_balances SET suspended=false WHERE variant_id=$1', [id('1000000a', 2)]);
  await assert.rejects(() => reader.stock({ limit: '1', state: 'suspended', cursor: first.nextCursor! }, actor), changed);
  assert.equal((await reader.stock({ state: 'suspended' }, actor)).total, 1);
}));

test('stock integration observes summary/page in one RR snapshot and changes no stock/ledger/audit records itself', { skip: !enabled }, async () => isolated(async (db, reader) => {
  await products(db, 1);
  const before = (await db.query('SELECT (SELECT count(*) FROM inventory_movements) AS movements,(SELECT count(*) FROM audit_logs) AS audits')).rows;
  const observingDb = Object.create(db) as Db; let changedAfterFacts = false;
  observingDb.tx = async read => db.tx(async client => read({ query: async (sql: string, values?: unknown[]) => {
    const result = await client.query(sql, values);
    if (!changedAfterFacts && sql.includes('WHERE v.created_at<=$1::timestamptz')) {
      changedAfterFacts = true;
      await db.query('UPDATE inventory_balances SET balance=0,reserved=100 WHERE variant_id=$1', [id('1000000a', 1)]);
    }
    return result;
  } } as unknown as Tx));
  const page = await new StaffListsService(observingDb).stock({}, actor);
  assert.equal(changedAfterFacts, true); assert.equal(page.items[0].balance, 5); assert.equal(page.items[0].available, 5);
  assert.deepEqual(page.summary, { variants: 1, unavailable: 0, suspended: 0, deficit: 0 });
  const after = await reader.stock({}, operator); assert.equal(after.items[0].balance, 0); assert.equal(after.items[0].capacityGap, 100);
  assert.deepEqual(after.summary, { variants: 1, unavailable: 1, suspended: 0, deficit: 1 });
  assert.deepEqual((await db.query('SELECT (SELECT count(*) FROM inventory_movements) AS movements,(SELECT count(*) FROM audit_logs) AS audits')).rows, before);
  assert.deepEqual((await db.query('SELECT balance,reserved,safety,allocated,suspended FROM inventory_balances WHERE variant_id=$1', [id('1000000a', 1)])).rows[0], { balance: 0, reserved: 100, safety: 0, allocated: 0, suspended: false });
}));

test('stock integration refuses a variant whose required stock row is absent rather than reporting zero or dropping membership', { skip: !enabled }, async () => isolated(async (db, reader) => {
  await products(db, 1);
  await db.query("INSERT INTO variants(id,product_id,sku,barcode,options,price_cents,list_price_cents,vat_rate,origin) VALUES($1,$2,'MISSING-STOCK','000MissingStock','{\"size\":\"XL\"}',1000,1000,20,'TR')", [id('1100000a', 1), id('00000000', 1)]);
  await assert.rejects(() => reader.stock({}, actor), ConflictException);
  await assert.rejects(() => reader.stock({ search: 'MISSING-STOCK', state: 'unavailable' }, operator), ConflictException);
}));

test('HTTP stock is read-only for current admin/operator sessions with strict bounded metadata and safe state/cursor errors', { skip: !enabled }, async () => {
  await http();
  const suffix = randomUUID(), productId = randomUUID(), variantId = randomUUID();
  await httpDb!.query('INSERT INTO products(id,name,brand,category,model_code) VALUES($1,$2,$3,$4,$5)', [productId, `Stock HTTP ${suffix}`, 'ZN', 'Test', suffix]);
  await httpDb!.query('INSERT INTO variants(id,product_id,sku,barcode,options,price_cents,list_price_cents,vat_rate,origin) VALUES($1,$2,$3,$4,$5,1000,1000,20,$6)', [variantId, productId, `SKU-${suffix}`, `BAR-${suffix}`, '{}', 'TR']);
  await httpDb!.query('INSERT INTO inventory_balances(variant_id,balance,suspended) VALUES($1,50,true)', [variantId]);
  const query = new URLSearchParams({ search: suffix, state: 'suspended', limit: '1' }), route = base + '/inventory/stock?';
  assert.equal((await fetch(route + query)).status, 401);
  for (const token of [adminToken, operatorToken]) {
    const response = await fetch(route + query, { headers: { Cookie: `zn_session=${token}` } }); assert.equal(response.status, 200);
    const page = await response.json(); assert.equal(page.total, 1); assert.equal(page.items[0].id, variantId); assert.equal(page.items[0].available, 0);
    assert.match(page.items[0].createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    assert.deepEqual(page.summary, { variants: 1, unavailable: 1, suspended: 1, deficit: 0 });
    assert.deepEqual(Object.keys(page).sort(), ['items', 'total', 'pageCursor', 'nextCursor', 'asOf', 'summary'].sort());
  }
  const headers = { Cookie: `zn_session=${adminToken}` };
  for (const bad of ['state=low', 'state=all&state=deficit', 'limit=101', 'search=x&search=y', 'variantId=' + variantId, 'cursor=invalid']) {
    const response = await fetch(route + bad, { headers }); assert.equal(response.status, 400); assert.deepEqual(Object.keys(await response.json()), ['message']);
  }
  const first = await (await fetch(route + query, { headers })).json();
  query.set('cursor', first.pageCursor); query.set('state', 'all'); assert.equal((await fetch(route + query, { headers })).status, 400);
  await httpDb!.query('UPDATE users SET active=false WHERE id=$1', [operator.id]);
  try { assert.equal((await fetch(route + new URLSearchParams({ search: suffix }), { headers: { Cookie: `zn_session=${operatorToken}` } })).status, 401); }
  finally { await httpDb!.query('UPDATE users SET active=true WHERE id=$1', [operator.id]); }
});

// Movement date/type filters extend this existing reader suite; all real fixtures
// continue to use its isolated acceptance schema and integration opt-in.
test('movement filters reject noncanonical dates, repeated fields and unknown writer kinds before any DB access', async () => {
  let transactions = 0;
  const reader = new StaffListsService({ tx: () => { transactions++; throw Error('Unexpected movement DB access'); } } as unknown as Db);
  const malformed = ['', '2026-01-01', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00.00Z',
    '2026-01-01T00:00:00.000000Z', '2026-01-01T00:00:00.000+00:00', '2026-01-01t00:00:00.000z',
    '2026-01-01T24:00:00.000Z', '2026-01-01T00:00:60.000Z', '2026-02-29T00:00:00.000Z',
    '1900-02-29T00:00:00.000Z', '2026-04-31T00:00:00.000Z', '0000-01-01T00:00:00.000Z',
    '+010000-01-01T00:00:00.000Z', ' 2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z '];
  for (const field of ['from', 'until'] as const) {
    for (const value of [...malformed, null, 0, ['2026-01-01T00:00:00.000Z'], ['2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z']]) {
      await assert.rejects(() => reader.movements({ [field]: value }, actor), ZodError);
    }
  }
  for (const kind of ['', 'ADJUSTMENT', ' adjustment', 'adjustment ', 'paging-fixture', 'legacy %_İ', '__proto__', null, 1, ['receipt_in'], ['receipt_in', 'website_sale']]) {
    await assert.rejects(() => reader.movements({ kind }, actor), ZodError);
  }
  await assert.rejects(() => reader.movements({ from: '2026-01-02T00:00:00.000Z', until: '2026-01-01T00:00:00.000Z' }, actor), ZodError);
  for (const resource of ['products', 'orders', 'audit', 'issues', 'stock'] as const) {
    for (const filter of [{ from: '2026-01-01T00:00:00.000Z' }, { until: '2026-01-02T00:00:00.000Z' }, { kind: 'adjustment' }]) {
      await assert.rejects(() => reader[resource](filter, actor), ZodError);
    }
  }
  assert.equal(transactions, 0);
});

test('movement scope preserves legacy bytes without filters and appends all three nullable filter fields only when selected', async () => {
  const queries: string[] = [];
  const db = { tx: async (read: (client: Tx) => Promise<unknown>) => {
    let readonly = false;
    return read({ query: async (sql: string) => {
      queries.push(sql);
      if (sql === 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY') { readonly = true; return { rows: [] }; }
      assert.equal(readonly, true); assert.match(sql, /^SELECT /);
      return { rows: sql.includes('clock_timestamp()') ? [{ value: stockNow }] : [] };
    } } as unknown as Tx);
  } } as unknown as Db;
  const reader = new StaffListsService(db), variantId = id('1000000a', 1);
  const kinds = ['opening', 'adjustment', 'allocation_hold', 'receipt_in', 'web_reserve', 'web_release', 'web_expire', 'website_sale', 'trendyol_sale'];
  const filters: Array<Record<string, string>> = [{}, { from: '0001-01-01T00:00:00.000Z' }, { until: '9999-12-31T23:59:59.999Z' },
    { from: '0099-02-28T00:00:00.000Z', until: '0100-03-01T00:00:00.000Z' },
    { from: '2000-02-29T00:00:00.000Z' }, { from: '2026-01-01T00:00:00.123Z', until: '2026-01-01T00:00:00.123Z' },
    ...kinds.map(kind => ({ kind })), { from: '2026-01-01T00:00:00.123Z', until: '2026-01-01T00:00:00.125Z', kind: 'adjustment' }];
  for (const selected of filters) {
    const query = { limit: '1', variantId: variantId.toUpperCase(), ...selected };
    const page = await reader.movements(query, { ...actor, id: actor.id.toUpperCase() });
    const payload = JSON.parse(Buffer.from(page.pageCursor, 'base64url').toString('utf8'));
    const legacy = { resource: 'movements', actorId: actor.id.toLowerCase(), role: actor.role, limit: 1, search: null, variantId, asOf: stockNow };
    assert.equal(payload.scope, hash(JSON.stringify({ ...legacy, ...(Object.keys(selected).length ? {
      movementFilters: { from: selected.from ?? null, until: selected.until ?? null, kind: selected.kind ?? null },
    } : {}) })));
    assert.deepEqual(Object.keys(payload), ['v', 'resource', 'scope', 'asOf', 'revision', 'after']);
    assert.deepEqual(Object.keys(page).sort(), ['items', 'total', 'pageCursor', 'nextCursor', 'asOf'].sort());
    assert.equal(page.total, 0); assert.equal(page.nextCursor, null);
  }
  assert.ok(queries.length > 0); assert.ok(queries.every(sql => sql.startsWith('SELECT ') || sql === 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'));
});

test('movement UTC filters include the exact start, exclude the exact end and preserve PG microseconds, SKU isolation and read-only state', { skip: !enabled }, async () => isolated(async (db, reader) => {
  await products(db, 2);
  const variantId = id('1000000a', 1), from = '2026-01-01T00:00:00.123Z', until = '2026-01-01T00:00:00.125Z';
  const fixtures = [
    ['2026-01-01T00:00:00.122999Z', 'adjustment', variantId],
    ['2026-01-01T00:00:00.123000Z', 'adjustment', variantId],
    ['2026-01-01T00:00:00.123001Z', 'adjustment', variantId],
    ['2026-01-01T00:00:00.124999Z', 'adjustment', variantId],
    ['2026-01-01T00:00:00.125000Z', 'adjustment', variantId],
    ['2026-01-01T00:00:00.125001Z', 'adjustment', variantId],
    ['2026-01-01T00:00:00.124000Z', 'receipt_in', variantId],
    ['2026-01-01T00:00:00.124000Z', 'adjustment', id('1000000a', 2)],
    ['2026-01-01T00:00:00.124500Z', 'legacy %_İ unknown', variantId],
  ];
  for (const [index, [createdAt, kind, skuVariant]] of fixtures.entries()) {
    await db.query('INSERT INTO inventory_movements(id,variant_id,kind,delta,balance_after,reference,reason,actor_id,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [id('30000000', index + 1), skuVariant, kind, -1, 5, `BOUNDARY-${index + 1}`, 'Filter fixture only', actor.id, createdAt]);
  }
  const snapshotSql = 'SELECT (SELECT jsonb_agg(to_jsonb(m) ORDER BY id) FROM inventory_movements m) AS movements,(SELECT jsonb_agg(to_jsonb(b) ORDER BY variant_id) FROM inventory_balances b) AS balances,(SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM audit_logs a) AS audits';
  const before = (await db.query(snapshotSql)).rows;
  const queries: string[] = [], observingDb = Object.create(db) as Db;
  observingDb.tx = async read => db.tx(async client => {
    let readonly = false;
    return read({ query: async (sql: string, values?: unknown[]) => {
      queries.push(sql);
      if (sql === 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY') readonly = true;
      else { assert.equal(readonly, true); assert.match(sql, /^SELECT /); }
      return client.query(sql, values);
    } } as unknown as Tx);
  });
  const observed = new StaffListsService(observingDb);
  const filtered = await all(observed.movements.bind(observed), { variantId, from, until, kind: 'adjustment', limit: '1' }, operator);
  assert.deepEqual(filtered.items.map(row => row.id), [4, 3, 2].map(index => id('30000000', index)));
  assert.equal(filtered.total, 3); assert.equal(filtered.pages, 3);
  assert.ok(filtered.items.every(row => row.variantId === variantId && row.sku === 'SKU-1' && row.kind === 'adjustment'));
  const boundaryPage = await observed.movements({ variantId, from, until, kind: 'adjustment', limit: '1' }, actor);
  assert.equal(JSON.parse(Buffer.from(boundaryPage.nextCursor!, 'base64url').toString('utf8')).after.createdAt, '2026-01-01T00:00:00.124999Z');
  assert.deepEqual((await observed.movements({ variantId, from, kind: 'adjustment' }, actor)).items.map(row => row.id), [6, 5, 4, 3, 2].map(index => id('30000000', index)));
  assert.deepEqual((await observed.movements({ variantId, until, kind: 'adjustment' }, actor)).items.map(row => row.id), [4, 3, 2, 1].map(index => id('30000000', index)));
  assert.deepEqual((await observed.movements({ variantId, from, until, kind: 'receipt_in' }, actor)).items.map(row => row.id), [id('30000000', 7)]);
  assert.deepEqual((await observed.movements({ from, until, kind: 'adjustment' }, actor)).items.map(row => row.id), [id('30000000', 4), id('30000000', 8), id('30000000', 3), id('30000000', 2)]);
  const empty = await observed.movements({ variantId, from, until: from }, actor);
  assert.deepEqual(empty.items, []); assert.equal(empty.total, 0); assert.equal(empty.nextCursor, null);
  const dateOnly = await observed.movements({ variantId, from, until }, actor);
  assert.equal(dateOnly.total, 5); assert.ok(dateOnly.items.some(row => row.id === id('30000000', 9) && row.kind === 'legacy %_İ unknown'));
  const unfiltered = await reader.movements({ variantId }, actor);
  assert.equal(unfiltered.total, 8); assert.ok(unfiltered.items.some(row => row.kind === 'legacy %_İ unknown'));
  assert.deepEqual((await db.query(snapshotSql)).rows, before);
  assert.ok(queries.every(sql => sql.startsWith('SELECT ') || sql === 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'));
}));

test('movement paging retains filters and cohort for Next/Previous and rejects each filter change, removal or addition', { skip: !enabled }, async () => isolated(async (db, reader) => {
  await products(db, 2);
  await db.query(`INSERT INTO inventory_movements(id,variant_id,kind,delta,balance_after,reference,reason,actor_id,created_at)
    SELECT ('30000000-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid,$1,'adjustment',0,5,'FILTER-'||i,'Filter paging fixture',$2,
      '2026-01-01T00:00:00.123000Z'::timestamptz + i * interval '1 microsecond' FROM generate_series(1,5) i`, [id('1000000a', 1), actor.id]);
  const query = { limit: '2', variantId: id('1000000a', 1), from: '2026-01-01T00:00:00.123Z', until: '2026-01-01T00:00:00.124Z', kind: 'adjustment' };
  const first = await reader.movements(query, actor);
  assert.equal(first.total, 5); assert.deepEqual(first.items.map(row => row.id), [5, 4].map(index => id('30000000', index)));
  assert.equal(JSON.parse(Buffer.from(first.nextCursor!, 'base64url').toString('utf8')).after.createdAt, '2026-01-01T00:00:00.123004Z');
  const next = await reader.movements({ ...query, cursor: first.nextCursor! }, actor);
  assert.deepEqual(next.items.map(row => row.id), [3, 2].map(index => id('30000000', index))); assert.equal(next.asOf, first.asOf); assert.equal(next.total, first.total);
  const previous = await reader.movements({ ...query, cursor: first.pageCursor }, actor);
  assert.deepEqual(previous.items, first.items); assert.equal(previous.pageCursor, first.pageCursor); assert.equal(previous.asOf, first.asOf);
  assert.deepEqual((await all(reader.movements.bind(reader), query, actor)).items.map(row => row.id), expected('30000000', 5));
  const { from: omittedFrom, ...withoutFrom } = query, { until: omittedUntil, ...withoutUntil } = query, { kind: omittedKind, ...withoutKind } = query;
  assert.ok(omittedFrom && omittedUntil && omittedKind);
  for (const changedQuery of [{ ...query, from: '2026-01-01T00:00:00.122Z' }, { ...query, until: '2026-01-01T00:00:00.125Z' },
    { ...query, kind: 'receipt_in' }, withoutFrom, withoutUntil, withoutKind, { ...query, variantId: id('1000000a', 2) }, { ...query, limit: '1' }]) {
    await assert.rejects(() => reader.movements({ ...changedQuery, cursor: first.nextCursor! }, actor), BadRequestException);
  }
  await assert.rejects(() => reader.movements({ ...query, cursor: first.nextCursor! }, operator), BadRequestException);
  const legacyQuery = { limit: '2', variantId: query.variantId }, legacy = await reader.movements(legacyQuery, actor);
  for (const addition of [{ from: query.from }, { until: query.until }, { kind: query.kind }]) {
    await assert.rejects(() => reader.movements({ ...legacyQuery, ...addition, cursor: legacy.nextCursor! }, actor), BadRequestException);
  }
  const kindOnly = await reader.movements({ ...legacyQuery, kind: query.kind }, actor);
  await assert.rejects(() => reader.movements({ ...legacyQuery, cursor: kindOnly.nextCursor! }, actor), BadRequestException);
  const openQuery = { ...legacyQuery, from: query.from, kind: query.kind }, openPage = await reader.movements(openQuery, actor);
  await db.query("INSERT INTO inventory_movements(id,variant_id,kind,delta,balance_after,reference,reason,actor_id,created_at) VALUES($1,$2,'adjustment',0,5,$5,'New cohort fixture',$3,$4::timestamptz + interval '1 microsecond')", [id('30000000', 6), query.variantId, actor.id, openPage.asOf, 'FILTER-NEW-COHORT']);
  const cohort = await reader.movements(openQuery, actor);
  assert.equal(cohort.total, 6);
  const retained = await reader.movements({ ...openQuery, cursor: openPage.nextCursor! }, actor);
  assert.equal(retained.total, 5); assert.equal(retained.asOf, openPage.asOf);
  assert.equal((await reader.movements({ ...query, cursor: first.nextCursor! }, actor)).total, 5);
  assert.equal((await reader.movements({ ...legacyQuery, cursor: legacy.nextCursor! }, actor)).total, 5);
}));

test('all nine movement writer kinds filter exactly while unknown legacy text remains visible without a kind filter', { skip: !enabled }, async () => isolated(async (db, reader) => {
  await products(db, 1);
  const kinds = ['opening', 'adjustment', 'allocation_hold', 'receipt_in', 'web_reserve', 'web_release', 'web_expire', 'website_sale', 'trendyol_sale'];
  for (const [index, kind] of [...kinds, 'legacy %_İ unknown'].entries()) {
    await db.query('INSERT INTO inventory_movements(id,variant_id,kind,delta,balance_after,reference,reason,actor_id,created_at) VALUES($1,$2,$3,0,5,$7,$4,$5,$6)',
      [id('30000000', index + 1), id('1000000a', 1), kind, 'Kind fixture only', actor.id, '2026-01-01T00:00:00.123000Z', 'KIND-FIXTURE']);
  }
  for (const [index, kind] of kinds.entries()) {
    const page = await reader.movements({ variantId: id('1000000a', 1), kind }, operator);
    assert.equal(page.total, 1); assert.equal(page.items[0].id, id('30000000', index + 1)); assert.equal(page.items[0].kind, kind);
  }
  const legacy = await all(reader.movements.bind(reader), { limit: '1', variantId: id('1000000a', 1) });
  assert.equal(legacy.total, 10); assert.equal(legacy.items[0].kind, 'legacy %_İ unknown');
}));

test('HTTP movement filters reject repeated, malformed and unknown values with safe errors', { skip: !enabled }, async () => {
  await http();
  const headers = { Cookie: `zn_session=${adminToken}` }, route = base + '/inventory/movements?';
  for (const query of ['from=2026-01-01T00%3A00%3A00.000Z&from=2026-01-01T00%3A00%3A00.000Z',
    'until=2026-01-02T00%3A00%3A00.000Z&until=2026-01-02T00%3A00%3A00.000Z', 'kind=adjustment&kind=adjustment',
    'from=2026-02-29T00%3A00%3A00.000Z', 'until=2026-01-01T00%3A00%3A00.000000Z', 'kind=legacy-kind',
    'from=2026-01-02T00%3A00%3A00.000Z&until=2026-01-01T00%3A00%3A00.000Z']) {
    const response = await fetch(route + query, { headers });
    assert.equal(response.status, 400); assert.deepEqual(Object.keys(await response.json()), ['message']);
  }
});
