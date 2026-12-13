import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Db, type Tx } from '../src/db.js';
import { CatalogService } from '../src/catalog.js';
import { CheckoutService } from '../src/checkout.js';
import { settings } from '../src/config.js';
import type { Actor } from '../src/auth.js';

const enabled = process.env.ZENTRA_INTEGRATION_TEST === 'true';
const readModes: Array<{ isolation: string; readOnly: string }> = [];
class ProbeDb extends Db {
  override async tx<T>(fn: (client: Tx) => Promise<T>): Promise<T> {
    return super.tx(async client => {
      const result = await fn(client);
      const isolation = (await client.query('SHOW transaction_isolation')).rows[0].transaction_isolation;
      const readOnly = (await client.query('SHOW transaction_read_only')).rows[0].transaction_read_only;
      readModes.push({ isolation, readOnly });
      return result;
    });
  }
}
const db = new ProbeDb(), catalog = new CatalogService(db), checkout = new CheckoutService(db);
const actor: Actor = { id: randomUUID(), email: `checkout-summary-${randomUUID()}@example.invalid`, name: 'Checkout summary test', role: 'admin' };
let app: INestApplication | undefined, base = '';

before(async () => {
  if (!enabled) return;
  assert.match(new URL(settings.databaseUrl).pathname, /^\/zentra_test_[0-9]+$/, 'Checkout summary fixtures require the isolated acceptance database.');
  assert.match((await db.query('SELECT current_database() AS name')).rows[0].name, /^zentra_test_[0-9]+$/, 'Verify the actual connected database before any fixture write.');
  await db.query('INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,$4,$5)', [actor.id, actor.email, actor.name, 'not-a-login-hash', actor.role]);
  process.env.ZENTRA_NO_LISTEN = 'true';
  const { bootstrap } = await import('../src/main.js');
  app = await bootstrap(0); base = (await app.getUrl()) + '/api';
});
after(async () => { await app?.close(); await db.onModuleDestroy(); });

type Fixture = { id: string; variants: Array<{ id: string; sku: string; options: Record<string, string>; priceCents: number; version: number }> };
async function fixture(count = 2) {
  const suffix = randomUUID();
  const product = await catalog.create({ name: `Checkout summary ${suffix}`, brand: 'ZN', category: 'Test', modelCode: suffix, images: ['/images/velvet-emerald.jpg'],
    variants: Array.from({ length: count }, (_, index) => ({ sku: `Summary-${suffix}-${index}`, barcode: `000${suffix.replaceAll('-', '')}${index}`, options: { size: String(index + 36), color: index % 2 ? 'Mavi' : 'Siyah' }, priceCents: 12345 + 111 * index, initialStock: 6 })) }, actor, randomUUID()) as Fixture;
  await catalog.publish(product.id, { channel: 'website', publish: true }, actor, randomUUID());
  return product;
}
async function snapshot(product: Fixture, saleId: string) {
  const variants = product.variants.map(item => item.id);
  return {
    balances: (await db.query('SELECT * FROM inventory_balances WHERE variant_id=ANY($1::uuid[]) ORDER BY variant_id', [variants])).rows,
    movements: (await db.query('SELECT * FROM inventory_movements WHERE variant_id=ANY($1::uuid[]) ORDER BY id', [variants])).rows,
    sale: (await db.query('SELECT id,channel,status,total_cents,expires_at,created_at,updated_at FROM sales WHERE id=$1', [saleId])).rows,
    lines: (await db.query('SELECT * FROM sale_lines WHERE sale_id=$1 ORDER BY id', [saleId])).rows,
    reservations: (await db.query('SELECT * FROM inventory_reservations WHERE sale_id=$1 ORDER BY id', [saleId])).rows,
    operations: (await db.query('SELECT scope,key,request_hash,md5(response::text) AS response_fingerprint FROM idempotency_records WHERE scope=$1 OR (scope=$2 AND response->>\'id\'=$3) ORDER BY scope,key', [`test-payment:${saleId}`, 'checkout', saleId])).rows,
    audit: (await db.query('SELECT id,action,entity_id,md5(detail::text) AS detail_fingerprint FROM audit_logs WHERE entity_id=ANY($1::text[]) ORDER BY id', [[product.id, ...variants, saleId]])).rows,
    jobs: (await db.query('SELECT id,kind,status,target_version FROM sync_jobs WHERE product_id=$1 OR variant_id=ANY($2::uuid[]) ORDER BY id', [product.id, variants])).rows,
  };
}
function assertPrivateFieldsAbsent(value: unknown, token: string) {
  const encoded = JSON.stringify(value);
  assert.equal(encoded.includes(token), false);
  assert.doesNotMatch(encoded, /token_hash|password_hash|csrf_token|customer|address|request_hash|idempotency|reserved|allocated|suspended/);
  assert.deepEqual(Object.keys(value as object).sort(), ['id', 'status', 'totalCents', 'expiresAt', 'paymentMode', 'lines'].sort());
}
async function getSale(id: string, token: string) { return fetch(`${base}/store/checkout/${id}`, { headers: { 'X-Zentra-Checkout-Token': token } }); }

test('token GET preserves original line money after price/name/archive edits, uses one read-only snapshot and leaves every durable effect unchanged', { skip: !enabled }, async () => {
  const product = await fixture(), key = randomUUID(), items = product.variants.map((variant, index) => ({ variantId: variant.id, quantity: index + 2 }));
  const sale = await checkout.create({ items }, key);
  assert.equal('lines' in sale, false, 'Creation response and its durable replay shape remain unchanged.');
  const first = product.variants[0]!;
  await catalog.price(first.id, { priceCents: 99000, listPriceCents: 99000, version: first.version }, actor, randomUUID());
  const version = (await db.query('SELECT version FROM products WHERE id=$1', [product.id])).rows[0].version;
  await catalog.edit(product.id, { name: 'Current renamed checkout product', version }, actor, randomUUID());
  await catalog.archive(product.id, actor, randomUUID());
  const before = await snapshot(product, sale.id);
  readModes.length = 0;
  const summary = await checkout.get(sale.id.toUpperCase(), sale.token);
  assert.deepEqual(readModes, [{ isolation: 'repeatable read', readOnly: 'on' }]);
  assert.equal(summary.status, 'pending'); assert.equal(summary.totalCents, sale.totalCents); assert.equal(summary.lines.length, 2);
  for (const [index, variant] of product.variants.entries()) {
    const line = summary.lines.find(item => item.variantId === variant.id)!;
    assert.equal(line.quantity, index + 2); assert.equal(line.unitPriceCents, variant.priceCents); assert.equal(line.subtotalCents, (index + 2) * variant.priceCents);
    assert.equal(line.productName, 'Current renamed checkout product'); assert.equal(line.sku, variant.sku); assert.deepEqual(line.options, variant.options);
    assert.deepEqual(Object.keys(line).sort(), ['variantId', 'quantity', 'unitPriceCents', 'subtotalCents', 'productName', 'sku', 'options'].sort());
  }
  assert.equal(summary.lines.reduce((sum, line) => sum + line.subtotalCents, 0), sale.totalCents);
  assertPrivateFieldsAbsent(summary, sale.token);
  assert.deepEqual(await snapshot(product, sale.id), before);
  assert.deepEqual(await checkout.create({ items }, key), sale, 'Replay after archive returns its original response without repricing.');
});

test('paid and failed result reads retain the recorded cohort and never replay a payment or reserve stock', { skip: !enabled }, async () => {
  const product = await fixture(1), variant = product.variants[0]!;
  for (const outcome of ['success', 'failure'] as const) {
    const sale = await checkout.create({ items: [{ variantId: variant.id, quantity: 1 }] }, randomUUID());
    const payment = await checkout.complete(sale.id, { token: sale.token, outcome }, randomUUID());
    assert.equal('lines' in payment, false, 'Completion response remains unchanged.');
    const before = await snapshot(product, sale.id);
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await getSale(sale.id, sale.token); assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
      const summary = await response.json(); assert.equal(summary.status, outcome === 'success' ? 'paid' : 'failed');
      assert.equal(summary.lines[0].unitPriceCents, variant.priceCents); assert.equal(summary.lines[0].quantity, 1); assertPrivateFieldsAbsent(summary, sale.token);
    }
    assert.deepEqual(await snapshot(product, sale.id), before);
  }
});

test('expired and needs-review reads do not extend token lifetime policy or conceal the authoritative state', { skip: !enabled }, async () => {
  const product = await fixture(1), variant = product.variants[0]!;
  const late = await checkout.create({ items: [{ variantId: variant.id, quantity: 6 }] }, randomUUID());
  await db.query("UPDATE sales SET expires_at=now()-interval '1 minute' WHERE id=$1", [late.id]); await checkout.expireTestReservations();
  const expiredBefore = await snapshot(product, late.id), expired = await checkout.get(late.id, late.token);
  assert.equal(expired.status, 'expired'); assert.equal(expired.lines[0]!.quantity, 6); assert.deepEqual(await snapshot(product, late.id), expiredBefore);
  const current = await checkout.create({ items: [{ variantId: variant.id, quantity: 6 }] }, randomUUID());
  await checkout.complete(current.id, { token: current.token, outcome: 'success' }, randomUUID());
  await checkout.complete(late.id, { token: late.token, outcome: 'success' }, randomUUID());
  const reviewBefore = await snapshot(product, late.id), review = await checkout.get(late.id, late.token);
  assert.equal(review.status, 'needs_review'); assert.equal(review.lines[0]!.subtotalCents, 6 * variant.priceCents);
  assertPrivateFieldsAbsent(review, late.token); assert.deepEqual(await snapshot(product, late.id), reviewBefore);
});

test('public GET requires its exact sale token, rejects missing/malformed/cross-sale tokens and scopes out non-website records', { skip: !enabled }, async () => {
  const product = await fixture(1), variant = product.variants[0]!;
  const first = await checkout.create({ items: [{ variantId: variant.id, quantity: 1 }] }, randomUUID());
  const second = await checkout.create({ items: [{ variantId: variant.id, quantity: 1 }] }, randomUUID());
  const before = await snapshot(product, first.id);
  for (const token of ['', 'not-a-token', '0'.repeat(64), second.token]) {
    const response = await getSale(first.id, token); assert.equal(response.status, 404); assert.deepEqual(Object.keys(await response.json()), ['message']);
  }
  const missing = await fetch(`${base}/store/checkout/${first.id}`); assert.equal(missing.status, 404);
  const repeated = await fetch(`${base}/store/checkout/${first.id}?token=${first.token}&token=${first.token}`); assert.equal(repeated.status, 404);
  assert.equal((await getSale('not-a-uuid', first.token)).status, 400);
  assert.equal((await getSale(randomUUID(), first.token)).status, 404);
  assert.equal((await getSale(first.id.toUpperCase(), first.token)).status, 200);
  assert.deepEqual(await snapshot(product, first.id), before);
  await db.query("UPDATE sales SET channel='trendyol' WHERE id=$1", [second.id]);
  assert.equal((await getSale(second.id, second.token)).status, 404);
});

test('duplicate or inconsistent recorded monetary cohorts fail closed without returning a partial summary', { skip: !enabled }, async () => {
  const product = await fixture(1), variant = product.variants[0]!;
  const sale = await checkout.create({ items: [{ variantId: variant.id, quantity: 1 }] }, randomUUID());
  await db.query('INSERT INTO sale_lines(id,sale_id,variant_id,quantity,unit_price_cents) VALUES($1,$2,$3,1,$4)', [randomUUID(), sale.id, variant.id, variant.priceCents]);
  const before = await snapshot(product, sale.id);
  const rejected = await getSale(sale.id, sale.token); assert.equal(rejected.status, 409); assert.deepEqual(Object.keys(await rejected.json()), ['message']);
  assert.equal((await getSale(sale.id, '0'.repeat(64))).status, 404, 'Invalid token remains indistinguishable from a missing record.');
  assert.deepEqual(await snapshot(product, sale.id), before);
  const mismatched = await checkout.create({ items: [{ variantId: variant.id, quantity: 1 }] }, randomUUID());
  await db.query('UPDATE sales SET total_cents=total_cents+1 WHERE id=$1', [mismatched.id]);
  const mismatchBefore = await snapshot(product, mismatched.id); assert.equal((await getSale(mismatched.id, mismatched.token)).status, 409);
  assert.deepEqual(await snapshot(product, mismatched.id), mismatchBefore);
});

test('the server returns all thirty recorded rows and rejects a thirty-first persisted row', { skip: !enabled }, async () => {
  const product = await fixture(31), items = product.variants.slice(0, 30).map(item => ({ variantId: item.id, quantity: 1 }));
  const sale = await checkout.create({ items }, randomUUID());
  const summary = await checkout.get(sale.id, sale.token); assert.equal(summary.lines.length, 30);
  const extra = product.variants[30]!;
  await db.query('INSERT INTO sale_lines(id,sale_id,variant_id,quantity,unit_price_cents) VALUES($1,$2,$3,1,$4)', [randomUUID(), sale.id, extra.id, extra.priceCents]);
  await db.query('UPDATE sales SET total_cents=total_cents+$2 WHERE id=$1', [sale.id, extra.priceCents]);
  const before = await snapshot(product, sale.id), rejected = await getSale(sale.id, sale.token);
  assert.equal(rejected.status, 409); assert.deepEqual(Object.keys(await rejected.json()), ['message']);
  assert.deepEqual(await snapshot(product, sale.id), before);
});
