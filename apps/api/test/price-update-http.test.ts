import { testDatabasePort } from './integration-test-port.js';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Db, hash } from '../src/db.js';
import { CatalogService } from '../src/catalog.js';
import { settings } from '../src/config.js';
import type { Actor } from '../src/auth.js';
import type { PriceResult } from '../src/price-update-input.js';

const enabled = process.env.ZENTRA_INTEGRATION_TEST === 'true';
const db = new Db(), catalog = new CatalogService(db);
const actor: Actor = { id: randomUUID(), email: `${randomUUID()}@example.invalid`, name: 'Price HTTP admin', role: 'admin' };
const operator: Actor = { id: randomUUID(), email: `${randomUUID()}@example.invalid`, name: 'Price HTTP operator', role: 'operator' };
const sessions = [actor, operator].map(user => ({ user, token: randomBytes(32).toString('hex'), csrf: randomBytes(32).toString('hex') }));
let app: INestApplication | undefined, base = '';
before(async () => {
  if (!enabled) return;
  assert.match(new URL(settings.databaseUrl).pathname, /^\/zentra_test_[0-9]+$/);
  const connected = (await db.query('SELECT current_database() AS name,host(inet_server_addr()) AS host,inet_server_port() AS port')).rows[0];
  assert.match(connected.name, /^zentra_test_[0-9]+$/); assert.equal(connected.host, '127.0.0.1'); assert.equal(connected.port, testDatabasePort());
  for (const session of sessions) {
    await db.query('INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,$4,$5)', [session.user.id, session.user.email, session.user.name, 'not-a-login-hash', session.user.role]);
    await db.query("INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [hash(session.token), session.user.id, session.csrf]);
  }
  process.env.ZENTRA_NO_LISTEN = 'true'; const { bootstrap } = await import('../src/main.js');
  app = await bootstrap(0); base = `${await app.getUrl()}/api`;
});
after(async () => { await app?.close(); await db.onModuleDestroy(); });
async function fixture() {
  return await catalog.create({ name: 'Price HTTP fixture', brand: 'ZN', category: 'Test', modelCode: randomUUID(), variants: [{ sku: `HTTP-${randomUUID()}`, barcode: `000${randomUUID().replaceAll('-', '')}`, options: {}, priceCents: 1000, listPriceCents: 1200, initialStock: 3 }] }, actor, randomUUID()) as { id: string; variants: { id: string; version: number }[] };
}
const headers = (session = sessions[0]!, csrf = true) => ({ Cookie: `zn_session=${session.token}`, ...(csrf ? { 'X-CSRF-Token': session.csrf } : {}) });
async function patch(id: string, body: unknown, key?: string, session = sessions[0]!, csrf = true) {
  return fetch(`${base}/variants/${id}/price`, { method: 'PATCH', headers: { ...headers(session, csrf), 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) }, body: JSON.stringify(body) });
}
test('installed price routes enforce authenticated staff, CSRF, bounded inputs and header-only actor-scoped recovery', { skip: !enabled }, async () => {
  const product = await fixture(), id = product.variants[0]!.id, body = { priceCents: 1100, listPriceCents: 1300, version: 1 }, key = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
  assert.equal((await fetch(`${base}/variants/${id}/price/attempt`, { headers: { 'Idempotency-Key': key } })).status, 401);
  assert.equal((await patch(id, body, key, sessions[1]!, false)).status, 403);
  assert.equal((await patch(id, body, undefined, sessions[1]!)).status, 400);
  assert.equal((await patch(id, { ...body, origin: 'US' }, key, sessions[1]!)).status, 400);
  assert.equal((await fetch(`${base}/variants/not-an-id/price/attempt`, { headers: { ...headers(sessions[1]!), 'Idempotency-Key': key } })).status, 400);
  assert.equal((await fetch(`${base}/variants/${id}/price/attempt?key=${encodeURIComponent(key)}`, { headers: headers(sessions[1]!) })).status, 400);
  const write = await patch(id, body, key, sessions[1]!); assert.equal(write.status, 200); const result = await write.json() as PriceResult;
  assert.equal(result.actorId, operator.id); assert.equal(result.idempotencyKey, key); assert.equal(result.variantId, id); assert.equal(result.after.productVersion, 2);
  const read = await fetch(`${base}/variants/${id}/price/attempt`, { headers: { ...headers(sessions[1]!), 'Idempotency-Key': key } });
  assert.equal(read.status, 200); assert.deepEqual(await read.json(), { state: 'committed', actorId: operator.id, variantId: id, idempotencyKey: key, result });
  const differentActor = await fetch(`${base}/variants/${id}/price/attempt`, { headers: { ...headers(), 'Idempotency-Key': key } });
  assert.deepEqual(await differentActor.json(), { state: 'unconfirmed', actorId: actor.id, variantId: id, idempotencyKey: key });
  const text = JSON.stringify(result); for (const session of sessions) for (const secret of [session.token, hash(session.token), session.csrf]) assert.equal(text.includes(secret), false);
  assert.doesNotMatch(text, /provider|dispatch_payload|password_hash|token_hash|reserved|allocated|balance|customer/i);
});
test('safe price conflict codes and revoked active sessions preserve the original committed operation', { skip: !enabled }, async () => {
  const product = await fixture(), id = product.variants[0]!.id, key = randomUUID(), body = { priceCents: 1100, listPriceCents: 1300, version: 1 };
  const write = await patch(id, body, key); assert.equal(write.status, 200); const result = await write.json();
  const stale = await patch(id, { ...body, priceCents: 1150 }, randomUUID()); assert.equal(stale.status, 409); assert.equal((await stale.json() as { code: string }).code, 'PRICE_REVIEW_CHANGED');
  const conflict = await patch(id, { ...body, priceCents: 1150, version: 2 }, key); assert.equal(conflict.status, 409); assert.equal((await conflict.json() as { code: string }).code, 'IDEMPOTENCY_CONFLICT');
  await db.query('UPDATE users SET active=false WHERE id=$1', [actor.id]);
  try {
    assert.equal((await patch(id, { ...body, priceCents: 1200, version: 2 }, randomUUID())).status, 401);
    assert.equal((await fetch(`${base}/variants/${id}/price/attempt`, { headers: { ...headers(), 'Idempotency-Key': key } })).status, 401);
  } finally { await db.query('UPDATE users SET active=true WHERE id=$1', [actor.id]); }
  const recovered = await fetch(`${base}/variants/${id}/price/attempt`, { headers: { ...headers(), 'Idempotency-Key': key } });
  assert.deepEqual((await recovered.json() as { result: unknown }).result, result);
});
