import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash,randomBytes, randomUUID } from 'node:crypto';
import {validateImage} from '../../../packages/publication-contract/contract.mjs';
import {deflateSync} from 'node:zlib';
import type { INestApplication } from '@nestjs/common';
import { Db, hash } from '../src/db.js';
import { CatalogService, createVariantSchema } from '../src/catalog.js';
import { InventoryService, issue, lockBalance } from '../src/inventory.js';
import { CheckoutService } from '../src/checkout.js';
import { settings } from '../src/config.js';
import type { Actor } from '../src/auth.js';

function input(version = 1) { const suffix = randomUUID(); return { version, sku: `MiXeD-${suffix}`, barcode: `000AbC${suffix.replaceAll('-', '')}`, options: { size: 'M', color: 'Mavi' }, priceCents: 19900, listPriceCents: 21900, vatRate: 10, origin: 'TR' }; }
test('new variant schema preserves identities and rejects all supplied stock/publication fields', () => {
  const body = { ...input(), sku: ' MiXeD SKU ', options: { Beden: ' 36 ', fit: '' } };
  assert.equal(createVariantSchema.parse(body).sku, body.sku); assert.deepEqual(createVariantSchema.parse(body).options, body.options);
  for (const field of ['initialStock', 'balance', 'reserved', 'allocated', 'safety', 'status', 'websitePublished', 'trendyolDesired']) assert.equal(createVariantSchema.safeParse({ ...body, [field]: 0 }).success, false);
  for (const change of [{ version: 0 }, { version: '1' }, { sku: ' ' }, { barcode: 'has space' }, { priceCents: 0 }, { listPriceCents: 1 }, { vatRate: 8 }, { origin: 'tr' }]) assert.equal(createVariantSchema.safeParse({ ...body, ...change }).success, false);
});

const enabled = process.env.ZENTRA_INTEGRATION_TEST === 'true';
// Real synthetic PNG bytes back the reference; this group tests local variant
// transactions, not a provider upload or a public-image hosting claim.
const syntheticPhoto=(()=>{
 const crc32=(bytes:Buffer)=>{let value=0xffffffff;for(const byte of bytes){value^=byte;for(let bit=0;bit<8;bit++)value=(value>>>1)^((value&1)?0xedb88320:0);}return(value^0xffffffff)>>>0;};
 const chunk=(name:string,data:Buffer)=>{const type=Buffer.from(name),size=Buffer.alloc(4),crc=Buffer.alloc(4);size.writeUInt32BE(data.length);crc.writeUInt32BE(crc32(Buffer.concat([type,data])));return Buffer.concat([size,type,data,crc]);};
 const header=Buffer.alloc(13);header.writeUInt32BE(1,0);header.writeUInt32BE(1,4);header[8]=8;header[9]=6;
 return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('IDAT',deflateSync(Buffer.from([0,20,40,70,255]))),chunk('IEND',Buffer.alloc(0))]);
})();
validateImage(syntheticPhoto,'image/png');
const syntheticPhotoPath='/images/'+createHash('sha256').update(syntheticPhoto).digest('hex')+'.png';
const db = new Db(), catalog = new CatalogService(db), stock = new InventoryService(db), checkout = new CheckoutService(db);
const actor: Actor = { id: randomUUID(), email: `variant-admin-${randomUUID()}@example.invalid`, name: 'Variant addition admin', role: 'admin' };
const operator: Actor = { id: randomUUID(), email: `variant-operator-${randomUUID()}@example.invalid`, name: 'Variant addition operator', role: 'operator' };
const token = randomBytes(32).toString('hex'), csrf = randomBytes(32).toString('hex');
let app: INestApplication | undefined, base = '';
before(async () => {
  if (!enabled) return;
  assert.match(new URL(settings.databaseUrl).pathname, /^\/zentra_test_[0-9]+$/);
  assert.match((await db.query('SELECT current_database() AS name')).rows[0].name, /^zentra_test_[0-9]+$/);
  for (const user of [actor, operator]) await db.query('INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,$4,$5)', [user.id, user.email, user.name, 'not-a-login-hash', user.role]);
  await db.query("INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [hash(token), operator.id, csrf]);
  process.env.ZENTRA_NO_LISTEN = 'true'; const { bootstrap } = await import('../src/main.js'); app = await bootstrap(0); base = (await app.getUrl()) + '/api';
});
after(async () => { await app?.close(); await db.onModuleDestroy(); });
type ProductFixture = { id: string; version: number; variants: Array<{ id: string; sku: string; barcode: string; options: Record<string, string> }> };
async function fixture(count = 1) {
  const suffix = randomUUID().slice(0, 12);
  const created = await catalog.create({ name: `Variant addition fixture ${suffix}`, brand: 'ZN', category: 'Test', modelCode: suffix,images:[syntheticPhotoPath], variants: Array.from({ length: count }, (_, index) => ({ sku: `${suffix}-${index}`, barcode: `000${suffix}-${index}`, options: { size: String(index) }, priceCents: 10000, initialStock: count === 1 ? 10 : 0 })) }, actor, randomUUID());
  await catalog.publish(created.id as string, { channel: 'website', publish: true }, actor, randomUUID());
  return await catalog.get(created.id as string) as ProductFixture;
}
async function snapshot(id: string) {
  return {
    parent: (await db.query('SELECT * FROM products WHERE id=$1', [id])).rows,
    variants: (await db.query('SELECT * FROM variants WHERE product_id=$1 ORDER BY id', [id])).rows,
    balances: (await db.query('SELECT b.* FROM inventory_balances b JOIN variants v ON v.id=b.variant_id WHERE v.product_id=$1 ORDER BY b.variant_id', [id])).rows,
    listings: (await db.query('SELECT l.* FROM channel_listings l JOIN variants v ON v.id=l.variant_id WHERE v.product_id=$1 ORDER BY l.variant_id', [id])).rows,
    movements: (await db.query('SELECT m.* FROM inventory_movements m JOIN variants v ON v.id=m.variant_id WHERE v.product_id=$1 ORDER BY m.id', [id])).rows,
    audit: (await db.query("SELECT * FROM audit_logs WHERE entity_id=$1 OR detail->>'productId'=$1 ORDER BY id", [id])).rows,
    jobs: (await db.query('SELECT * FROM sync_jobs WHERE product_id=$1 ORDER BY id', [id])).rows,
  };
}
const conflict = (error: unknown) => !!error && typeof error === 'object' && 'getStatus' in error && typeof error.getStatus === 'function' && error.getStatus() === 409;

test('admin and operator additions create zero stock and leave live reservations, allocation and existing review unchanged', { skip: !enabled }, async () => {
  const product = await fixture(), existing = product.variants[0]!;
  await stock.allocate(existing.id, { quantity: 3, reason: 'Existing protected provider allocation' }, actor, randomUUID());
  const sale = await checkout.create({ items: [{ variantId: existing.id, quantity: 2 }] }, randomUUID());
  await db.tx(async c => { await lockBalance(c, existing.id); await issue(c, existing.id, randomUUID(), 'count_shortfall', 'Existing count review must remain open.'); });
  const before = (await db.query('SELECT * FROM inventory_balances WHERE variant_id=$1', [existing.id])).rows[0];
  const reservation = (await db.query('SELECT * FROM inventory_reservations WHERE sale_id=$1', [sale.id])).rows;
  const issues = (await db.query('SELECT * FROM stock_issues WHERE variant_id=$1 ORDER BY id', [existing.id])).rows;
  const jobs = (await db.query('SELECT * FROM sync_jobs WHERE product_id=$1 ORDER BY id', [product.id])).rows;
  for (const [index, user] of [actor, operator].entries()) {
    const current = await catalog.get(product.id), body = { ...input(current.version as number), options: { size: `new-${index}` } };
    const result = await catalog.addVariant(product.id.toUpperCase(), body, user, randomUUID());
    assert.equal(result.productId, product.id); assert.equal(result.version, Number(current.version) + 1);
    assert.equal(result.variant.sku, body.sku); assert.equal(result.variant.barcode, body.barcode); assert.deepEqual(result.variant.options, body.options);
    const balance = (await db.query('SELECT * FROM inventory_balances WHERE variant_id=$1', [result.variant.id])).rows[0];
    for (const field of ['balance', 'reserved', 'allocated', 'safety']) assert.equal(balance[field], 0);
    assert.equal((await db.query('SELECT observed_state FROM channel_listings WHERE variant_id=$1', [result.variant.id])).rows[0].observed_state, 'not_connected');
    const movements = (await db.query('SELECT * FROM inventory_movements WHERE variant_id=$1', [result.variant.id])).rows;
    assert.equal(movements.length, 1); assert.equal(movements[0].kind, 'opening'); assert.equal(movements[0].delta, 0); assert.equal(movements[0].balance_after, 0); assert.equal(movements[0].actor_id, user.id);
    assert.equal(Number((await db.query("SELECT count(*) AS n FROM audit_logs WHERE entity_id=$1 AND action='variant.create'", [result.variant.id])).rows[0].n), 1);
  }
  assert.deepEqual((await db.query('SELECT * FROM inventory_balances WHERE variant_id=$1', [existing.id])).rows[0], before);
  assert.deepEqual((await db.query('SELECT * FROM inventory_reservations WHERE sale_id=$1', [sale.id])).rows, reservation);
  assert.deepEqual((await db.query('SELECT * FROM stock_issues WHERE variant_id=$1 ORDER BY id', [existing.id])).rows, issues);
  assert.deepEqual((await db.query('SELECT * FROM sync_jobs WHERE product_id=$1 ORDER BY id', [product.id])).rows, jobs);
});

test('same-key creation replays once after refreshed version and archival, while changed SKU or options remains a typed conflict', { skip: !enabled }, async () => {
  const product = await fixture(), key = randomUUID(), body = input(product.version);
  const results = await Promise.all(Array.from({ length: 6 }, () => catalog.addVariant(product.id, body, operator, key)));
  assert.equal(new Set(results.map(result => result.variant.id)).size, 1);
  const first = results[0]!;
  await catalog.edit(product.id, { name: 'Edited after committed variant', version: first.version }, actor, randomUUID());
  await catalog.archive(product.id, actor, randomUUID());
  const archived = await catalog.get(product.id), before = await snapshot(product.id);
  assert.equal(archived.inventoryArchived,true);assert.equal(archived.status,'active');
  await assert.rejects(()=>catalog.identityProposal(product.id,{color:'Mavi',size:'different'}),conflict);
  assert.deepEqual(await catalog.addVariant(product.id.toUpperCase(), { ...body, version: archived.version }, { ...operator, id: operator.id.toUpperCase() }, key), first);
  for (const change of [{ sku: body.sku.toLowerCase() }, { options: { ...body.options, size: 'L' } }]) {
    await assert.rejects(() => catalog.addVariant(product.id, { ...body, ...change, version: archived.version }, operator, key), error => conflict(error) && (error as { getResponse(): { code: string } }).getResponse().code === 'IDEMPOTENCY_CONFLICT');
  }
  await assert.rejects(() => catalog.addVariant(product.id, { ...input(archived.version as number), options: { size: 'different' } }, actor, randomUUID()), conflict);
  assert.deepEqual(await snapshot(product.id), before);
  assert.equal(Number((await db.query('SELECT count(*) AS n FROM inventory_movements WHERE variant_id=$1', [first.variant.id])).rows[0].n), 1);
});

test('competing new keys cannot both apply the same parent version', { skip: !enabled }, async () => {
  const product = await fixture(), bodies = [input(product.version), { ...input(product.version), options: { size: 'L' } }];
  const results = await Promise.allSettled(bodies.map(body => catalog.addVariant(product.id, body, actor, randomUUID())));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const rejection = results.find(result => result.status === 'rejected') as PromiseRejectedResult; assert.ok(conflict(rejection.reason));
  const after = await catalog.get(product.id); assert.equal(after.version, product.version + 1); assert.equal((after.variants as unknown[]).length, 2);
});

test('global SKU/barcode and exact JSONB option collisions roll back the entire variant transaction', { skip: !enabled }, async () => {
  const product = await fixture(), other = await fixture(), before = await snapshot(product.id);
  const bodies = [
    { ...input(product.version), sku: other.variants[0]!.sku },
    { ...input(product.version), barcode: other.variants[0]!.barcode },
    { ...input(product.version), options: product.variants[0]!.options },
  ];
  for (const body of bodies) {
    const key = randomUUID();
    await assert.rejects(() => catalog.addVariant(product.id, body, actor, key), error => !!error && typeof error === 'object' && 'code' in error && error.code === '23505');
    assert.deepEqual(await snapshot(product.id), before);
    assert.equal(Number((await db.query('SELECT count(*) AS n FROM idempotency_records WHERE scope=$1 AND key=$2', [`variant-create:${actor.id}:${product.id}`, key])).rows[0].n), 0);
  }
});

test('the 200-variant parent limit cannot be bypassed by another append', { skip: !enabled }, async () => {
  const product = await fixture(200), before = await snapshot(product.id);
  await assert.rejects(() => catalog.addVariant(product.id, input(product.version), actor, randomUUID()), conflict);
  assert.deepEqual(await snapshot(product.id), before);
});

test('dispatched resumable product jobs block additions, while undispatched or terminal parked jobs are preserved', { skip: !enabled }, async () => {
  const blockedStates = ['pending', 'blocked', 'failed', 'partial_failed', 'processing', 'dispatching', 'polling', 'verifying', 'unknown'];
  for (const [index, status] of blockedStates.entries()) {
    const product = await fixture(), jobId = randomUUID();
    await db.query('INSERT INTO sync_jobs(id,kind,product_id,target_version,status,dispatch_token,phase) VALUES($1,$2,$3,$4,$5,$6,$7)', [jobId, index % 2 ? 'archive' : 'publish', product.id, product.version, status, randomUUID(), 'verify']);
    const before = await snapshot(product.id);
    await assert.rejects(() => catalog.addVariant(product.id, input(product.version), actor, randomUUID()), conflict);
    assert.deepEqual(await snapshot(product.id), before);
  }
  for (const [status, dispatched] of [['pending', false], ['blocked', false], ['succeeded', true], ['superseded', true], ['manual_review', true]] as const) {
    const product = await fixture(), jobId = randomUUID();
    await db.query("INSERT INTO sync_jobs(id,kind,product_id,target_version,status,dispatch_token) VALUES($1,'publish',$2,$3,$4,$5)", [jobId, product.id, product.version, status, dispatched ? randomUUID() : null]);
    const before = (await db.query('SELECT * FROM sync_jobs WHERE id=$1', [jobId])).rows[0];
    await catalog.addVariant(product.id, input(product.version), actor, randomUUID());
    assert.deepEqual((await db.query('SELECT * FROM sync_jobs WHERE id=$1', [jobId])).rows[0], before);
    assert.equal(Number((await db.query('SELECT count(*) AS n FROM sync_jobs WHERE product_id=$1', [product.id])).rows[0].n), 1);
  }
});

test('a provider dispatch protected by the shared product lock is visible before a waiting addition proceeds', { skip: !enabled }, async () => {
  const product = await fixture(), client = await db.pool.connect();
  let addition: Promise<unknown> | undefined;
  try {
    await client.query('BEGIN'); await client.query('SELECT version FROM products WHERE id=$1 FOR SHARE', [product.id]);
    await client.query("INSERT INTO sync_jobs(id,kind,product_id,target_version,status,dispatch_token) VALUES($1,'publish',$2,$3,'dispatching',$4)", [randomUUID(), product.id, product.version, randomUUID()]);
    addition = catalog.addVariant(product.id, input(product.version), actor, randomUUID());
    await client.query('COMMIT');
    await assert.rejects(() => addition!, conflict);
  } finally { await client.query('ROLLBACK'); client.release(); }
  assert.equal((await catalog.get(product.id)).version, product.version);
});

test('HTTP append requires current auth and CSRF, allows zero-stock operators, and maps invalid/missing/colliding inputs safely', { skip: !enabled }, async () => {
  const product = await fixture(), body = input(product.version), path = `/products/${product.id}/variants`;
  const headers = { Cookie: `zn_session=${token}`, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, 'Idempotency-Key': randomUUID() };
  const post = (url: string, value: unknown, sentHeaders: Record<string, string> = headers) => fetch(base + url, { method: 'POST', headers: sentHeaders, body: JSON.stringify(value) });
  assert.equal((await post(path, body, { 'Content-Type': 'application/json' })).status, 401);
  assert.equal((await post(path, body, { ...headers, 'X-CSRF-Token': '' })).status, 403);
  assert.equal((await post(path, body, { ...headers, Origin: 'https://untrusted.invalid' })).status, 403);
  assert.equal((await post('/products/not-a-uuid/variants', body)).status, 400);
  assert.equal((await post(`/products/${randomUUID()}/variants`, body)).status, 404);
  for (const initialStock of [0, 10]) assert.equal((await post(path, { ...body, initialStock })).status, 400);
  assert.equal((await post(path, body, { ...headers, 'Idempotency-Key': '' })).status, 400);
  const created = await post(path.toUpperCase().replace('/PRODUCTS/', '/products/').replace('/VARIANTS', '/variants'), body);
  assert.equal(created.status, 201); const result = await created.json(); assert.equal(result.variant.balance, 0); assert.equal(result.variant.barcode, body.barcode);
  const replay = await post(path, { ...body, version: result.version }); assert.equal(replay.status, 201); assert.deepEqual(await replay.json(), result);
  const changed = await post(path, { ...body, sku: `${body.sku}-new`, version: result.version }); assert.equal(changed.status, 409); assert.equal((await changed.json()).code, 'IDEMPOTENCY_CONFLICT');
  const collision = await post(path, { ...input(result.version), barcode: body.barcode }, { ...headers, 'Idempotency-Key': randomUUID() }); assert.equal(collision.status, 409);
  assert.deepEqual(Object.keys(await collision.json()), ['message']);
  assert.doesNotMatch(JSON.stringify(result), /password_hash|token_hash|csrf_token/);
  assert.equal(JSON.stringify(result).includes(token), false);
  assert.equal((await catalog.get(product.id)).version, result.version);
});
