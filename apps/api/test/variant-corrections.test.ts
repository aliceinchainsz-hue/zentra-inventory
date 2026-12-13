import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { hash } from '../src/db.js';
import { InventoryService } from '../src/inventory.js';
import { OrderService, type NormalizedOrderPackage } from '../src/orders.js';
import { VariantCorrectionsService } from '../src/variant-corrections.js';
import { variantCorrectionIntentJson } from '../src/variant-correction-input.js';
import { enabled, isolated, user, fixture, correction, snapshot, bounded, pauseQuery, observeQuery } from './variant-correction-test-harness.js';

const code = (expected: string) => (error: unknown) => error instanceof ConflictException && (error.getResponse() as { code?: string }).code === expected;
const operationScope = (actorId: string, variantId: string) => `variant-correction:${actorId}:${variantId}`;
function pkg(barcode: string, orderNumber = randomUUID()): NormalizedOrderPackage {
  return { sellerId: 'VARIANT_CORRECTION_seller', orderNumber, packageId: randomUUID(), status: 'Awaiting', lastModifiedAt: 1000,
    orderDate: 1000, createdBy: 'order-creation', originPackageIds: [],
    lines: [{ lineId: 'line-1', barcode, quantity: 1, status: 'Awaiting', unitPriceCents: 1000 }] };
}

test('VARIANT_CORRECTION changes only exact catalog identity and two revisions, keeping UUID ledger price VAT origin and references', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const admin = await user(db), operator = await user(db, 'operator'), product = await fixture(catalog, admin), variant = product.variants[0]!, body = correction(product), key = randomUUID();
  const before = await snapshot(db), result = await new VariantCorrectionsService(db).update(variant.id.toUpperCase(), body, { ...operator, id: operator.id.toUpperCase() }, key);
  assert.equal(result.changed, true); assert.equal(result.actorId, operator.id); assert.equal(result.variantId, variant.id); assert.equal(result.productId, product.id);
  assert.equal(result.idempotencyKey, key); assert.deepEqual(result.intent, { sku: body.sku, barcode: body.barcode, options: body.options });
  assert.deepEqual(result.before, { sku: variant.sku, barcode: variant.barcode, options: variant.options, version: 1, productVersion: 1 });
  assert.deepEqual(result.after, { ...result.intent, version: 2, productVersion: 2 });
  const after = await snapshot(db);
  for (const table of Object.keys(before).filter(table => !['products', 'variants', 'audit_logs', 'idempotency_records'].includes(table))) assert.deepEqual(after[table], before[table], table);
  const stored = (await db.query('SELECT * FROM variants WHERE id=$1', [variant.id])).rows[0];
  const original = (before.variants as Record<string, unknown>[])[0]!;
  for (const field of ['id', 'product_id', 'created_at', 'price_cents', 'list_price_cents', 'vat_rate', 'origin']) assert.deepEqual(stored[field], original[field], field);
  assert.equal(stored.sku, body.sku); assert.equal(stored.barcode, body.barcode); assert.deepEqual(stored.options, body.options);
  const audits = (await db.query("SELECT * FROM audit_logs WHERE action='variant.catalog-correction'")).rows;
  assert.equal(audits.length, 1); assert.equal(audits[0].entity_id, variant.id); assert.deepEqual(audits[0].detail, { productId: product.id, before: result.before, after: result.after });
  assert.equal(JSON.stringify(audits[0].detail).includes(key), false);
}));

test('VARIANT_CORRECTION same-key concurrent replay and recovery retain original intent after later edits and first stock use', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(catalog, actor), id = product.variants[0]!.id, body = correction(product), key = randomUUID(), service = new VariantCorrectionsService(db);
  const results = await Promise.all(Array.from({ length: 4 }, () => service.update(id, body, actor, key)));
  for (const result of results) assert.deepEqual(result, results[0]);
  const first = results[0]!;
  await service.update(id, { ...body, sku: 'Later SKU', version: 2, productVersion: 2 }, actor, randomUUID());
  await new InventoryService(db).adjust(id, { delta: 2, reason: 'First stock receipt' }, actor, randomUUID());
  const before = await snapshot(db);
  assert.deepEqual(await service.update(id, { ...body, version: 99, productVersion: 88 }, actor, key), first);
  assert.deepEqual(await service.attempt(id, actor, key), { state: 'committed', actorId: actor.id, variantId: id, idempotencyKey: key, result: first });
  await assert.rejects(() => service.update(id, { ...body, sku: body.sku.trim(), version: 3, productVersion: 3 }, actor, key), code('IDEMPOTENCY_CONFLICT'));
  assert.deepEqual(await snapshot(db), before);
}));

test('VARIANT_CORRECTION exact no-op is durable only after eligibility and both review versions pass', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(catalog, actor), variant = product.variants[0]!, service = new VariantCorrectionsService(db), key = randomUUID();
  const body = correction(product, { sku: variant.sku, barcode: variant.barcode, options: { color: ' Mavi ', size: '36' } });
  const before = await snapshot(db), noop = await service.update(variant.id, body, actor, key);
  assert.equal(noop.changed, false); assert.deepEqual(noop.before, noop.after);
  const after = await snapshot(db);
  for (const table of Object.keys(before).filter(table => table !== 'idempotency_records')) assert.deepEqual(after[table], before[table], table);
  assert.deepEqual(await service.update(variant.id, { ...body, version: 22, productVersion: 55 }, actor, key), noop);
  for (const stale of [{ version: 2 }, { productVersion: 2 }]) await assert.rejects(() => service.update(variant.id, { ...body, ...stale }, actor, randomUUID()), code('VARIANT_CORRECTION_REVIEW_CHANGED'));
  await db.query('UPDATE inventory_balances SET version=2 WHERE variant_id=$1', [variant.id]);
  const used = await snapshot(db); await assert.rejects(() => service.update(variant.id, body, actor, randomUUID()), code('VARIANT_CORRECTION_INELIGIBLE')); assert.deepEqual(await snapshot(db), used);
}));

test('VARIANT_CORRECTION actor scope opaque key casing active role and unconfirmed recovery remain authoritative', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), other = await user(db, 'operator'), inactive = await user(db, 'admin', false), product = await fixture(catalog, actor), id = product.variants[0]!.id;
  const service = new VariantCorrectionsService(db), body = correction(product), key = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const first = await service.update(id, body, actor, key);
  assert.deepEqual(await service.attempt(id, other, key), { state: 'unconfirmed', actorId: other.id, variantId: id, idempotencyKey: key });
  const second = await service.update(id, { ...body, sku: 'Second', version: 2, productVersion: 2 }, actor, key.toUpperCase());
  const third = await service.update(id, { ...body, sku: 'Third', version: 3, productVersion: 3 }, other, key);
  assert.equal(first.after.version, 2); assert.equal(second.after.version, 3); assert.equal(third.after.version, 4);
  const before = await snapshot(db);
  await assert.rejects(() => service.update(id, { ...body, version: 4, productVersion: 4 }, inactive, randomUUID()), ForbiddenException);
  await assert.rejects(() => service.attempt(id, inactive, key), ForbiddenException);
  await db.query('UPDATE users SET active=false WHERE id=$1', [actor.id]);
  await assert.rejects(() => service.update(id, body, actor, key), ForbiddenException);
  await assert.rejects(() => service.attempt(id, actor, key), ForbiddenException);
  assert.deepEqual(await snapshot(db), before);
}));

test('VARIANT_CORRECTION SKU barcode and sibling options collisions preserve business data and durably reject the exact key', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(catalog, actor), other = await fixture(catalog, actor), id = product.variants[0]!.id;
  await catalog.addVariant(product.id, { sku: 'Sibling SKU', barcode: 'Sibling-Barcode', options: { size: '40' }, priceCents: 1500, version: 1 }, actor, randomUUID());
  for (const collision of [{ sku: other.variants[0]!.sku }, { barcode: other.variants[0]!.barcode }, { options: { size: '40' } }]) {
    const body = correction(product, { ...collision, productVersion: 2 }), before = await snapshot(db), key = randomUUID(), service = new VariantCorrectionsService(db);
    await assert.rejects(() => service.update(id, body, actor, key), code('VARIANT_CORRECTION_IDENTITY_CONFLICT'));
    const after = await snapshot(db);
    for (const table of Object.keys(before).filter(table => table !== 'idempotency_records')) assert.deepEqual(after[table], before[table], table);
    assert.equal((after.idempotency_records as unknown[]).length, (before.idempotency_records as unknown[]).length + 1);
    const rejection = { ok: false, actorId: actor.id, variantId: id, productId: product.id, idempotencyKey: key,
      code: 'VARIANT_CORRECTION_IDENTITY_CONFLICT', intent: { sku: body.sku, barcode: body.barcode, options: body.options } };
    assert.deepEqual(await service.attempt(id, actor, key), { state: 'rejected', actorId: actor.id, variantId: id, idempotencyKey: key, rejection });
    const stored = (await db.query('SELECT request_hash,response FROM idempotency_records WHERE scope=$1 AND key=$2', [operationScope(actor.id, id), key])).rows[0];
    assert.equal(stored.request_hash, hash(variantCorrectionIntentJson(rejection.intent))); assert.deepEqual(stored.response, rejection);
    assert.deepEqual(await snapshot(db), after);
  }
}));

test('VARIANT_CORRECTION late audit failure and exhausted parent or variant revisions have no partial effects', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(catalog, actor), id = product.variants[0]!.id, service = new VariantCorrectionsService(db);
  await db.query("CREATE FUNCTION fail_variant_correction_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='variant.catalog-correction' THEN RAISE EXCEPTION 'VARIANT_CORRECTION injected audit failure'; END IF; RETURN NEW; END; $$");
  await db.query('CREATE TRIGGER fail_variant_correction_audit BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION fail_variant_correction_audit()');
  const before = await snapshot(db); await assert.rejects(() => service.update(id, correction(product), actor, randomUUID())); assert.deepEqual(await snapshot(db), before);
  await db.query('DROP TRIGGER fail_variant_correction_audit ON audit_logs');
  for (const target of ['products', 'variants']) {
    const fresh = await fixture(catalog, actor), vid = fresh.variants[0]!.id;
    await db.query(`UPDATE ${target} SET version=2147483647 WHERE id=$1`, [target === 'products' ? fresh.id : vid]);
    const body = correction(fresh, target === 'products' ? { productVersion: 2147483647 } : { version: 2147483647 }), saved = await snapshot(db);
    await assert.rejects(() => service.update(vid, body, actor, randomUUID()), code('VARIANT_CORRECTION_LIMIT_EXCEEDED')); assert.deepEqual(await snapshot(db), saved);
    const variant = fresh.variants[0]!;
    const noop = await service.update(vid, { ...body, sku: variant.sku, barcode: variant.barcode, options: variant.options }, actor, randomUUID());
    assert.equal(noop.changed, false);
  }
}));

test('VARIANT_CORRECTION malformed ACK oversized evidence and coherent intent/hash corruption fail closed on replay and recovery', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(catalog, actor), id = product.variants[0]!.id, service = new VariantCorrectionsService(db), body = correction(product), key = randomUUID();
  const result = await service.update(id, body, actor, key), scope = operationScope(actor.id, id);
  const huge = Object.fromEntries(Array.from({ length: 5000 }, (_, n) => [String(n), 'ğ'.repeat(100)]));
  for (const malformed of [{ ...result, actorId: randomUUID() }, { ...result, productId: randomUUID() }, { ...result, after: { ...result.after, version: 99 } },
    { ...result, session: 'private' }, { ...result, intent: { ...result.intent, options: huge }, after: { ...result.after, options: huge } },
    { ...result, intent: { ...result.intent, sku: 'Coherently altered' }, after: { ...result.after, sku: 'Coherently altered' } }]) {
    await db.query('UPDATE idempotency_records SET response=$3 WHERE scope=$1 AND key=$2', [scope, key, JSON.stringify(malformed)]);
    const before = await snapshot(db);
    await assert.rejects(() => service.update(id, body, actor, key), code('VARIANT_CORRECTION_UNVERIFIED'));
    await assert.rejects(() => service.attempt(id, actor, key), code('VARIANT_CORRECTION_UNVERIFIED'));
    assert.deepEqual(await snapshot(db), before);
  }
  await db.query('UPDATE idempotency_records SET response=$3,request_hash=$4 WHERE scope=$1 AND key=$2', [scope, key, JSON.stringify(result), '0'.repeat(64)]);
  await assert.rejects(() => service.attempt(id, actor, key), code('VARIANT_CORRECTION_UNVERIFIED'));
  await assert.rejects(() => service.update(id, body, actor, key), code('IDEMPOTENCY_CONFLICT'));
  assert.notEqual(hash(variantCorrectionIntentJson(result.intent)), '0'.repeat(64));
}));

test('VARIANT_CORRECTION parent balance opening listing sales reservations and resolved issues each block even exact no-op', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), service = new VariantCorrectionsService(db);
  const cases: [string, (p: string, v: string) => Promise<unknown>][] = [
    ['active', (p) => db.query("UPDATE products SET status='active' WHERE id=$1", [p])],
    ['website', (p) => db.query('UPDATE products SET website_published=true WHERE id=$1', [p])],
    ['trendyol', (p) => db.query('UPDATE products SET trendyol_desired=true WHERE id=$1', [p])],
    ...['balance', 'reserved', 'allocated', 'safety'].map(field => [field, (_p: string, v: string) => db.query(`UPDATE inventory_balances SET ${field}=1 WHERE variant_id=$1`, [v])] as [string, (p: string, v: string) => Promise<unknown>]),
    ['suspended', (_p, v) => db.query('UPDATE inventory_balances SET suspended=true WHERE variant_id=$1', [v])],
    ['stock version', (_p, v) => db.query('UPDATE inventory_balances SET version=2 WHERE variant_id=$1', [v])],
    ['external IDs', (_p, v) => db.query('UPDATE channel_listings SET external_ids=$2 WHERE variant_id=$1', [v, '{"id":"retained"}'])],
    ['mapping', (_p, v) => db.query('UPDATE channel_listings SET mapping=$2 WHERE variant_id=$1', [v, '{"categoryId":1}'])],
    ['state', (_p, v) => db.query("UPDATE channel_listings SET observed_state='archived' WHERE variant_id=$1", [v])],
    ['quantity', (_p, v) => db.query('UPDATE channel_listings SET observed_quantity=0 WHERE variant_id=$1', [v])],
    ['price', (_p, v) => db.query('UPDATE channel_listings SET observed_price_cents=1000 WHERE variant_id=$1', [v])],
    ['verified', (_p, v) => db.query('UPDATE channel_listings SET verified_at=now() WHERE variant_id=$1', [v])],
    ['extra zero movement', (p, v) => db.query("INSERT INTO inventory_movements(id,variant_id,kind,delta,balance_after,reference,reason,actor_id) VALUES($1,$2,'opening',0,0,$3,'Extra footprint',$4)", [randomUUID(), v, `${p}:extra`, actor.id])],
    ['sale line', async (_p, v) => { const sale = randomUUID(); await db.query("INSERT INTO sales(id,channel,status) VALUES($1,'website','cancelled')", [sale]); return db.query('INSERT INTO sale_lines(id,sale_id,variant_id,quantity,unit_price_cents) VALUES($1,$2,$3,1,1000)', [randomUUID(), sale, v]); }],
    ['released reservation', async (_p, v) => { const sale = randomUUID(); await db.query("INSERT INTO sales(id,channel,status) VALUES($1,'website','cancelled')", [sale]); return db.query("INSERT INTO inventory_reservations(id,sale_id,variant_id,quantity,status,expires_at) VALUES($1,$2,$3,1,'released',now())", [randomUUID(), sale, v]); }],
    ['resolved issue', (_p, v) => db.query("INSERT INTO stock_issues(id,variant_id,reference,kind,detail,resolved_at) VALUES($1,$2,$3,'test','Retained resolved footprint',now())", [randomUUID(), v, randomUUID()])],
  ];
  for (const [name, apply] of cases) {
    const product = await fixture(catalog, actor), variant = product.variants[0]!;
    await apply(product.id, variant.id); const before = await snapshot(db);
    await assert.rejects(() => service.update(variant.id, correction(product, { sku: variant.sku, barcode: variant.barcode, options: variant.options }), actor, randomUUID()), code('VARIANT_CORRECTION_INELIGIBLE'), name);
    assert.deepEqual(await snapshot(db), before, name);
  }
}));

test('VARIANT_CORRECTION current and proposed barcode retained unlinked zero-application lines and inbox payloads at any status block', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), service = new VariantCorrectionsService(db);
  for (const which of ['current', 'proposed']) for (const source of ['external-line', 'pending', 'processed', 'quarantined', 'future-status']) {
    const product = await fixture(catalog, actor), variant = product.variants[0]!, body = correction(product), barcode = which === 'current' ? variant.barcode : body.barcode;
    if (source === 'external-line') {
      const sale = randomUUID(); await db.query("INSERT INTO sales(id,channel,status) VALUES($1,'trendyol','needs_review')", [sale]);
      await db.query("INSERT INTO external_order_lines(id,sale_id,external_line_id,variant_id,barcode,applied_quantity,status,last_package_id) VALUES($1,$2,'retained',NULL,$3,0,'Unknown','retained')", [randomUUID(), sale, barcode]);
    } else {
      await db.query('INSERT INTO integration_inbox(id,source,event_key,payload,status) VALUES($1,$2,$3,$4,$5)', [randomUUID(), 'trendyol-order:retained', randomUUID(), JSON.stringify(pkg(barcode)), source]);
    }
    const before = await snapshot(db); await assert.rejects(() => service.update(variant.id, body, actor, randomUUID()), code('VARIANT_CORRECTION_INELIGIBLE')); assert.deepEqual(await snapshot(db), before);
  }
}));

test('VARIANT_CORRECTION immutable dispatch payloads and parent send history survive terminal status and reset tokens', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), service = new VariantCorrectionsService(db);
  for (const which of ['current', 'proposed', 'parent']) for (const status of ['prepared', 'accepted', 'rejected', 'terminal']) {
    const product = await fixture(catalog, actor), variant = product.variants[0]!, body = correction(product), job = randomUUID();
    // The global barcode payload check must work even when no UUID remains on the job.
    await db.query("INSERT INTO sync_jobs(id,kind,product_id,variant_id,target_version,status,dispatch_token) VALUES($1,'publish',$2,NULL,1,'superseded',NULL)", [job, which === 'parent' ? product.id : null]);
    await db.query('INSERT INTO sync_dispatches(id,job_id,lease_token,operation,request_hash,payload,status) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [randomUUID(), job, randomUUID(), 'create', hash('test'), JSON.stringify({ items: [{ barcode: which === 'current' ? variant.barcode : which === 'proposed' ? body.barcode : 'Other' }] }), status]);
    const before = await snapshot(db); await assert.rejects(() => service.update(variant.id, body, actor, randomUUID()), code('VARIANT_CORRECTION_INELIGIBLE')); assert.deepEqual(await snapshot(db), before);
  }
  const product = await fixture(catalog, actor), job = randomUUID();
  await db.query("INSERT INTO sync_jobs(id,kind,product_id,target_version,status,dispatch_token,dispatch_payload) VALUES($1,'publish',$2,1,'succeeded',$3,$4)", [job, product.id, randomUUID(), JSON.stringify({ items: [] })]);
  await assert.rejects(() => service.update(product.variants[0]!.id, correction(product), actor, randomUUID()), code('VARIANT_CORRECTION_INELIGIBLE'));
}));

test('VARIANT_CORRECTION prepared unsent jobs remain byte-for-byte intact while the parent revision invalidates stale plans', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(catalog, actor), job = randomUUID();
  await db.query("INSERT INTO sync_jobs(id,kind,product_id,target_version,status,payload) VALUES($1,'publish',$2,1,'blocked',$3)", [job, product.id, JSON.stringify({ untouched: true })]);
  const before = (await db.query('SELECT * FROM sync_jobs WHERE id=$1', [job])).rows[0];
  const result = await new VariantCorrectionsService(db).update(product.variants[0]!.id, correction(product), actor, randomUUID());
  assert.equal(result.after.productVersion, 2); assert.deepEqual((await db.query('SELECT * FROM sync_jobs WHERE id=$1', [job])).rows[0], before);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM sync_jobs')).rows[0].n, 1);
}));

test('VARIANT_CORRECTION real paused stock owning balance returns busy promptly then stock FK references finish on the same UUID', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(catalog, actor), variant = product.variants[0]!, key = randomUUID(), body = correction(product);
  const paused = pauseQuery(db, /FROM inventory_balances b[\s\S]*FOR UPDATE OF b/i);
  const stock = new InventoryService(db).adjust(variant.id, { delta: 3, reason: 'Paused real stock adjustment' }, actor, randomUUID());
  stock.catch(() => undefined);
  try {
    await bounded(paused.seen);
    await assert.rejects(() => bounded(new VariantCorrectionsService(db).update(variant.id, body, actor, key)), code('VARIANT_CORRECTION_BUSY'));
    assert.equal((await db.query('SELECT sku,barcode,version FROM variants WHERE id=$1', [variant.id])).rows[0].version, 1);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM idempotency_records WHERE scope=$1', [operationScope(actor.id, variant.id)])).rows[0].n, 0);
    paused.release(); await bounded(stock);
    const after = (await db.query('SELECT * FROM inventory_balances WHERE variant_id=$1', [variant.id])).rows[0]; assert.equal(after.balance, 3);
    const current = (await db.query('SELECT * FROM variants WHERE id=$1', [variant.id])).rows[0]; assert.equal(current.sku, variant.sku); assert.equal(current.barcode, variant.barcode);
    await assert.rejects(() => new VariantCorrectionsService(db).update(variant.id, body, actor, key), code('VARIANT_CORRECTION_INELIGIBLE'));
  } finally { paused.restore(); await stock.catch(() => undefined); }
}));

test('VARIANT_CORRECTION winning real transaction lets subsequent stock finish against corrected same-UUID references', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(catalog, actor), id = product.variants[0]!.id, body = correction(product);
  const paused = pauseQuery(db, /FROM inventory_balances WHERE variant_id=\$1 FOR UPDATE NOWAIT/i);
  const write = new VariantCorrectionsService(db).update(id, body, actor, randomUUID()); write.catch(() => undefined);
  const observed = observeQuery(db, /FROM inventory_balances b[\s\S]*FOR UPDATE OF b/i); let stock: Promise<unknown> | undefined;
  try {
    await bounded(paused.seen); stock = new InventoryService(db).adjust(id, { delta: 2, reason: 'Stock after correction' }, actor, randomUUID()); stock.catch(() => undefined);
    await bounded(observed.seen); paused.release(); const result = await bounded(write); await bounded(stock);
    assert.equal(result.after.barcode, body.barcode);
    assert.equal((await db.query('SELECT balance FROM inventory_balances WHERE variant_id=$1', [id])).rows[0].balance, 2);
    assert.equal((await db.query("SELECT variant_id FROM inventory_movements WHERE kind='adjustment'")).rows[0].variant_id, id);
  } finally { observed.restore(); paused.restore(); await write.catch(() => undefined); await stock?.catch(() => undefined); }
}));

test('VARIANT_CORRECTION order durable INSERT wins, blocks correction, and remains authoritative while real processing is paused', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(catalog, actor), variant = product.variants[0]!, body = correction(product), orderService = new OrderService(db);
  const insert = pauseQuery(db, /^INSERT INTO integration_inbox\(/i);
  const process = pauseQuery(db, /^SELECT status FROM integration_inbox[\s\S]*FOR UPDATE/i);
  const order = orderService.ingest(pkg(variant.barcode)); order.catch(() => undefined);
  let write: Promise<unknown> | undefined; const key = randomUUID();
  const submitted = observeQuery(db, /pg_advisory_xact_lock/, args => (args[1] as unknown[])?.[0] === `catalog-barcode:${variant.barcode}`);
  try {
    await bounded(insert.seen);
    write = new VariantCorrectionsService(db).update(variant.id, body, actor, key); write.catch(() => undefined);
    await bounded(submitted.seen); insert.release(); await bounded(process.seen);
    // Process has only its inbox lock. The committed pending footprint already
    // blocks both old and proposed identity reuse, independent of sale effects.
    await assert.rejects(() => bounded(write!), code('VARIANT_CORRECTION_INELIGIBLE'));
    const inbox = (await db.query('SELECT status,payload FROM integration_inbox')).rows[0]; assert.equal(inbox.status, 'pending'); assert.equal(inbox.payload.lines[0].barcode, variant.barcode);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM idempotency_records WHERE scope=$1', [operationScope(actor.id, variant.id)])).rows[0].n, 0);
    process.release(); await bounded(order);
    assert.equal((await db.query('SELECT variant_id FROM external_order_lines')).rows[0].variant_id, variant.id);
  } finally { submitted.restore(); process.restore(); insert.restore(); await write?.catch(() => undefined); await order.catch(() => undefined); }
}));

test('VARIANT_CORRECTION wins before real order INSERT so old barcode never maps to corrected UUID and new barcode lookup is fresh', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db);
  for (const which of ['old', 'new']) {
    const product = await fixture(catalog, actor), variant = product.variants[0]!, body = correction(product);
    const paused = pauseQuery(db, /FROM inventory_balances WHERE variant_id=\$1 FOR UPDATE NOWAIT/i);
    const write = new VariantCorrectionsService(db).update(variant.id, body, actor, randomUUID()); write.catch(() => undefined);
    const barcode = which === 'old' ? variant.barcode : body.barcode;
    const submitted = observeQuery(db, /pg_advisory_xact_lock/, args => (args[1] as unknown[])?.[0] === `catalog-barcode:${barcode}`);
    let order: Promise<unknown> | undefined;
    try {
      await bounded(paused.seen); order = new OrderService(db).ingest(pkg(barcode)); order.catch(() => undefined);
      await bounded(submitted.seen);
      assert.equal((await db.query("SELECT count(*)::int AS n FROM integration_inbox WHERE payload->'lines'->0->>'barcode'=$1", [barcode])).rows[0].n, 0);
      paused.release(); await bounded(write); await bounded(order);
      const line = (await db.query('SELECT variant_id,barcode,applied_quantity FROM external_order_lines WHERE barcode=$1', [barcode])).rows[0];
      assert.equal(line.variant_id, which === 'old' ? null : variant.id); assert.equal(line.barcode, barcode); assert.equal(line.applied_quantity, 0);
      assert.equal((await db.query('SELECT barcode FROM variants WHERE id=$1', [variant.id])).rows[0].barcode, body.barcode);
    } finally { submitted.restore(); paused.restore(); await write.catch(() => undefined); await order?.catch(() => undefined); }
  }
}));

test('VARIANT_CORRECTION real order processing preserves already-linked external UUID when a legacy old barcode belongs elsewhere', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(catalog, actor), variant = product.variants[0]!, orders = new OrderService(db), first = pkg(variant.barcode);
  await orders.ingest(first);
  await db.query('UPDATE variants SET barcode=$2 WHERE id=$1', [variant.id, `Legacy-${randomUUID().slice(0, 12)}`]);
  const other = await fixture(catalog, actor); await db.query('UPDATE variants SET barcode=$2 WHERE id=$1', [other.variants[0]!.id, variant.barcode]);
  await orders.ingest({ ...first, packageId: randomUUID(), lastModifiedAt: 2000, lines: [{ ...first.lines[0]!, quantity: 2 }] });
  const linked = (await db.query('SELECT variant_id,barcode FROM external_order_lines')).rows[0]; assert.equal(linked.variant_id, variant.id); assert.equal(linked.barcode, variant.barcode);
}));

test('VARIANT_CORRECTION JSONB roundtrip preserves distinct Unicode option keys and reordered replay verifies original hash', { skip: !enabled }, async () => isolated(async (db, catalog) => {
  const actor = await user(db), product = await fixture(catalog, actor), id = product.variants[0]!.id, service = new VariantCorrectionsService(db), key = randomUUID();
  const composed = 'é', decomposed = 'e\u0301', body = correction(product, { options: { [composed]: 'composed exact', [decomposed]: 'decomposed exact' } });
  const result = await service.update(id, body, actor, key);
  const before = await snapshot(db);
  assert.deepEqual(await service.attempt(id, actor, key), { state: 'committed', actorId: actor.id, variantId: id, idempotencyKey: key, result });
  assert.deepEqual(await service.update(id, { ...body, options: { [decomposed]: 'decomposed exact', [composed]: 'composed exact' }, version: 2, productVersion: 2 }, actor, key), result);
  await assert.rejects(() => service.update(id, { ...body, options: { [composed]: 'decomposed exact', [decomposed]: 'composed exact' }, version: 2, productVersion: 2 }, actor, key), code('IDEMPOTENCY_CONFLICT'));
  assert.deepEqual(await snapshot(db), before);
}));
