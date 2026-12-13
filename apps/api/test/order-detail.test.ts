import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Db, hash } from '../src/db.js';
import { CatalogService } from '../src/catalog.js';
import { CheckoutService } from '../src/checkout.js';
import { InventoryService } from '../src/inventory.js';
import { OrderService, type NormalizedOrderPackage } from '../src/orders.js';
import { settings } from '../src/config.js';
import type { Actor } from '../src/auth.js';

const enabled = process.env.ZENTRA_INTEGRATION_TEST === 'true';
const db = new Db(), catalog = new CatalogService(db), stock = new InventoryService(db), checkout = new CheckoutService(db), orders = new OrderService(db);
const actor: Actor = { id: randomUUID(), email: `order-detail-${randomUUID()}@example.invalid`, name: 'Order detail integration', role: 'admin' };
const operator: Actor = { id: randomUUID(), email: `order-detail-operator-${randomUUID()}@example.invalid`, name: 'Order detail operator', role: 'operator' };
const sessionToken = randomBytes(32).toString('hex'), csrfToken = randomBytes(32).toString('hex');
let app: INestApplication | undefined, base = '';

before(async () => {
  if (!enabled) return;
  assert.match(new URL(settings.databaseUrl).pathname, /^\/zentra_test_[0-9]+$/, 'Order detail tests require the isolated acceptance database.');
  const database = (await db.query('SELECT current_database() AS name')).rows[0].name;
  assert.match(database, /^zentra_test_[0-9]+$/, 'The connected database must be isolated before fixtures are written.');
  for (const user of [actor, operator]) {
    await db.query('INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,$4,$5)', [user.id, user.email, user.name, 'not-a-login-hash', user.role]);
  }
  await db.query("INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [hash(sessionToken), operator.id, csrfToken]);
  process.env.ZENTRA_NO_LISTEN = 'true';
  const { bootstrap } = await import('../src/main.js');
  app = await bootstrap(0); base = (await app.getUrl()) + '/api';
});
after(async () => { await app?.close(); await db.onModuleDestroy(); });

type Fixture = { id: string; variants: Array<{ id: string; sku: string; barcode: string; options: Record<string, string>; priceCents: number; version: number }> };
async function fixture(quantities: number[]) {
  const suffix = randomUUID();
  const product = await catalog.create({
    name: `Order detail fixture ${suffix}`, brand: 'ZENTRA', category: 'Test', modelCode: suffix, images: ['/images/velvet-emerald.jpg'],
    variants: quantities.map((quantity, index) => ({ sku: `SKU-${suffix}-${index}`, barcode: `000AbC${suffix.replaceAll('-', '')}${index}`, options: { size: String(36 + 2 * index), color: index ? 'Mavi' : 'Siyah' }, priceCents: 12345 + 11111 * index, initialStock: quantity })),
  }, actor, randomUUID()) as Fixture;
  await catalog.publish(product.id, { channel: 'website', publish: true }, actor, randomUUID());
  return product;
}
async function snapshot(product: Fixture) {
  const ids = product.variants.map(variant => variant.id);
  return {
    balances: (await db.query('SELECT * FROM inventory_balances WHERE variant_id=ANY($1::uuid[]) ORDER BY variant_id', [ids])).rows,
    movements: (await db.query('SELECT * FROM inventory_movements WHERE variant_id=ANY($1::uuid[]) ORDER BY id', [ids])).rows,
    audit: (await db.query('SELECT * FROM audit_logs WHERE entity_id=ANY($1::text[]) ORDER BY id', [[product.id, ...ids]])).rows,
  };
}
function assertPrivateFieldsAbsent(value: unknown, paymentToken?: string) {
  const text = JSON.stringify(value);
  assert.doesNotMatch(text, /token_hash|password_hash|csrf_token|customer|address|identityNumber/i);
  for (const secret of [sessionToken, hash(sessionToken), csrfToken, ...(paymentToken ? [paymentToken, hash(paymentToken)] : [])]) {
    assert.equal(text.includes(secret), false, 'Read DTO must not expose checkout or staff session secrets.');
  }
}

test('sale detail preserves website quantities and recorded prices across catalogue edits, then reads consumed stock without side effects', { skip: !enabled }, async () => {
  const product = await fixture([6, 8]);
  const sale = await checkout.create({ items: product.variants.map((variant, index) => ({ variantId: variant.id, quantity: 2 + index })) }, randomUUID());
  await catalog.price(product.variants[0]!.id, { priceCents: 99000, listPriceCents: 99000, version: product.variants[0]!.version }, actor, randomUUID());
  // An unrelated adjustment can use the same opaque operation UUID as the sale ID.
  await stock.adjust(product.variants[0]!.id, { delta: 1, reason: 'Unrelated counted stock increase' }, actor, sale.id);
  const beforeRead = await snapshot(product);
  const pending = await orders.detail(sale.id.toUpperCase());
  assert.equal(pending.id, sale.id); assert.equal(pending.status, 'pending'); assert.equal(pending.totalCents, sale.totalCents);
  assert.equal(pending.lines.length, 2); assert.equal(pending.movements.length, 2);
  assert.ok(pending.movements.every(movement => movement.kind === 'web_reserve' && movement.reference === sale.id));
  for (const [index, variant] of product.variants.entries()) {
    const line = pending.lines.find(line => line.variantId === variant.id)!;
    assert.equal(line.quantity, 2 + index); assert.equal(line.unitPriceCents, variant.priceCents); assert.equal(line.appliedQuantity, 0);
    assert.equal(line.sku, variant.sku); assert.equal(line.barcode, variant.barcode); assert.deepEqual(line.options, variant.options);
    assert.equal(line.reservation?.status, 'active'); assert.equal(line.reservation?.quantity, 2 + index);
    assert.equal(new Date(line.reservation!.expiresAt).toISOString(), sale.expiresAt);
  }
  assertPrivateFieldsAbsent(pending, sale.token);
  assert.deepEqual(await snapshot(product), beforeRead);
  await checkout.complete(sale.id, { token: sale.token, outcome: 'success' }, randomUUID());
  const paidBeforeRead = await snapshot(product), paid = await orders.detail(sale.id);
  assert.equal(paid.status, 'paid'); assert.equal(paid.movements.length, 4);
  assert.equal(paid.movements.filter(movement => movement.kind === 'website_sale').length, 2);
  assert.ok(paid.lines.every(line => line.appliedQuantity === line.quantity && line.reservation?.status === 'consumed'));
  assert.deepEqual(paid.lines.map(line => line.unitPriceCents), pending.lines.map(line => line.unitPriceCents));
  assertPrivateFieldsAbsent(paid, sale.token);
  assert.deepEqual(await snapshot(product), paidBeforeRead);
});

test('failed and expired sales show the persisted release states and only their own reservation movements', { skip: !enabled }, async () => {
  const product = await fixture([6]), variant = product.variants[0]!;
  const failedSale = await checkout.create({ items: [{ variantId: variant.id, quantity: 1 }] }, randomUUID());
  await checkout.complete(failedSale.id, { token: failedSale.token, outcome: 'failure' }, randomUUID());
  const expiredSale = await checkout.create({ items: [{ variantId: variant.id, quantity: 2 }] }, randomUUID());
  await db.query("UPDATE sales SET expires_at=now()-interval '1 minute' WHERE id=$1", [expiredSale.id]);
  await checkout.expireTestReservations();
  const beforeRead = await snapshot(product);
  const failed = await orders.detail(failedSale.id), expired = await orders.detail(expiredSale.id);
  assert.equal(failed.status, 'failed'); assert.equal(expired.status, 'expired');
  for (const detail of [failed, expired]) {
    assert.equal(detail.lines[0]!.reservation?.status, 'released'); assert.equal(detail.lines[0]!.appliedQuantity, 0);
    assert.equal(detail.movements.length, 2); assert.ok(detail.movements.every(movement => movement.reference === detail.id));
  }
  assert.deepEqual(failed.movements.map(movement => movement.kind).sort(), ['web_release', 'web_reserve']);
  assert.deepEqual(expired.movements.map(movement => movement.kind).sort(), ['web_expire', 'web_reserve']);
  assert.ok(new Date(expired.expiresAt).getTime() < Date.now());
  assert.equal(failed.lines[0]!.reservation?.quantity, 1); assert.equal(expired.lines[0]!.reservation?.quantity, 2);
  assertPrivateFieldsAbsent(failed, failedSale.token); assertPrivateFieldsAbsent(expired, expiredSale.token);
  assert.deepEqual(await snapshot(product), beforeRead);
});

test('provider detail shows observed, applied and awaiting facts, keeps unknown values and correlates only canonical order-line debits', { skip: !enabled }, async () => {
  const product = await fixture([20, 20]), [confirmedVariant, awaitingVariant] = product.variants;
  for (const variant of product.variants) await stock.allocate(variant.id, { quantity: 8, reason: 'Order detail provider capacity' }, actor, randomUUID());
  const suffix = randomUUID();
  const packet: NormalizedOrderPackage = {
    sellerId: `seller-${suffix}`, orderNumber: `order-${suffix}`, packageId: `package-${suffix}`, status: 'Created', lastModifiedAt: 2000, orderDate: 1000, createdBy: 'order-creation', originPackageIds: [],
    lines: [
      { lineId: 'confirmed-line', barcode: confirmedVariant!.barcode, quantity: 3, status: 'Created', unitPriceCents: 19900 },
      { lineId: 'awaiting-line', barcode: awaitingVariant!.barcode, quantity: 2, status: 'Awaiting', unitPriceCents: null },
      { lineId: 'unknown-line', barcode: `missing-${suffix}`, quantity: null, status: 'Unknown', unitPriceCents: null },
    ],
  };
  await orders.ingest(packet);
  await orders.ingest({ ...packet, orderNumber: `other-${suffix}`, packageId: `other-package-${suffix}`, lines: [{ ...packet.lines[0]!, quantity: 1 }] });
  const saleId = (await db.query('SELECT sale_id FROM external_orders WHERE seller_id=$1 AND order_number=$2', [packet.sellerId, packet.orderNumber])).rows[0].sale_id;
  const beforeRead = await snapshot(product), detail = await orders.detail(saleId);
  assert.equal(detail.channel, 'trendyol'); assert.equal(detail.orderNumber, packet.orderNumber); assert.equal(detail.status, 'needs_review'); assert.equal(detail.totalCents, null);
  assert.equal(detail.lines.length, 3);
  const confirmed = detail.lines.find(line => line.externalLineId === 'confirmed-line')!, awaiting = detail.lines.find(line => line.externalLineId === 'awaiting-line')!, unknown = detail.lines.find(line => line.externalLineId === 'unknown-line')!;
  assert.equal(confirmed.quantity, 3); assert.equal(confirmed.appliedQuantity, 3); assert.equal(confirmed.unitPriceCents, 19900); assert.equal(confirmed.barcode, confirmedVariant!.barcode);
  assert.equal(awaiting.quantity, 2); assert.equal(awaiting.appliedQuantity, 0); assert.equal(awaiting.awaitingQuantity, 2); assert.equal(awaiting.unitPriceCents, null);
  assert.equal(unknown.variantId, null); assert.equal(unknown.productName, null); assert.equal(unknown.sku, null); assert.equal(unknown.quantity, null); assert.equal(unknown.unitPriceCents, null); assert.deepEqual(unknown.options, {});
  assert.ok(detail.lines.every(line => line.reservation === null));
  assert.equal(detail.movements.length, 1); assert.equal(detail.movements[0]!.kind, 'trendyol_sale'); assert.equal(detail.movements[0]!.delta, -3);
  assert.equal(detail.movements[0]!.reference, `${hash(JSON.stringify([packet.sellerId, packet.orderNumber, 'confirmed-line']))}:3`);
  assertPrivateFieldsAbsent(detail); assert.deepEqual(await snapshot(product), beforeRead);
});

test('authenticated order detail allows operators without mutation CSRF and returns safe malformed or missing ID errors', { skip: !enabled }, async () => {
  const product = await fixture([2]), sale = await checkout.create({ items: [{ variantId: product.variants[0]!.id, quantity: 1 }] }, randomUUID());
  const headers = { Cookie: `zn_session=${sessionToken}` };
  assert.equal((await fetch(`${base}/orders/${sale.id}`)).status, 401);
  assert.equal((await fetch(`${base}/orders/not-a-uuid`)).status, 401);
  assert.equal((await fetch(`${base}/orders/${sale.id}`, { headers: { Cookie: 'zn_session=invalid' } })).status, 401);
  const response = await fetch(`${base}/orders/${sale.id.toUpperCase()}`, { headers });
  assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
  const detail = await response.json(); assert.equal(detail.id, sale.id); assert.equal(detail.lines[0].quantity, 1); assertPrivateFieldsAbsent(detail, sale.token);
  const malformed = await fetch(`${base}/orders/not-a-uuid`, { headers }); assert.equal(malformed.status, 400);
  const missing = await fetch(`${base}/orders/${randomUUID()}`, { headers }); assert.equal(missing.status, 404);
  assert.deepEqual(Object.keys(await malformed.json()), ['message']); assert.deepEqual(Object.keys(await missing.json()), ['message']);
});
