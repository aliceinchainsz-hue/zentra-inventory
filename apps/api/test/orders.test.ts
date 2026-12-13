import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { normalizeTrendyolPackage, planOrderLine, OrderService } from '../src/orders.js';
import type { NormalizedOrderPackage, PriorOrderLine } from '../src/orders.js';
import { Db } from '../src/db.js';
import { CatalogService } from '../src/catalog.js';
import { InventoryService } from '../src/inventory.js';
import { settings } from '../src/config.js';
import type { Actor } from '../src/auth.js';

function packet(): NormalizedOrderPackage {
  return { sellerId: '123', orderNumber: 'order-1', packageId: 'package-1', status: 'Created', lastModifiedAt: 2000, orderDate: 1000, createdBy: 'order-creation', originPackageIds: [], lines: [{ lineId: 'line-1', barcode: '000123', quantity: 3, status: 'Created', unitPriceCents: 19900 }] };
}
const prior: PriorOrderLine = { appliedQuantity: 3, observedQuantity: 3, lastModifiedAt: 1500, status: 'Created', barcode: '000123', awaitingQuantity: 0 };

test('normalization retains only inventory fields and preserves barcode zeros', () => {
  const data = normalizeTrendyolPackage({ supplierId: 123, orderNumber: '001', shipmentPackageId: 44, status: 'Created', lastModifiedDate: 2000, orderDate: 1000, createdBy: 'order-creation', customerEmail: 'private@example.test', shipmentAddress: { address1: 'private address' }, identityNumber: 'private-id', lines: [{ lineId: 5, sellerId: 123, barcode: '000123', quantity: 2, orderLineItemStatusName: 'Created', lineUnitPrice: 199.95, customerName: 'private name' }] }, '123');
  assert.equal(data.lines[0]!.barcode, '000123');
  assert.equal(data.lines[0]!.unitPriceCents, 19995);
  assert.equal(data.packageId, '44');
  assert.doesNotMatch(JSON.stringify(data), /private|customer|address|identityNumber/);
});

test('wrong seller and unsafe numeric identifiers never become a sale identity', () => {
  assert.throws(() => normalizeTrendyolPackage({ supplierId: 999 }, '123'), /satıcı/);
  assert.throws(() => normalizeTrendyolPackage({ supplierId: 123, orderNumber: '1', shipmentPackageId: Number.MAX_SAFE_INTEGER + 1, lines: [] }, '123'));
});

test('a confirmed canonical line debits once across repeated and later package observations', () => {
  const pkg = packet();
  assert.equal(planOrderLine(pkg.lines[0]!, pkg, null).delta, 3);
  assert.equal(planOrderLine(pkg.lines[0]!, pkg, prior).delta, 0);
  assert.equal(planOrderLine({ ...pkg.lines[0]!, quantity: 5 }, pkg, prior).delta, 2);
});

test('awaiting stays within channel allocation and is never a second web reservation', () => {
  const pkg = packet(); const line = { ...pkg.lines[0]!, status: 'Awaiting' };
  assert.deepEqual(planOrderLine(line, pkg, null), { delta: 0, awaiting: 3, stale: false, review: null });
  assert.equal(planOrderLine(line, pkg, prior).awaiting, 0);
});

test('cancellation, return and reduced confirmed quantity never automatically restore stock', () => {
  const pkg = packet();
  for (const status of ['Cancelled', 'Returned', 'UnSupplied', 'UnPacked']) {
    const result = planOrderLine({ ...pkg.lines[0]!, status }, pkg, prior);
    assert.equal(result.delta, 0); assert.equal(result.review, 'cancellation_or_package_review');
  }
  const reduced = planOrderLine({ ...pkg.lines[0]!, quantity: 1 }, pkg, prior);
  assert.equal(reduced.delta, 0); assert.equal(reduced.review, 'confirmed_quantity_decreased');
});

test('split or cancellation replacement with a changed line identity requires review instead of another sale', () => {
  for (const createdBy of ['split', 'cancel', 'transfer', null]) {
    const pkg = { ...packet(), packageId: 'package-2', createdBy, originPackageIds: ['package-1'] };
    const result = planOrderLine(pkg.lines[0]!, pkg, null);
    assert.equal(result.delta, 0); assert.equal(result.review, 'package_lineage_review');
    assert.equal(planOrderLine(pkg.lines[0]!, pkg, prior).delta, 0);
  }
});

test('older events cannot regress a canonical line and conflicting same-time snapshots are quarantined', () => {
  const pkg = packet();
  const stale = planOrderLine({ ...pkg.lines[0]!, status: 'Awaiting' }, { ...pkg, lastModifiedAt: 1000 }, prior);
  assert.equal(stale.stale, true); assert.equal(stale.delta, 0); assert.equal(stale.awaiting, 0);
  const conflict = planOrderLine({ ...pkg.lines[0]!, quantity: 4 }, { ...pkg, lastModifiedAt: 1500 }, prior);
  assert.equal(conflict.review, 'conflicting_order_snapshot');
});

test('missing quantities, changed barcode and unknown statuses stop automatic inventory effects', () => {
  const pkg = packet();
  assert.equal(planOrderLine({ ...pkg.lines[0]!, quantity: null }, pkg, null).review, 'incomplete_order_line');
  assert.equal(planOrderLine({ ...pkg.lines[0]!, barcode: 'different' }, pkg, prior).review, 'order_line_identity_changed');
  assert.equal(planOrderLine({ ...pkg.lines[0]!, status: 'Verified' }, pkg, null).review, 'unrecognized_order_status');
});

const integration = process.env.ZENTRA_INTEGRATION_TEST === 'true';
const db = new Db();
const orders = new OrderService(db);
const actor: Actor = { id: randomUUID(), email: `orders-${randomUUID()}@example.invalid`, name: 'Order integration', role: 'admin' };
before(async () => {
  if (!integration) return;
  assert.match(new URL(settings.databaseUrl).pathname, /^\/zentra_test_/, 'Order tests require an isolated local test database.');
  await db.query('INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,$4,$5)', [actor.id, actor.email, actor.name, 'not-a-login-hash', actor.role]);
});
after(async () => db.onModuleDestroy());
async function orderFixture(stock = 20, allocation = 8) {
  const suffix = randomUUID();
  const product = await new CatalogService(db).create({ name: 'Order integration fixture', brand: 'ZENTRA', category: 'Test', modelCode: suffix, variants: [{ sku: suffix, barcode: `000${suffix}`, options: {}, priceCents: 19900, initialStock: stock }] }, actor, randomUUID()) as { id: string; variants: Array<{ id: string; barcode: string }> };
  const variant = product.variants[0]!;
  if (allocation) await new InventoryService(db).allocate(variant.id, { quantity: allocation, reason: 'Order integration allocation' }, actor, randomUUID());
  const pkg = { ...packet(), sellerId: suffix, orderNumber: `order-${suffix}`, packageId: `package-${suffix}`, lines: [{ ...packet().lines[0]!, barcode: variant.barcode }] };
  return { variant, pkg };
}
async function balanceOf(id: string) { return (await db.query('SELECT * FROM inventory_balances WHERE variant_id=$1', [id])).rows[0]; }

test('postgres: concurrent duplicate deliveries debit B and A exactly once; stale updates do not add a web hold', { skip: !integration }, async () => {
  const { variant, pkg } = await orderFixture();
  await Promise.all(Array.from({ length: 12 }, () => orders.ingest(pkg)));
  let balance = await balanceOf(variant.id);
  assert.equal(balance.balance, 17); assert.equal(balance.allocated, 5); assert.equal(balance.reserved, 0);
  const movements = (await db.query("SELECT count(*)::int n FROM inventory_movements WHERE variant_id=$1 AND kind='trendyol_sale'", [variant.id])).rows[0].n;
  assert.equal(movements, 1);
  await orders.ingest({ ...pkg, lastModifiedAt: 1000, lines: [{ ...pkg.lines[0]!, status: 'Awaiting' }] });
  balance = await balanceOf(variant.id);
  assert.equal(balance.balance, 17); assert.equal(balance.allocated, 5); assert.equal(balance.reserved, 0);
});

test('postgres: awaiting uses allocation; a confirmed sale consumes it; cancellation never automatically restocks', { skip: !integration }, async () => {
  const { variant, pkg } = await orderFixture();
  await orders.ingest({ ...pkg, lastModifiedAt: 1500, lines: [{ ...pkg.lines[0]!, status: 'Awaiting' }] });
  let balance = await balanceOf(variant.id);
  assert.equal(balance.balance, 20); assert.equal(balance.allocated, 8); assert.equal(balance.reserved, 0);
  await orders.ingest(pkg);
  await orders.ingest({ ...pkg, lastModifiedAt: 3000, lines: [{ ...pkg.lines[0]!, status: 'Cancelled' }] });
  balance = await balanceOf(variant.id);
  assert.equal(balance.balance, 17); assert.equal(balance.allocated, 5); assert.equal(balance.reserved, 0); assert.equal(balance.suspended, true);
});

test('postgres: split with a changed line ID is quarantined without a second stock debit', { skip: !integration }, async () => {
  const { variant, pkg } = await orderFixture();
  await orders.ingest(pkg);
  const result = await orders.ingest({ ...pkg, packageId: 'replacement', lastModifiedAt: 3000, createdBy: 'split', originPackageIds: [pkg.packageId], lines: [{ ...pkg.lines[0]!, lineId: 'changed-line-id' }] });
  assert.equal(result.status, 'quarantined');
  const balance = await balanceOf(variant.id);
  assert.equal(balance.balance, 17); assert.equal(balance.allocated, 5); assert.equal(balance.suspended, true);
});

test('postgres: an external sale larger than allocation is preserved as an explicit stock shortage', { skip: !integration }, async () => {
  const { variant, pkg } = await orderFixture(2, 2);
  const result = await orders.ingest({ ...pkg, lines: [{ ...pkg.lines[0]!, quantity: 5 }] });
  assert.equal(result.status, 'quarantined');
  const balance = await balanceOf(variant.id);
  // INV-002: physical balance stops at zero; the missing 3 units are an open shortfall.
  assert.equal(balance.balance, 0); assert.equal(balance.allocated, 0); assert.equal(balance.suspended, true);
  assert.equal((await db.query('SELECT applied_quantity FROM external_order_lines WHERE variant_id=$1', [variant.id])).rows[0].applied_quantity, 5);
  const open = async () => (await db.query("SELECT shortfall_quantity FROM stock_issues WHERE variant_id=$1 AND kind='trendyol_sale_stock_shortfall' AND resolved_at IS NULL", [variant.id])).rows.map(row => row.shortfall_quantity);
  assert.deepEqual(await open(), [3]);
  // A later confirmed increase of the same line adds to the same open record, never below zero.
  await orders.ingest({ ...pkg, lastModifiedAt: 3000, lines: [{ ...pkg.lines[0]!, quantity: 7 }] });
  assert.equal((await balanceOf(variant.id)).balance, 0);
  assert.deepEqual(await open(), [5]);
  // Replaying the same observation is idempotent.
  await orders.ingest({ ...pkg, lastModifiedAt: 3000, lines: [{ ...pkg.lines[0]!, quantity: 7 }] });
  assert.deepEqual(await open(), [5]);
  const ledger = (await db.query("SELECT coalesce(sum(delta),0)::int AS n FROM inventory_movements WHERE variant_id=$1", [variant.id])).rows[0].n;
  assert.equal(ledger, 0, 'ledger sum equals the physical balance');
});

test('postgres: unknown barcode and pre-baseline sales remain durable review records', { skip: !integration }, async () => {
  const { variant, pkg } = await orderFixture();
  const unknown = await orders.ingest({ ...pkg, orderNumber: 'unknown-order', lines: [{ ...pkg.lines[0]!, barcode: 'unknown-barcode' }] });
  assert.equal(unknown.status, 'quarantined');
  await db.query('INSERT INTO system_state(key,value) VALUES($1,$2)', [`trendyol_order_cutover:${pkg.sellerId}`, '1500']);
  const covered = await orders.ingest(pkg);
  assert.equal(covered.status, 'quarantined');
  assert.equal((await balanceOf(variant.id)).balance, 20);
  assert.equal((await db.query('SELECT status FROM integration_inbox WHERE id=$1', [unknown.id])).rows[0].status, 'quarantined');
});
