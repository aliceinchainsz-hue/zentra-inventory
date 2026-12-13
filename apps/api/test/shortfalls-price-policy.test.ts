import 'reflect-metadata';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Db } from '../src/db.js';
import { CatalogService } from '../src/catalog.js';
import { InventoryService } from '../src/inventory.js';
import { OrderService } from '../src/orders.js';
import { setTrendyolPricePolicy } from '../src/trendyol-price-policy.js';
import type { Actor } from '../src/auth.js';

const enabled = process.env.ZENTRA_INTEGRATION_TEST === 'true';
const db = new Db(), stock = new InventoryService(db);
const actor: Actor = { id: randomUUID(), email: 'shortfall-' + randomUUID() + '@example.invalid', name: 'Shortfall admin', role: 'admin' };
before(async () => { if (enabled) await db.query('INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,$4,$5)', [actor.id, actor.email, actor.name, 'not-a-login-hash', actor.role]); });
after(async () => db.onModuleDestroy());
async function product(stockUnits: number, allocation = stockUnits) {
  const s = randomUUID().slice(0, 8);
  const p = await new CatalogService(db).create({ name: 'Açık ürün ' + s, brand: 'ZENTRA', category: 'Test', modelCode: 'SF-' + s, variants: [{ sku: 'SF-' + s, barcode: '000' + s, options: {}, priceCents: 10000, initialStock: stockUnits }] }, actor, randomUUID()) as { id: string; variants: Array<{ id: string; barcode: string; sku: string }> };
  const v = p.variants[0]!;
  if (allocation) await stock.allocate(v.id, { quantity: allocation, reason: 'Shortfall test allocation' }, actor, randomUUID());
  return { productId: p.id, variant: v, suffix: s };
}

test('postgres: an oversold marketplace sale appears in the shortfall list and is settled by later stock, then resolved', { skip: !enabled }, async () => {
  const { variant, suffix } = await product(2);
  await new OrderService(db).ingest({ sellerId: '7' + suffix.replace(/\D/g, '').slice(0, 5).padEnd(5, '1'), orderNumber: 'SF' + suffix, packageId: 'P' + suffix, status: 'Created', lastModifiedAt: 2000, orderDate: 1000, createdBy: 'order-creation', originPackageIds: [], lines: [{ lineId: 'l1', barcode: variant.barcode, quantity: 5, status: 'Created', unitPriceCents: 10000 }] });
  let list = (await stock.shortfalls()).filter(x => x.variantId === variant.id);
  assert.equal(list.length, 1); assert.equal(list[0]!.open, 3); assert.equal(list[0]!.balance, 0); assert.equal(list[0]!.sku, variant.sku);
  // Nothing to settle from yet.
  assert.deepEqual(await stock.settleShortfall(list[0]!.id, actor), { ok: true, settled: 0, open: 3 });
  // Stock arrives (count adjustment stands in for a goods receipt), then the shortfall is settled.
  await stock.adjust(variant.id, { delta: 4, reason: 'Tedarikçiden mal geldi.' }, actor, randomUUID());
  assert.deepEqual(await stock.settleShortfall(list[0]!.id, actor), { ok: true, settled: 3, open: 0 });
  assert.equal((await db.query('SELECT balance FROM inventory_balances WHERE variant_id=$1', [variant.id])).rows[0].balance, 1);
  const ledger = (await db.query('SELECT coalesce(sum(delta),0)::int AS n FROM inventory_movements WHERE variant_id=$1', [variant.id])).rows[0].n;
  assert.equal(ledger, 1, 'ledger sum equals the physical balance');
  list = (await stock.shortfalls()).filter(x => x.variantId === variant.id);
  assert.equal(list.length, 1, 'settled but unreviewed records stay visible until resolved');
  assert.equal(list[0]!.open, 0);
});

test('postgres: an open shortfall can only be closed by an explicit, audited write-off', { skip: !enabled }, async () => {
  const { variant } = await product(1, 0);
  const issueId = randomUUID();
  await db.query("INSERT INTO stock_issues(id,variant_id,reference,kind,detail,shortfall_quantity) VALUES($1,$2,$3,'count_shortfall','test',2)", [issueId, variant.id, 'test:' + issueId]);
  await assert.rejects(stock.resolveIssue(issueId, { reason: 'Kapatma denemesi gerekçesi.' }, actor), /SHORTFALL_OPEN|Açık stok açığı/);
  await stock.resolveIssue(issueId, { reason: 'Pazaryeri siparişi iptal edildi, açık silindi.', writeOff: true }, actor);
  const row = (await db.query('SELECT shortfall_settled,resolved_at FROM stock_issues WHERE id=$1', [issueId])).rows[0];
  assert.equal(row.shortfall_settled, 2); assert.notEqual(row.resolved_at, null);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM audit_logs WHERE action='stock.shortfall.write_off' AND entity_id=$1", [issueId])).rows[0].n, 1);
});

test('postgres: the Trendyol price policy is set directly; linking copies the website price and queues one price job', { skip: !enabled }, async () => {
  const { variant, productId } = await product(1, 0);
  await db.query('UPDATE variants SET trendyol_price_cents=12000,trendyol_list_price_cents=12000,trendyol_price_linked=false WHERE id=$1', [variant.id]);
  const unchanged = await setTrendyolPricePolicy(db, variant.id, { linked: false }, actor);
  assert.equal(unchanged.changed, false);
  const linked = await setTrendyolPricePolicy(db, variant.id, { linked: true }, actor);
  assert.equal(linked.changed, true); assert.equal(linked.trendyolPriceCents, 10000); assert.notEqual(linked.priceJobId, null);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM sync_jobs WHERE product_id=$1 AND kind='price'", [productId])).rows[0].n, 1);
  const independent = await setTrendyolPricePolicy(db, variant.id, { linked: false }, actor);
  assert.equal(independent.priceJobId, null);
  assert.equal((await db.query('SELECT trendyol_price_linked FROM variants WHERE id=$1', [variant.id])).rows[0].trendyol_price_linked, false);
  await assert.rejects(setTrendyolPricePolicy(db, variant.id, { linked: 'yes' }, actor));
});
