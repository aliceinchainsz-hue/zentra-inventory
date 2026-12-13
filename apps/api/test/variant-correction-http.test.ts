import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Db, hash } from '../src/db.js';
import type { Actor } from '../src/auth.js';
import type { VariantCorrectionInput, VariantCorrectionResult } from '../src/variant-correction-input.js';
import { enabled, isolated, user, fixture, correction, snapshot } from './variant-correction-test-harness.js';

type Session = { actor: Actor; token: string; csrf: string };
async function session(db: Db, role: Actor['role'] = 'admin'): Promise<Session> {
  const actor = await user(db, role), token = randomBytes(32).toString('hex'), csrf = randomBytes(32).toString('hex');
  await db.query("INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [hash(token), actor.id, csrf]);
  return { actor, token, csrf };
}
async function installed(db: Db, run: (base: string) => Promise<void>) {
  process.env.ZENTRA_NO_LISTEN = 'true';
  const { ApiModule, bootstrap } = await import('../src/main.js');
  const providers = Reflect.getMetadata('providers', ApiModule) as unknown[];
  // Use the real Db methods and guarded private-schema pool in the installed
  // production module. Closing the app leaves schema cleanup to isolated().
  const appDb = Object.create(db) as Db;
  Object.defineProperty(appDb, 'onModuleDestroy', { value: async () => undefined });
  Reflect.defineMetadata('providers', providers.map(provider => provider === Db ? { provide: Db, useValue: appDb } : provider), ApiModule);
  let app: INestApplication | undefined;
  try {
    app = await bootstrap(0); assert.equal(app.get(Db).pool, db.pool);
    const url = new URL(await app.getUrl()); assert.equal(url.hostname, '127.0.0.1');
    await run(`${url.origin}/api`);
  } finally { try { await app?.close(); } finally { Reflect.defineMetadata('providers', providers, ApiModule); } }
}
const headers = (s: Session, csrf = true) => ({ Cookie: `zn_session=${s.token}`, ...(csrf ? { 'X-CSRF-Token': s.csrf } : {}) });
function patch(base: string, id: string, body: unknown, s: Session, key?: string, csrf = true) {
  return fetch(`${base}/variants/${id}/catalog-correction`, { method: 'PATCH', headers: { ...headers(s, csrf), 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) }, body: JSON.stringify(body) });
}
function attempt(base: string, id: string, s: Session, key: string) {
  return fetch(`${base}/variants/${id}/catalog-correction/attempt`, { headers: { ...headers(s), 'Idempotency-Key': key } });
}

test('VARIANT_CORRECTION installed routes enforce staff CSRF strict bounds header-only actor scope and immutable ACK', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const admin = await session(db), operator = await session(db, 'operator'), product = await fixture(catalog, admin.actor), id = product.variants[0]!.id, body = correction(product), key = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
  await installed(db, async base => {
    assert.equal((await fetch(`${base}/variants/${id}/catalog-correction/attempt`, { headers: { 'Idempotency-Key': key } })).status, 401);
    assert.equal((await patch(base, id, body, operator, key, false)).status, 403);
    assert.equal((await patch(base, id, body, operator)).status, 400);
    assert.equal((await patch(base, id, { ...body, priceCents: 1200 }, operator, key)).status, 400);
    assert.equal((await patch(base, id, { ...body, sku: ' ' }, operator, key)).status, 400);
    assert.equal((await patch(base, id, { ...body, barcode: 'bad barcode' }, operator, key)).status, 400);
    assert.equal((await patch(base, id, { ...body, options: { ['k'.repeat(41)]: 'v' } }, operator, key)).status, 400);
    assert.equal((await attempt(base, 'not-a-uuid', operator, key)).status, 400);
    assert.equal((await fetch(`${base}/variants/${id}/catalog-correction/attempt?key=${encodeURIComponent(key)}`, { headers: headers(operator) })).status, 400);
    const write = await patch(base, id, body, operator, key); assert.equal(write.status, 200); const result = await write.json() as VariantCorrectionResult;
    assert.equal(result.actorId, operator.actor.id); assert.equal(result.variantId, id); assert.equal(result.productId, product.id); assert.equal(result.idempotencyKey, key);
    assert.deepEqual(result.after, { sku: body.sku, barcode: body.barcode, options: body.options, version: 2, productVersion: 2 });
    const recovered = await attempt(base, id, operator, key); assert.equal(recovered.status, 200);
    assert.deepEqual(await recovered.json(), { state: 'committed', actorId: operator.actor.id, variantId: id, idempotencyKey: key, result });
    assert.deepEqual(await (await attempt(base, id, admin, key)).json(), { state: 'unconfirmed', actorId: admin.actor.id, variantId: id, idempotencyKey: key });
    const text = JSON.stringify(result);
    for (const s of [admin, operator]) for (const secret of [s.token, hash(s.token), s.csrf]) assert.equal(text.includes(secret), false);
    assert.doesNotMatch(text, /provider|dispatch_payload|password_hash|token_hash|reserved|allocated|balance|customer/i);
  });
}));

test('VARIANT_CORRECTION installed conflict codes cover stale parent variant intent collision eligibility and real busy rollback', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const s = await session(db), product = await fixture(catalog, s.actor), variant = product.variants[0]!, other = await fixture(catalog, s.actor), body = correction(product), key = randomUUID();
  await installed(db, async base => {
    async function rejected(input: VariantCorrectionInput, expected: string, operation = randomUUID()) {
      const before = await snapshot(db), response = await patch(base, variant.id, input, s, operation);
      assert.equal(response.status, 409); assert.equal((await response.json() as { code: string }).code, expected);
      const after = await snapshot(db);
      if (expected === 'VARIANT_CORRECTION_IDENTITY_CONFLICT') {
        for (const table of Object.keys(before).filter(table => table !== 'idempotency_records')) assert.deepEqual(after[table], before[table], table);
        assert.equal((after.idempotency_records as unknown[]).length, (before.idempotency_records as unknown[]).length + 1);
        const recovery = await attempt(base, variant.id, s, operation); assert.equal(recovery.status, 200);
        assert.deepEqual(await recovery.json(), { state: 'rejected', actorId: s.actor.id, variantId: variant.id, idempotencyKey: operation,
          rejection: { ok: false, actorId: s.actor.id, variantId: variant.id, productId: product.id, idempotencyKey: operation,
            code: 'VARIANT_CORRECTION_IDENTITY_CONFLICT', intent: { sku: input.sku, barcode: input.barcode, options: input.options } } });
      } else assert.deepEqual(after, before);
    }
    await rejected({ ...body, productVersion: 2 }, 'VARIANT_CORRECTION_REVIEW_CHANGED');
    await rejected({ ...body, version: 2 }, 'VARIANT_CORRECTION_REVIEW_CHANGED');
    await rejected({ ...body, barcode: other.variants[0]!.barcode }, 'VARIANT_CORRECTION_IDENTITY_CONFLICT');
    const holder = await db.pool.connect();
    try {
      await holder.query('BEGIN'); await holder.query('SELECT variant_id FROM inventory_balances WHERE variant_id=$1 FOR UPDATE', [variant.id]);
      await rejected(body, 'VARIANT_CORRECTION_BUSY');
    } finally { await holder.query('ROLLBACK'); holder.release(); }
    const write = await patch(base, variant.id, body, s, key); assert.equal(write.status, 200);
    await rejected({ ...body, sku: 'Other intent', version: 2, productVersion: 2 }, 'IDEMPOTENCY_CONFLICT', key);
    await db.query("UPDATE products SET status='active' WHERE id=$1", [product.id]);
    await rejected({ ...body, version: 2, productVersion: 2 }, 'VARIANT_CORRECTION_INELIGIBLE');
    const recovery = await attempt(base, variant.id, s, key); assert.equal(recovery.status, 200);
  });
}));

test('VARIANT_CORRECTION installed recovery rejects malformed stored ACK and revoked sessions but preserves Unicode-key JSONB evidence', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const s = await session(db), product = await fixture(catalog, s.actor), id = product.variants[0]!.id, key = randomUUID(), body = correction(product, { options: { 'é': 'exact NFC', 'e\u0301': 'exact NFD' } });
  await installed(db, async base => {
    const write = await patch(base, id, body, s, key); assert.equal(write.status, 200); const result = await write.json() as VariantCorrectionResult;
    const recovered = await attempt(base, id, s, key); assert.equal(recovered.status, 200); assert.deepEqual((await recovered.json() as { result: unknown }).result, result);
    const replay = await patch(base, id, { ...body, options: { 'e\u0301': 'exact NFD', 'é': 'exact NFC' }, version: 99, productVersion: 88 }, s, key); assert.equal(replay.status, 200); assert.deepEqual(await replay.json(), result);
    const scope = `variant-correction:${s.actor.id}:${id}`;
    await db.query('UPDATE idempotency_records SET response=$3 WHERE scope=$1 AND key=$2', [scope, key, JSON.stringify({ ...result, after: { ...result.after, productVersion: 999 } })]);
    const bad = await attempt(base, id, s, key); assert.equal(bad.status, 409); assert.equal((await bad.json() as { code: string }).code, 'VARIANT_CORRECTION_UNVERIFIED');
    await db.query('UPDATE idempotency_records SET response=$3 WHERE scope=$1 AND key=$2', [scope, key, JSON.stringify(result)]);
    await db.query('UPDATE users SET active=false WHERE id=$1', [s.actor.id]);
    assert.equal((await attempt(base, id, s, key)).status, 401); assert.equal((await patch(base, id, body, s, key)).status, 401);
    await db.query('UPDATE users SET active=true WHERE id=$1', [s.actor.id]);
    assert.deepEqual((await (await attempt(base, id, s, key)).json() as { result: unknown }).result, result);
  });
}));

test('VARIANT_CORRECTION installed terminal rejection stays bound to the old key while a new reviewed intent succeeds', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const s = await session(db), otherSession = await session(db, 'operator'), product = await fixture(catalog, s.actor), other = await fixture(catalog, s.actor);
  const id = product.variants[0]!.id, body = correction(product, { sku: other.variants[0]!.sku }), key = randomUUID();
  await installed(db, async base => {
    const before = await snapshot(db), first = await patch(base, id, body, s, key); assert.equal(first.status, 409);
    assert.equal((await first.json() as { code: string }).code, 'VARIANT_CORRECTION_IDENTITY_CONFLICT');
    const after = await snapshot(db);
    for (const table of Object.keys(before).filter(table => table !== 'idempotency_records')) assert.deepEqual(after[table], before[table], table);
    assert.equal((after.idempotency_records as unknown[]).length, (before.idempotency_records as unknown[]).length + 1);
    const recovery = await attempt(base, id, s, key); assert.equal(recovery.status, 200); const original = await recovery.json();
    assert.deepEqual(original, { state: 'rejected', actorId: s.actor.id, variantId: id, idempotencyKey: key,
      rejection: { ok: false, actorId: s.actor.id, variantId: id, productId: product.id, idempotencyKey: key,
        code: 'VARIANT_CORRECTION_IDENTITY_CONFLICT', intent: { sku: body.sku, barcode: body.barcode, options: body.options } } });
    assert.deepEqual(await (await attempt(base, id, otherSession, key)).json(), { state: 'unconfirmed', actorId: otherSession.actor.id, variantId: id, idempotencyKey: key });
    assert.equal((await patch(base, id, body, s, key)).status, 409); assert.deepEqual(await snapshot(db), after);
    const changed = { ...body, sku: `Valid-${randomUUID()}` }, wrongKey = await patch(base, id, changed, s, key);
    assert.equal(wrongKey.status, 409); assert.equal((await wrongKey.json() as { code: string }).code, 'IDEMPOTENCY_CONFLICT');
    const freshKey = randomUUID(), committed = await patch(base, id, changed, s, freshKey); assert.equal(committed.status, 200);
    const result = await committed.json() as VariantCorrectionResult; assert.equal(result.after.version, 2); assert.equal(result.after.productVersion, 2);
    assert.equal((await patch(base, id, { ...changed, version: 2, productVersion: 2 }, s, freshKey)).status, 200);
    assert.deepEqual(await (await attempt(base, id, s, key)).json(), original);
    const text = JSON.stringify(original);
    for (const secret of [s.token, hash(s.token), s.csrf]) assert.equal(text.includes(secret), false);
    assert.doesNotMatch(text, /provider|dispatch_payload|password_hash|token_hash|reserved|allocated|balance|customer/i);
  });
}));
