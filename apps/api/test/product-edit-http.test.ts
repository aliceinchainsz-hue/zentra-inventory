import { testDatabasePort } from './integration-test-port.js';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Db, hash } from '../src/db.js';
import { CatalogService } from '../src/catalog.js';
import { settings } from '../src/config.js';
import type { Actor } from '../src/auth.js';
import type { ProductEditResult } from '../src/product-edit-input.js';

const enabled = process.env.ZENTRA_INTEGRATION_TEST === 'true';
const users: Actor[] = ['admin', 'operator'].map(role => ({ id: randomUUID(), email: `${randomUUID()}@example.invalid`, name: 'Metadata HTTP staff', role: role as Actor['role'] }));
const sessions = users.map(user => ({ user, token: randomBytes(32).toString('hex'), csrf: randomBytes(32).toString('hex') }));
let db: Db, catalog: CatalogService, app: INestApplication | undefined, base = '';
before(async () => {
  if (!enabled) return;
  const configured = new URL(settings.databaseUrl);
  assert.match(configured.pathname, /^\/zentra_test_[0-9]+$/); assert.ok(['127.0.0.1', 'localhost'].includes(configured.hostname)); assert.equal(configured.port, String(testDatabasePort()));
  db = new Db(); catalog = new CatalogService(db);
  const connected = (await db.query('SELECT current_database() AS name,host(inet_server_addr()) AS host,inet_server_port() AS port')).rows[0];
  assert.match(connected.name, /^zentra_test_[0-9]+$/); assert.equal(connected.host, '127.0.0.1'); assert.equal(connected.port, testDatabasePort());
  for (const session of sessions) {
    await db.query('INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,$4,$5)', [session.user.id, session.user.email, session.user.name, 'not-a-login-hash', session.user.role]);
    await db.query("INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [hash(session.token), session.user.id, session.csrf]);
  }
  process.env.ZENTRA_NO_LISTEN = 'true'; const { bootstrap } = await import('../src/main.js'); app = await bootstrap(0); base = `${await app.getUrl()}/api`;
});
after(async () => { try { await app?.close(); } finally { await db?.onModuleDestroy(); } });
async function fixture() {
  return await catalog.create({ name: 'Metadata HTTP fixture', description: 'Original', brand: 'ZN', category: 'Test', modelCode: randomUUID(), images: ['/images/Original.JPG'], variants: [{ sku: `HTTP-${randomUUID()}`, barcode: `000${randomUUID().replaceAll('-', '')}`, priceCents: 1000, initialStock: 3 }] }, users[0]!, randomUUID()) as { id: string; version: number };
}
const headers = (session = sessions[0]!, csrf = true) => ({ Cookie: `zn_session=${session.token}`, ...(csrf ? { 'X-CSRF-Token': session.csrf } : {}) });
const attempt = (id: string, key?: string, session = sessions[0]!) => fetch(`${base}/products/${id}/edit/attempt`, { headers: { ...headers(session, false), ...(key ? { 'Idempotency-Key': key } : {}) } });
const patch = (id: string, body: unknown, key?: string, session = sessions[0]!, csrf = true) => fetch(`${base}/products/${id}`, { method: 'PATCH', headers: { ...headers(session, csrf), 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) }, body: JSON.stringify(body) });
async function effects(id: string) {
  return { product: (await db.query('SELECT * FROM products WHERE id=$1', [id])).rows,
    jobs: (await db.query("SELECT * FROM sync_jobs WHERE product_id=$1 OR (channel='website' AND kind='catalog_snapshot' AND payload->'causeProductIds' ? ($1::uuid)::text) ORDER BY id", [id])).rows,
    websiteRevision: (await db.query("SELECT value FROM system_state WHERE key='website_publication_revision_v1'")).rows,
    audits: (await db.query("SELECT * FROM audit_logs WHERE action='product.edit' AND entity_id=$1 ORDER BY id", [id])).rows,
    records: (await db.query('SELECT * FROM idempotency_records WHERE scope=$1 OR scope=$2 ORDER BY scope,key', users.map(user => `product-edit:${user.id}:${id}`))).rows };
}

test('product edit routes require authenticated staff, write CSRF, exact header key and safe UUID/body validation', { skip: !enabled }, async () => {
  const product = await fixture(), key = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA', body = { name: 'Saved HTTP product', version: product.version }, before = await effects(product.id);
  assert.equal((await fetch(`${base}/products/${product.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(body) })).status, 401);
  assert.equal((await fetch(`${base}/products/${product.id}/edit/attempt`, { headers: { 'Idempotency-Key': key } })).status, 401);
  assert.equal((await patch(product.id, body, key, sessions[1]!, false)).status, 403);
  assert.equal((await patch(product.id, body, undefined)).status, 400);
  assert.equal((await patch(product.id, body, 'invalid')).status, 400);
  assert.equal((await attempt(product.id)).status, 400);
  assert.equal((await fetch(`${base}/products/${product.id}/edit/attempt?key=${key}`, { headers: headers() })).status, 400);
  assert.equal((await attempt('not-a-uuid', key)).status, 400);
  assert.equal((await patch('not-a-uuid', body, key)).status, 400);
  assert.equal((await patch(randomUUID(), body, key)).status, 404);
  assert.equal((await patch(product.id, { ...body, modelCode: 'changed' }, key)).status, 400);
  assert.equal((await patch(product.id, { ...body, images: ['https://user:password@example.invalid/A.jpg'] }, key)).status, 400);
  assert.deepEqual(await effects(product.id), before);
  const first = await patch(product.id.toUpperCase(), body, key, sessions[1]!); assert.equal(first.status, 200);
  const result = await first.json() as ProductEditResult; assert.equal(result.actorId, users[1]!.id); assert.equal(result.productId, product.id); assert.equal(result.idempotencyKey, key); assert.equal(result.afterVersion, result.beforeVersion + 1);
  const current = await fetch(`${base}/products/${product.id}`, { headers: headers() }); const dto = await current.json() as { name: string; variants: unknown[]; version: number };
  assert.equal(dto.name, body.name); assert.equal(dto.version, 2); assert.ok(Array.isArray(dto.variants));
  const replay = await patch(product.id, { ...body, version: 99 }, key, sessions[1]!); assert.equal(replay.status, 200); assert.deepEqual(await replay.json(), result);
  const conflict = await patch(product.id, { ...body, name: 'Different intent', version: 2 }, key, sessions[1]!); assert.equal(conflict.status, 409); assert.equal((await conflict.json() as { code: string }).code, 'IDEMPOTENCY_CONFLICT');
  const stale = await patch(product.id, { ...body, version: 1 }, randomUUID(), sessions[1]!); assert.equal(stale.status, 409); assert.equal((await stale.json() as { code: string }).code, 'PRODUCT_EDIT_REVIEW_CHANGED');
});

test('read-only recovery is actor-scoped, original and unchanged after current metadata edit and archival', { skip: !enabled }, async () => {
  const product = await fixture(), key = randomUUID(), body = { name: 'Original committed HTTP name', description: ' Saved text ', images: ['/images/First.JPG', '/images/Second.JPG'], version: 1 };
  await db.query('UPDATE products SET trendyol_desired=true WHERE id=$1', [product.id]);
  const created = await patch(product.id, body, key); assert.equal(created.status, 200); const result = await created.json() as ProductEditResult;
  const foreign = await attempt(product.id, key, sessions[1]!); assert.equal(foreign.status, 200); assert.deepEqual(await foreign.json(), { state: 'unconfirmed', actorId: users[1]!.id, productId: product.id, idempotencyKey: key });
  await catalog.edit(product.id, { name: 'Later live name', version: 2 }, users[0]!, randomUUID()); const beforeArchive = await effects(product.id); await catalog.archive(product.id, users[0]!, randomUUID());
  const before = await effects(product.id), recovered = await attempt(product.id.toUpperCase(), key); assert.equal(recovered.status, 200); assert.equal(recovered.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await recovered.json(), { state: 'committed', actorId: users[0]!.id, productId: product.id, idempotencyKey: key, result });
  assert.deepEqual(Object.keys(result).sort(), ['ok', 'actorId', 'productId', 'idempotencyKey', 'intent', 'beforeVersion', 'afterVersion', 'contentJobId'].sort());
  assert.deepEqual(await effects(product.id), before); assert.equal(before.product[0].name, 'Later live name'); assert.equal(before.product[0].inventory_archived, true);
  assert.equal(before.product[0].status, beforeArchive.product[0].status); assert.equal(before.product[0].website_published, beforeArchive.product[0].website_published); assert.equal(before.product[0].trendyol_desired, true); assert.equal(before.product[0].version, beforeArchive.product[0].version + 1);
  assert.deepEqual(before.jobs, beforeArchive.jobs); assert.deepEqual(before.websiteRevision, beforeArchive.websiteRevision);
});

test('malformed and coherently altered stored acknowledgements never become HTTP commit authority', { skip: !enabled }, async () => {
  const product = await fixture(), key = randomUUID(), body = { name: 'Recorded HTTP name', version: 1 };
  const response = await patch(product.id, body, key); assert.equal(response.status, 200); const result = await response.json() as ProductEditResult, scope = `product-edit:${users[0]!.id}:${product.id}`;
  for (const damaged of [{ ...result, intent: { name: 'Coherently altered' } }, { ...result, customer: { secret: 'never-return' } }, { ...result, afterVersion: 9 }]) {
    await db.query('UPDATE idempotency_records SET response=$3 WHERE scope=$1 AND key=$2', [scope, key, JSON.stringify(damaged)]); const before = await effects(product.id);
    const read = await attempt(product.id, key); assert.equal(read.status, 409); const error = await read.json() as Record<string, unknown>; assert.deepEqual(Object.keys(error), ['message']); assert.equal(JSON.stringify(error).includes('never-return'), false);
    assert.equal((await patch(product.id, body, key)).status, 409); assert.deepEqual(await effects(product.id), before);
  }
  await db.query('UPDATE idempotency_records SET response=$3 WHERE scope=$1 AND key=$2', [scope, key, JSON.stringify(result)]);
  await db.query('UPDATE users SET active=false WHERE id=$1', [users[0]!.id]);
  try { assert.equal((await attempt(product.id, key)).status, 401); assert.equal((await patch(product.id, body, key)).status, 401); }
  finally { await db.query('UPDATE users SET active=true WHERE id=$1', [users[0]!.id]); }
});
