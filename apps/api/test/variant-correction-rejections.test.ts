import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { hash } from '../src/db.js';
import { VariantCorrectionsService } from '../src/variant-corrections.js';
import { variantCorrectionIntentJson, type VariantCorrectionRejection } from '../src/variant-correction-input.js';
import { enabled, isolated, user, fixture, correction, snapshot, bounded, pauseQuery, observeQuery } from './variant-correction-test-harness.js';

const code = (expected: string) => (error: unknown) => error instanceof ConflictException && (error.getResponse() as { code?: string }).code === expected;
const scope = (actorId: string, variantId: string) => `variant-correction:${actorId}:${variantId}`;
function businessUnchanged(before: Record<string, unknown>, after: Record<string, unknown>) {
  for (const table of Object.keys(before).filter(table => table !== 'idempotency_records')) assert.deepEqual(after[table], before[table], table);
}

test('VARIANT_CORRECTION concurrent collision permanently rejects one key and a fresh valid key commits exactly once', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(catalog, actor), other = await fixture(catalog, actor), id = product.variants[0]!.id;
  const service = new VariantCorrectionsService(db), body = correction(product, { sku: other.variants[0]!.sku }), key = randomUUID(), before = await snapshot(db);
  const writes = await Promise.allSettled(Array.from({ length: 4 }, () => service.update(id, body, actor, key)));
  for (const result of writes) { assert.equal(result.status, 'rejected'); if (result.status === 'rejected') assert.ok(code('VARIANT_CORRECTION_IDENTITY_CONFLICT')(result.reason)); }
  const after = await snapshot(db); businessUnchanged(before, after);
  assert.equal((after.idempotency_records as unknown[]).length, (before.idempotency_records as unknown[]).length + 1);
  const recovered = await service.attempt(id, actor, key); assert.equal(recovered.state, 'rejected');
  if (recovered.state !== 'rejected') throw new Error('Expected original terminal rejection');
  const stored = (await db.query('SELECT request_hash,response FROM idempotency_records WHERE scope=$1 AND key=$2', [scope(actor.id, id), key])).rows[0];
  assert.equal(stored.request_hash, hash(variantCorrectionIntentJson(recovered.rejection.intent))); assert.deepEqual(stored.response, recovered.rejection);
  // Free the conflicting fixture identity; the rejected key still cannot commit.
  await db.query('UPDATE variants SET sku=$2 WHERE id=$1', [other.variants[0]!.id, `Freed-${randomUUID()}`]);
  const freed = await snapshot(db);
  await assert.rejects(() => service.update(id, { ...body, version: 99, productVersion: 88 }, actor, key), code('VARIANT_CORRECTION_IDENTITY_CONFLICT'));
  assert.deepEqual(await service.attempt(id, actor, key), recovered); assert.deepEqual(await snapshot(db), freed);
  const replacement = { ...body, sku: `Valid-${randomUUID()}` }, replacementKey = randomUUID();
  await assert.rejects(() => service.update(id, replacement, actor, key), code('IDEMPOTENCY_CONFLICT'));
  const committed = await service.update(id, replacement, actor, replacementKey), once = await snapshot(db);
  assert.equal(committed.after.version, 2); assert.equal(committed.after.productVersion, 2);
  assert.deepEqual(await service.update(id, { ...replacement, version: 2, productVersion: 2 }, actor, replacementKey), committed);
  assert.deepEqual(await service.attempt(id, actor, key), recovered); assert.deepEqual(await snapshot(db), once);
}));

test('VARIANT_CORRECTION rejected attempt waits for the same key transaction and never treats an uncommitted decision as terminal', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(catalog, actor), other = await fixture(catalog, actor), id = product.variants[0]!.id, key = randomUUID();
  const service = new VariantCorrectionsService(db), body = correction(product, { barcode: other.variants[0]!.barcode });
  const paused = pauseQuery(db, /^INSERT INTO idempotency_records\(/i), write = service.update(id, body, actor, key); write.catch(() => undefined);
  const observed = observeQuery(db, /pg_advisory_xact_lock/, args => (args[1] as unknown[])?.[0] === `${scope(actor.id, id)}:${key}`);
  let recovery: ReturnType<VariantCorrectionsService['attempt']> | undefined, completed = false;
  try {
    await bounded(paused.seen);
    recovery = service.attempt(id, actor, key); recovery.then(() => { completed = true; }, () => { completed = true; });
    await bounded(observed.seen); assert.equal(completed, false);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM idempotency_records WHERE scope=$1 AND key=$2', [scope(actor.id, id), key])).rows[0].n, 0);
    paused.release(); await assert.rejects(() => bounded(write), code('VARIANT_CORRECTION_IDENTITY_CONFLICT'));
    const result = await bounded(recovery); assert.equal(result.state, 'rejected');
  } finally { observed.restore(); paused.restore(); await write.catch(() => undefined); await recovery?.catch(() => undefined); }
}));

test('VARIANT_CORRECTION unknown uniqueness and later audit record or deferred commit failures produce no terminal rejection', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(catalog, actor), other = await fixture(catalog, actor), id = product.variants[0]!.id, service = new VariantCorrectionsService(db);
  await db.query(`CREATE FUNCTION reject_correction_test() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    RAISE EXCEPTION 'Injected non-authoritative uniqueness failure' USING ERRCODE='23505', TABLE='variants', CONSTRAINT=TG_ARGV[0];
  END; $$`);
  for (const location of ['unknown-update', 'audit', 'record', 'deferred-commit']) {
    const key = randomUUID(), body = correction(product, location === 'record' || location === 'deferred-commit' ? { sku: other.variants[0]!.sku } : {});
    const table = location === 'unknown-update' ? 'variants' : location === 'audit' ? 'audit_logs' : 'idempotency_records';
    const trigger = location === 'deferred-commit'
      ? "CREATE CONSTRAINT TRIGGER reject_correction_test AFTER INSERT ON idempotency_records DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION reject_correction_test('variants_sku_key')"
      : `CREATE TRIGGER reject_correction_test BEFORE ${location === 'unknown-update' ? 'UPDATE' : 'INSERT'} ON ${table} FOR EACH ROW EXECUTE FUNCTION reject_correction_test('${location === 'unknown-update' ? 'unknown_variants_identity_key' : 'variants_sku_key'}')`;
    const before = await snapshot(db); await db.query(trigger);
    try {
      await assert.rejects(() => service.update(id, body, actor, key));
      assert.deepEqual(await snapshot(db), before, location);
      assert.deepEqual(await service.attempt(id, actor, key), { state: 'unconfirmed', actorId: actor.id, variantId: id, idempotencyKey: key });
      assert.deepEqual(await snapshot(db), before, location);
    } finally { await db.query(`DROP TRIGGER reject_correction_test ON ${table}`); }
  }
}));

test('VARIANT_CORRECTION lost response after committed rejection is recovered by GET with original scope opaque key and Unicode intent', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), otherActor = await user(db, 'operator'), product = await fixture(catalog, actor), other = await fixture(catalog, actor), id = product.variants[0]!.id;
  const key = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', service = new VariantCorrectionsService(db);
  const body = correction(product, { sku: other.variants[0]!.sku, options: { 'é': 'composed exact', 'e\u0301': 'decomposed exact' } }), before = await snapshot(db);
  const originalTx = db.tx, realTx = db.tx.bind(db);
  db.tx = async run => { await realTx(run); throw new Error('Simulated lost response after actual COMMIT'); };
  try { await assert.rejects(() => service.update(id, body, actor, key), /lost response after actual COMMIT/); } finally { db.tx = originalTx; }
  const after = await snapshot(db); businessUnchanged(before, after);
  assert.equal((after.idempotency_records as unknown[]).length, (before.idempotency_records as unknown[]).length + 1);
  const recovered = await service.attempt(id, actor, key); assert.equal(recovered.state, 'rejected');
  if (recovered.state !== 'rejected') throw new Error('Expected committed terminal rejection');
  assert.deepEqual(recovered.rejection.intent, { sku: body.sku, barcode: body.barcode, options: body.options });
  await assert.rejects(() => service.update(id, { ...body, options: { 'e\u0301': 'decomposed exact', 'é': 'composed exact' }, version: 99, productVersion: 88 }, actor, key), code('VARIANT_CORRECTION_IDENTITY_CONFLICT'));
  assert.deepEqual(await service.attempt(id, otherActor, key), { state: 'unconfirmed', actorId: otherActor.id, variantId: id, idempotencyKey: key });
  assert.deepEqual(await service.attempt(id, actor, key.toUpperCase()), { state: 'unconfirmed', actorId: actor.id, variantId: id, idempotencyKey: key.toUpperCase() });
  await db.query('UPDATE users SET active=false WHERE id=$1', [actor.id]);
  await assert.rejects(() => service.attempt(id, actor, key), ForbiddenException);
}));

test('VARIANT_CORRECTION malformed oversized parent-mismatched or hash-corrupt terminal records fail closed without further writes', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(catalog, actor), other = await fixture(catalog, actor), id = product.variants[0]!.id, key = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', service = new VariantCorrectionsService(db);
  const body = correction(product, { sku: other.variants[0]!.sku });
  await assert.rejects(() => service.update(id, body, actor, key), code('VARIANT_CORRECTION_IDENTITY_CONFLICT'));
  const recovered = await service.attempt(id, actor, key); if (recovered.state !== 'rejected') throw new Error('Expected terminal rejection');
  const rejection: VariantCorrectionRejection = recovered.rejection, huge = Object.fromEntries(Array.from({ length: 5000 }, (_, n) => [String(n), 'ğ'.repeat(100)]));
  for (const malformed of [{ ...rejection, actorId: randomUUID() }, { ...rejection, productId: randomUUID() }, { ...rejection, idempotencyKey: key.toUpperCase() },
    { ...rejection, ok: true }, { ...rejection, code: 'VARIANT_CORRECTION_BUSY' }, { ...rejection, session: 'private' },
    { ...rejection, intent: { ...rejection.intent, options: huge } }, { ...rejection, intent: { ...rejection.intent, barcode: 'Coherently-Altered' } }]) {
    await db.query('UPDATE idempotency_records SET response=$3 WHERE scope=$1 AND key=$2', [scope(actor.id, id), key, JSON.stringify(malformed)]);
    const before = await snapshot(db);
    await assert.rejects(() => service.attempt(id, actor, key), code('VARIANT_CORRECTION_UNVERIFIED'));
    await assert.rejects(() => service.update(id, body, actor, key), code('VARIANT_CORRECTION_UNVERIFIED'));
    assert.deepEqual(await snapshot(db), before);
  }
  await db.query('UPDATE idempotency_records SET response=$3,request_hash=$4 WHERE scope=$1 AND key=$2', [scope(actor.id, id), key, JSON.stringify(rejection), '0'.repeat(64)]);
  const before = await snapshot(db);
  await assert.rejects(() => service.attempt(id, actor, key), code('VARIANT_CORRECTION_UNVERIFIED'));
  await assert.rejects(() => service.update(id, body, actor, key), code('IDEMPOTENCY_CONFLICT'));
  assert.deepEqual(await snapshot(db), before);
}));
