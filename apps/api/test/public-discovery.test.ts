import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile,readdir } from 'node:fs/promises';
import pg from 'pg';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Db, type Tx } from '../src/db.js';
import { settings } from '../src/config.js';
import { PublicDiscoveryService, type DiscoveryPage } from '../src/public-discovery.js';

const enabled = process.env.ZENTRA_INTEGRATION_TEST === 'true';
async function isolated(run: (db: Db, store: PublicDiscoveryService) => Promise<void>) {
  assert.match(new URL(settings.databaseUrl).pathname, /^\/zentra_test_[0-9]+$/);
  const schema = `zn_discovery_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: settings.databaseUrl });
  let db: Db | undefined;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    db = Object.create(Db.prototype) as Db;
    Object.defineProperty(db, 'pool', { value: new pg.Pool({ connectionString: settings.databaseUrl, options: `-c search_path=${schema}` }) });
    const migrations=new URL('../migrations/',import.meta.url);
    for(const name of(await readdir(migrations)).filter(name=>name.endsWith('.sql')).sort())await db.query(await readFile(new URL(name,migrations),'utf8'));
    await run(db, new PublicDiscoveryService(db));
  } finally {
    await db?.onModuleDestroy();
    assert.match(schema, /^zn_discovery_test_[0-9a-f]{32}$/);
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
}
type ProductInput = { id?: string; name?: string; description?: string; brand?: string; category?: string; modelCode?: string; status?: string; published?: boolean; createdAt?: string };
async function product(db: Db, input: ProductInput = {}) {
  const id = input.id ?? randomUUID();
  await db.query(`INSERT INTO products(id,name,description,brand,category,model_code,status,website_published,created_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [id, input.name ?? 'Ürün', input.description ?? '', input.brand ?? 'ZN', input.category ?? 'Giyim', input.modelCode ?? randomUUID(), input.status ?? 'active', input.published ?? true, input.createdAt ?? '2026-01-01T00:00:00.000000Z']);
  return id;
}
type VariantInput = { options?: Record<string, string>; price?: number; balance?: number; reserved?: number; safety?: number; allocated?: number; suspended?: boolean };
async function variant(db: Db, productId: string, input: VariantInput = {}) {
  const id = randomUUID();
  await db.query('INSERT INTO variants(id,product_id,sku,barcode,options,price_cents,list_price_cents,vat_rate,origin) VALUES($1,$2,$3,$4,$5,$6,$6,20,\'TR\')', [id, productId, randomUUID(), randomUUID(), JSON.stringify(input.options ?? {}), input.price ?? 1000]);
  await db.query('INSERT INTO inventory_balances(variant_id,balance,reserved,safety,allocated,suspended) VALUES($1,$2,$3,$4,$5,$6)', [id, input.balance ?? 5, input.reserved ?? 0, input.safety ?? 0, input.allocated ?? 0, input.suspended ?? false]);
  return id;
}
async function all(store: PublicDiscoveryService, query: Record<string, string> = {}) {
  const items: DiscoveryPage['items'] = [];
  let cursor: string | null = null;
  do {
    const page = await store.discover({ ...query, limit: '2', ...(cursor ? { cursor } : {}) });
    items.push(...page.items); cursor = page.nextCursor;
  } while (cursor);
  return items;
}
const catalogChanged = (failure: unknown) => failure instanceof ConflictException && (failure.getResponse() as { code?: string }).code === 'CATALOG_CHANGED';

test('discovery reaches every published product beyond 500 without gaps and searches older records', { skip: !enabled }, async () => isolated(async (db, store) => {
  await db.query(`INSERT INTO products(id,name,brand,category,model_code,status,website_published,created_at)
    SELECT ('00000000-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid,'Ürün '||i,'ZN','Giyim','MODEL-'||i,'active',true,
    '2026-01-01T00:00:00Z'::timestamptz + i * interval '1 microsecond' FROM generate_series(1,505) i`);
  await db.query(`INSERT INTO variants(id,product_id,sku,barcode,price_cents,list_price_cents,vat_rate,origin)
    SELECT ('10000000-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid,('00000000-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid,
    'SKU-'||i,'BAR-'||i,1000,1000,20,'TR' FROM generate_series(1,505) i`);
  await db.query('INSERT INTO inventory_balances(variant_id,balance) SELECT id,5 FROM variants');
  const ids: string[] = [];
  let cursor: string | null = null, pages = 0;
  do {
    const page = await store.discover({ limit: '100', ...(cursor ? { cursor } : {}) });
    assert.equal(page.total, 505); assert.ok(page.items.length <= 100); assert.match(page.revision, /^[a-f0-9]{64}$/);
    ids.push(...page.items.map(item => item.id)); cursor = page.nextCursor; pages++;
  } while (cursor);
  assert.equal(pages, 6); assert.equal(ids.length, 505); assert.equal(new Set(ids).size, 505);
  assert.equal(ids.at(-1), '00000000-0000-4000-8000-000000000001');
  await db.query("UPDATE products SET name='Eski İpek 2',version=version+1 WHERE id=$1", [ids.at(-1)]);
  const old = await store.discover({ q: 'ipek' });
  assert.equal(old.total, 1); assert.equal(old.items[0].id, ids.at(-1));
}));

test('literal NFC Turkish search covers name brand category and model, excluding description', { skip: !enabled }, async () => isolated(async (db, store) => {
  const dotted = await product(db, { name: 'İPEK 2', category: 'Elbise' }), dotless = await product(db, { name: 'IPLIK', category: 'Gömlek' });
  const mixedI = await product(db, { name: 'İPLIK', category: 'Kumaş' });
  const literal = await product(db, { name: 'Etiket %_\' özel' }), described = await product(db, { name: 'Diğer', description: 'İPEK yalnız açıklama' });
  const brand = await product(db, { brand: 'ÖZELMARKA' }), category = await product(db, { category: 'ÇOCUK' }), model = await product(db, { modelCode: 'KODİĞNE' });
  for (const id of [dotted, dotless, mixedI, literal, described, brand, category, model]) await variant(db, id);
  assert.deepEqual((await store.discover({ q: '  ipek  ' })).items.map(item => item.id), [dotted]);
  assert.deepEqual((await store.discover({ q: 'ıplık' })).items.map(item => item.id), [dotless]);
  assert.deepEqual((await store.discover({ q: 'iplık' })).items.map(item => item.id), [mixedI]);
  assert.equal((await store.discover({ q: 'ıplik' })).total, 0);
  assert.equal((await store.discover({ q: 'iplik' })).total, 0);
  assert.deepEqual((await store.discover({ q: "%_'" })).items.map(item => item.id), [literal]);
  for (const [q, id] of [['özelmarka', brand], ['çocuk', category], ['kodiğne', model]]) assert.deepEqual((await store.discover({ q })).items.map(item => item.id), [id]);
  assert.deepEqual((await store.discover({ category: 'Go\u0308mlek' })).items.map(item => item.id), [dotless]);
  assert.equal((await store.discover({ category: 'gömlek' })).total, 0);
}));

test('size color availability and price refer to one matching variant; facets remain global', { skip: !enabled }, async () => isolated(async (db, store) => {
  const mixed = await product(db, { name: 'Karışık' });
  await variant(db, mixed, { options: { size: 'M', color: 'Kırmızı' }, price: 700, balance: 0 });
  await variant(db, mixed, { options: { size: 'L', color: 'Mavi' }, price: 100, balance: 50 });
  await variant(db, mixed, { options: { size: 'M', color: 'Mavi' }, price: 900, balance: 10, reserved: 2, allocated: 2, safety: 1 });
  const second = await product(db, { name: 'İkinci', category: 'Başka' });
  await variant(db, second, { options: { beden: 'M', renk: 'Mavi' }, price: 800 });
  const suspended = await product(db, { name: 'Duran' });
  await variant(db, suspended, { options: { size: 'M', color: 'Mavi' }, price: 1, balance: 100, suspended: true });
  const page = await store.discover({ size: 'M', color: 'Mavi', inStock: '1', sort: 'price-asc' });
  assert.deepEqual(page.items.map(item => item.id), [second, mixed]); assert.equal(page.total, 2);
  assert.equal(page.items[1].variants.find(item => item.priceCents === 900)?.available, 5);
  assert.deepEqual(page.facets.sizes, ['L', 'M']); assert.ok(page.facets.categories.includes('Başka')); assert.ok(page.facets.colors.includes('Kırmızı'));
  assert.equal((await store.discover({ size: 'L', color: 'Kırmızı' })).total, 0);
  const descending = await store.discover({ size: 'M', color: 'Mavi', inStock: '1', sort: 'price-desc' });
  assert.deepEqual(descending.items.map(item => item.id), [mixed, second]);
}));

test('JSONB alias precedence matches public Object.entries including empty and Turkish key aliases', { skip: !enabled }, async () => isolated(async (db, store) => {
  const both = await product(db), empty = await product(db), unknown = await product(db), turkish = await product(db);
  await variant(db, both, { options: { beden: 'L', size: 'M', renk: 'Mavi', color: 'Kırmızı' } });
  await variant(db, empty, { options: { size: '', beden: 'M' } });
  await variant(db, unknown, { options: { SIZE: 'M' } });
  await variant(db, turkish, { options: { 'SİZE': 'M' } });
  const publicBoth = (await store.detail(both)).item.variants[0];
  const alias = (keys: string[]) => Object.entries(publicBoth.options).find(([key]) => keys.includes(key.toLocaleLowerCase('tr-TR')))?.[1];
  assert.equal(alias(['size', 'beden']), 'M'); assert.equal(alias(['color', 'renk']), 'Mavi');
  assert.deepEqual((await store.discover({ size: 'M', color: 'Mavi' })).items.map(item => item.id), [both]);
  assert.deepEqual(new Set((await store.discover({ size: 'M' })).items.map(item => item.id)), new Set([both, turkish]));
  assert.equal((await store.detail(empty)).item.variants[0].options.size, '');
}));

test('featured microseconds and UUID ties also stabilize numeric Turkish name and price pagination', { skip: !enabled }, async () => isolated(async (db, store) => {
  const a = '20000000-0000-4000-8000-000000000001', b = '20000000-0000-4000-8000-000000000002', c = '20000000-0000-4000-8000-000000000003';
  await product(db, { id: a, name: 'Kazak 10', createdAt: '2026-01-01T00:00:00.000002Z' });
  await product(db, { id: b, name: 'Kazak 2', createdAt: '2026-01-01T00:00:00.000001Z' });
  await product(db, { id: c, name: 'KAZAK 2', createdAt: '2026-01-01T00:00:00.000001Z' });
  for (const id of [a, b, c]) await variant(db, id);
  assert.deepEqual((await all(store)).map(item => item.id), [a, c, b]);
  assert.deepEqual((await all(store, { sort: 'name-asc' })).map(item => item.id), [c, b, a]);
  assert.deepEqual((await all(store, { sort: 'name-desc' })).map(item => item.id), [a, c, b]);
  for (const sort of ['price-asc', 'price-desc']) assert.deepEqual((await all(store, { sort })).map(item => item.id), [a, c, b]);
  const first = await store.discover({ limit: '1' });
  const rest = await store.discover({ limit: '100', cursor: first.nextCursor! });
  assert.deepEqual(rest.items.map(item => item.id), [c, b]);
}));

test('membership stock suspension and price version changes invalidate pages, while unpublished changes do not', { skip: !enabled }, async () => isolated(async (db, store) => {
  const first = await product(db), second = await product(db), hidden = await product(db, { published: false });
  const target = await variant(db, first); await variant(db, second); await variant(db, hidden);
  let page = await store.discover({ limit: '1' });
  await db.query('UPDATE products SET name=$2,version=version+1 WHERE id=$1', [hidden, 'Skryt']);
  assert.equal((await store.discover({ limit: '1', cursor: page.nextCursor! })).revision, page.revision);
  for (const change of [
    () => db.query('UPDATE inventory_balances SET balance=balance+1,version=version+1 WHERE variant_id=$1', [target]),
    () => db.query('UPDATE variants SET price_cents=1200,list_price_cents=1200,version=version+1 WHERE id=$1', [target]),
    () => db.query('UPDATE inventory_balances SET suspended=true WHERE variant_id=$1', [target]),
    async () => { const added = await product(db); await variant(db, added); },
    () => db.query('UPDATE products SET website_published=false,version=version+1 WHERE id=$1', [second]),
  ]) {
    page = await store.discover({ limit: '1' }); assert.ok(page.nextCursor);
    await change();
    await assert.rejects(() => store.discover({ limit: '1', cursor: page.nextCursor! }), catalogChanged);
    assert.notEqual((await store.discover({})).revision, page.revision);
  }
}));

test('malformed cross-scope wrong-resource and missing-anchor cursors fail as input errors', { skip: !enabled }, async () => isolated(async (db, store) => {
  for (let index = 0; index < 2; index++) await variant(db, await product(db));
  const first = await store.discover({ limit: '1' }), token = first.nextCursor!;
  await assert.rejects(() => store.discover({ cursor: token, sort: 'name-asc' }), BadRequestException);
  for (const cursor of ['%%%','a', token + '=', 'x'.repeat(1025)]) await assert.rejects(() => store.discover({ cursor }), BadRequestException);
  const decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  for (const modified of [{ ...decoded, resource: 'orders' }, { ...decoded, v: 2 }, { ...decoded, extra: true }, { ...decoded, lastId: randomUUID() }]) {
    const cursor = Buffer.from(JSON.stringify(modified)).toString('base64url');
    await assert.rejects(() => store.discover({ cursor }), BadRequestException);
  }
}));

test('strict bounded filters reject unknown duplicate structured control and invalid limit input', { skip: !enabled }, async () => isolated(async (db, store) => {
  const id = await product(db); await variant(db, id);
  const original = await store.discover({});
  for (const invalid of [{ q: 'x'.repeat(201) }, { category: 'x'.repeat(201) }, { size: 'x'.repeat(101) }, { color: 'x'.repeat(101) },
    { q: 'a\u0000b' }, { q: 'a\u202eb' }, { category: 42 }, { q: ['a', 'b'] }, { size: { x: 'M' } }, { unknown: '1' },
    { limit: '0' }, { limit: '101' }, { limit: '1.5' }, { limit: '-1' }, { limit: '01' }, { limit: 24 }, { inStock: 'true' }, { sort: 'random' }]) {
    await assert.rejects(() => store.discover(invalid), BadRequestException);
  }
  assert.equal((await store.discover({})).revision, original.revision);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM audit_logs')).rows[0].count, 0);
}));

test('page detail and bounded cart lookups uniformly hide draft archived and unpublished products and private fields', { skip: !enabled }, async () => isolated(async (db, store) => {
  const visible = await product(db), hidden = await product(db, { published: false }), draft = await product(db, { status: 'draft' }), archived = await product(db, { status: 'archived' });
  const visibleVariant = await variant(db, visible, { balance: 50, reserved: 2, allocated: 3, safety: 4 }), hiddenVariant = await variant(db, hidden);
  await variant(db, draft); await variant(db, archived);
  await db.query('UPDATE products SET trendyol_desired=true WHERE id=$1', [visible]);
  await db.query('INSERT INTO channel_listings(variant_id,mapping,external_ids) VALUES($1,$2,$3)', [visibleVariant, JSON.stringify({ secret: 'must-not-leak' }), JSON.stringify({ customer: 'must-not-leak' })]);
  const item = (await store.detail(visible.toUpperCase())).item;
  assert.deepEqual(Object.keys(item).sort(), ['brand','category','description','id','images','modelCode','name','status','variants','websitePublished']);
  assert.deepEqual(Object.keys(item.variants[0]).sort(), ['available','barcode','id','listPriceCents','options','origin','priceCents','sku','vatRate']);
  assert.equal(item.variants[0].available, 41);
  assert.equal(JSON.stringify(item).includes('must-not-leak'), false);
  assert.deepEqual((await store.discover({})).items, [item]);
  for (const id of [hidden, draft, archived, randomUUID()]) await assert.rejects(() => store.detail(id), NotFoundException);
  await assert.rejects(() => store.detail('not-an-id'), BadRequestException);
  const hydrated = await store.cartProducts({ variantIds: [visibleVariant.toUpperCase(), hiddenVariant, randomUUID(), visibleVariant].join(',') });
  assert.deepEqual(hydrated.items, [item]);
  for (const invalid of [{}, { variantIds: '' }, { variantIds: 'no-id' }, { variantIds: `${visibleVariant},` }, { variantIds: Array(31).fill(visibleVariant).join(',') }, { variantIds: [visibleVariant] }, { variantIds: visibleVariant, all: '1' }]) await assert.rejects(() => store.cartProducts(invalid), BadRequestException);
}));

test('count facets revision and DTO page see one snapshot even when catalog changes between queries', { skip: !enabled }, async () => isolated(async (db, store) => {
  const id = await product(db, { name: 'Önce', category: 'Önce' }); await variant(db, id, { price: 1000 });
  const originalTx = db.tx.bind(db);
  let selected!: () => void, resume!: () => void;
  const read = new Promise<void>(resolve => { selected = resolve; }), gate = new Promise<void>(resolve => { resume = resolve; });
  Object.defineProperty(db, 'tx', { value: <T>(run: (client: Tx) => Promise<T>) => originalTx(async client => {
    const proxy = new Proxy(client, { get(target, property) {
      if (property !== 'query') return Reflect.get(target, property);
      return async (sql: string, values?: unknown[]) => {
        const result = await target.query(sql, values);
        if (sql.startsWith("SELECT p.id,COALESCE(p.website_override->>'title',p.name) AS name,p.brand,p.category")) { selected(); await gate; }
        return result;
      };
    } });
    return run(proxy);
  }) });
  const pending = store.discover({});
  let interceptTimeout:ReturnType<typeof setTimeout>|undefined;
  try {
    await Promise.race([read,new Promise<never>((_,reject)=>{interceptTimeout=setTimeout(()=>reject(new Error('Discovery facts query was not intercepted before the concurrent update.')),5000);})]);
    await db.query("UPDATE products SET name='Sonra',category='Sonra',website_published=false,version=version+1 WHERE id=$1", [id]);
  } finally { if(interceptTimeout)clearTimeout(interceptTimeout);resume(); }
  const result = await pending;
  assert.equal(result.total, 1); assert.equal(result.items[0].name, 'Önce'); assert.deepEqual(result.facets.categories, ['Önce']);
  const fresh = await store.discover({});
  assert.equal(fresh.total, 0); assert.deepEqual(fresh.items, []); assert.notEqual(fresh.revision, result.revision);
}));
