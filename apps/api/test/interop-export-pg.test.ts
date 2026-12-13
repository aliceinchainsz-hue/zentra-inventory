import 'reflect-metadata';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Db } from '../src/db.js';
import { CatalogService } from '../src/catalog.js';
import { OrderService } from '../src/orders.js';
import { InventoryService } from '../src/inventory.js';
import { apiRoot, settings } from '../src/config.js';
import { exportInterop, interopCsv } from '../src/interop-export.js';
import type { Actor } from '../src/auth.js';

const integration = process.env.ZENTRA_INTEGRATION_TEST === 'true';
const db = new Db();
const actor: Actor = { id: randomUUID(), email: 'interop-' + randomUUID() + '@example.invalid', name: 'Interop integration', role: 'admin' };
before(async () => {
  if (!integration) return;
  assert.match(new URL(settings.databaseUrl).pathname, /^\/zentra_test_/);
  await db.query('INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,$4,$5)', [actor.id, actor.email, actor.name, 'not-a-login-hash', actor.role]);
});
after(async () => db.onModuleDestroy());

test('postgres: interop export of real website and Trendyol sales is a valid zentra-interop v1 bundle', { skip: !integration }, async () => {
  const catalog = new CatalogService(db), suffix = randomUUID().slice(0, 8);
  const product = await catalog.create({ name: 'Interop tişört', brand: 'ZENTRA', category: 'Test', modelCode: 'M-' + suffix, variants: [
    { sku: 'TS-' + suffix + '-M', barcode: '000' + suffix + '1', options: { size: 'M' }, priceCents: 19990, initialStock: 10 },
    { sku: 'TS-' + suffix + '-L', barcode: '000' + suffix + '2', options: { size: 'L' }, priceCents: 24990, initialStock: 1 } ] }, actor, randomUUID()) as { variants: Array<{ id: string; sku: string; barcode: string }> };
  const m = product.variants.find(v => v.sku.endsWith('-M')), l = product.variants.find(v => v.sku.endsWith('-L'));
  // Website sale: paid with two lines.
  const web = randomUUID();
  await db.query("INSERT INTO sales(id,channel,status,total_cents) VALUES($1,'website','paid',64970)", [web]);
  await db.query('INSERT INTO sale_lines(id,sale_id,variant_id,quantity,unit_price_cents,applied_quantity) VALUES($1,$2,$3,2,19990,2),($4,$2,$5,1,24990,1)', [randomUUID(), web, m!.id, randomUUID(), l!.id]);
  // Pending and failed website sales are not exported.
  await db.query("INSERT INTO sales(id,channel,status,total_cents) VALUES($1,'website','pending',100),($2,'website','failed',100)", [randomUUID(), randomUUID()]);
  // Trendyol sale ingested through the real order service (confirmed).
  await new InventoryService(db).allocate(m!.id, { quantity: 5, reason: 'Interop allocation' }, actor, randomUUID());
  const sellerId = String(Date.now()).slice(-9);
  await new OrderService(db).ingest({ sellerId, orderNumber: 'ORD' + suffix, packageId: 'P' + suffix, status: 'Created', lastModifiedAt: 2000, orderDate: 1000, createdBy: 'order-creation', originPackageIds: [], lines: [{ lineId: 'line-1', barcode: m!.barcode, quantity: 3, status: 'Created', unitPriceCents: 21990 }] });
  // Finance accepts numeric GTIN/EAN/UPC barcodes only: give the variants synthetic EAN-13 values with a valid GS1 check digit.
  const gs1 = (body: string) => body + String((10 - [...body].reverse().reduce((sum, d, i) => sum + Number(d) * (i % 2 === 0 ? 3 : 1), 0) % 10) % 10);
  const ean = (n: number) => gs1('2' + String(Date.now()).slice(-9) + String(n).padStart(2, '0'));
  const eans = new Map<string, string>();
  for (const [i, v] of product.variants.entries()) { const code = ean(i); eans.set(v.sku, code); await db.query('UPDATE variants SET barcode=$2 WHERE id=$1', [v.id, code]); }
  const { bundle, warnings } = await exportInterop(db, null);
  assert.deepEqual(warnings, []);
  const mp = bundle.products.find(p => p.code === m!.sku); assert.ok(mp, JSON.stringify(bundle.products)); assert.equal(mp!.unit, 'adet'); assert.match(mp!.name, /^Interop tişört/u);
  const webDoc = bundle.salesDocuments.find(d => d.number === 'WEB-' + web)!;
  assert.ok(webDoc); assert.equal(webDoc.partyCode, 'WEB'); assert.equal(webDoc.lines.length, 2);
  const sale = (await db.query('SELECT s.status FROM sales s JOIN external_orders e ON e.sale_id=s.id WHERE e.order_number=$1', ['ORD' + suffix])).rows[0];
  assert.equal(sale?.status, 'confirmed');
  const tyDoc = bundle.salesDocuments.find(d => d.number === 'TY-ORD' + suffix)!;
  assert.ok(tyDoc); assert.equal(tyDoc.partyCode, 'TRENDYOL'); assert.equal(tyDoc.lines[0]!.quantity, '3.000'); assert.equal(tyDoc.lines[0]!.productCode, m!.sku);
  assert.equal(bundle.salesDocuments.length, 2, 'only finalized sales are exported');
  const financeModule = resolve(process.env.ZENTRA_FINANCE_DIR ?? resolve(apiRoot, '../../../zentra-finance'), 'src/core/interop.mjs');
  if (existsSync(financeModule)) {
    const finance = await import(pathToFileURL(financeModule).href) as { validateInteropBundle(b: unknown): unknown; bundleFromCsv(i: { productsCsv: string; salesCsv: string; source?: string }): { salesDocuments: unknown } };
    assert.deepEqual(finance.validateInteropBundle(structuredClone(bundle)), bundle);
    const csv = interopCsv(bundle);
    assert.deepEqual(finance.bundleFromCsv({ productsCsv: csv['products.csv'], salesCsv: csv['sales.csv'] }).salesDocuments, bundle.salesDocuments.map(({ partyName: _omit, ...doc }) => doc));
    assert.equal(mp!.barcode, eans.get(m!.sku), 'variant barcode reaches Finance'); assert.equal(webDoc.partyName, 'Web mağaza müşterileri');
  }
});
