import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Db } from './db.js';
import { apiRoot, settings } from './config.js';
import { CatalogService } from './catalog.js';
import { InventoryService } from './inventory.js';
import { CheckoutService } from './checkout.js';
import { GoodsReceiptsService } from './goods-receipts.js';
import { ReceiptHistoryService } from './receipt-history.js';
import { PriceUpdatesService } from './price-updates.js';
import { ProductEditsService } from './product-edits.js';
import type { Actor } from './auth.js';
import { validateLocalDatabaseUrl } from './test-environment.js';
import { BACKUP_TABLES, BACKUP_INPUT_PINS, TABLE_NAMES_SQL, SCHEMA_ROWS_SQL, UUID, canonicalJson, capsuleProjection, databaseSnapshot, proof, requestProjection, sha256, tableRowsSql, restoredSystemStateRows, type BackupCapsule } from './backup-proof.js';

// Seed only the fresh DB created by the guarded parent and the official migrator.
const runId = process.env.ZENTRA_BACKUP_RUN_ID ?? '', sourceDigest = process.env.ZENTRA_BACKUP_EXPECTED_SOURCE_DIGEST ?? '';
proof(UUID.test(runId) && runId === runId.toLowerCase(), 'INVALID_RUN_ID');
const repoRoot = resolve(apiRoot, '../..'), context = resolve(repoRoot, '.local/backup-current-source', runId);
proof(process.env.ZENTRA_BACKUP_CONTEXT === context, 'INVALID_CONTEXT');
for (const file of [repoRoot, resolve(repoRoot, '.local'), resolve(repoRoot, '.local/backup-current-source'), context, resolve(context, 'request.json')]) proof(!(await lstat(file)).isSymbolicLink() && await realpath(file) === file, 'LINKED_CONTEXT');
const requestBytes = await readFile(resolve(context, 'request.json'));
proof(requestBytes.length <= 4096, 'INVALID_REQUEST');
const request = requestProjection(JSON.parse(requestBytes.toString('utf8')));
proof(request.runId === runId && request.sourceDigest === sourceDigest, 'REQUEST_SCOPE_CHANGED');
validateLocalDatabaseUrl(settings.databaseUrl, request.fixtureDatabase);
proof(settings.paymentMode === 'test' && !settings.production && process.env.TRENDYOL_WRITES_ENABLED === 'false' && process.env.TRENDYOL_ORDER_INGEST_ENABLED === 'false', 'UNSAFE_ENVIRONMENT');
for (const [file, digest] of Object.entries(BACKUP_INPUT_PINS)) proof(sha256(await readFile(resolve(repoRoot, file))) === digest, 'SOURCE_INPUT_CHANGED');
const db = new Db();
try {
  const identity = (await db.query('SELECT current_database() AS name,current_user AS owner')).rows[0];
  proof(identity.name === request.fixtureDatabase && identity.owner === 'zentra', 'DATABASE_IDENTITY_CHANGED');
  proof(canonicalJson((await db.query(TABLE_NAMES_SQL)).rows.map(row => row.name)) === canonicalJson(BACKUP_TABLES), 'TABLE_SET_CHANGED');
  const migrations = (await db.query('SELECT name,checksum FROM schema_migrations ORDER BY name')).rows;
  proof(canonicalJson(migrations) === canonicalJson(Object.entries(BACKUP_INPUT_PINS).filter(([file]) => file.startsWith('apps/api/migrations/')).map(([file, checksum]) => ({ name: file.split('/').at(-1), checksum }))), 'MIGRATION_RECORD_CHANGED');
  for (const table of BACKUP_TABLES) if (table !== 'schema_migrations' && table !== 'system_state') proof((await db.query(`SELECT count(*)::int AS n FROM public."${table}"`)).rows[0].n === 0, 'FIXTURE_NOT_EMPTY');
  proof(canonicalJson((await db.query('SELECT key,value FROM system_state ORDER BY key')).rows) === canonicalJson([{ key: 'recovery_mode', value: false }, { key: 'worker_heartbeat', value: null }]), 'FIXTURE_NOT_EMPTY');
  const actor: Actor & { role: 'admin' } = { id: randomUUID(), email: 'restore@example.invalid', name: 'Restore fixture', role: 'admin' };
  await db.query('INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,$4,$5)', [actor.id, actor.email, actor.name, 'not-a-login-hash', actor.role]);
  await db.query("INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [randomUUID(), actor.id, randomUUID()]);
  const catalog = new CatalogService(db), inventory = new InventoryService(db), checkout = new CheckoutService(db), receipts = new GoodsReceiptsService(db);
  const p = await catalog.create({ name: 'Restore test', brand: 'TEST', category: 'TEST', modelCode: 'RESTORE', variants: [
    { sku: 'RESTORE-S', barcode: '000RESTORE', options: { Beden: 'S' }, priceCents: 1550, initialStock: 20 },
    { sku: 'RESTORE-M', barcode: '000RESTORE-M', options: { Beden: 'M' }, priceCents: 1650, initialStock: 5 },
    { sku: 'RESTORE-L', barcode: '000RESTORE-L', options: { Beden: 'L' }, priceCents: 1850, initialStock: 6 },
  ] }, actor, randomUUID());
  const productId = p.id as string, variants = p.variants as { id: string; sku: string }[];
  const variant = variants.find(item => item.sku === 'RESTORE-S')!.id;
  const receiptVariantIds = ['RESTORE-M', 'RESTORE-L'].map(sku => variants.find(item => item.sku === sku)!.id);
  await catalog.publish(productId, { channel: 'website', publish: true }, actor, randomUUID());
  await inventory.allocate(variant, { quantity: 8, reason: 'Recovery fixture allocation' }, actor, randomUUID());
  const safetyKey = randomUUID();
  await inventory.safety(variant, { quantity: 2, reason: 'Recovery fixture safety' }, actor, safetyKey);
  const sale = await checkout.create({ items: [{ variantId: variant, quantity: 3 }] }, randomUUID());
  await checkout.complete(sale.id, { token: sale.token, outcome: 'success' }, randomUUID());
  await checkout.create({ items: [{ variantId: variant, quantity: 2 }] }, randomUUID());
  const receiptKey = randomUUID(), receiptLines = [];
  for (const [index, id] of receiptVariantIds.entries()) {
    const { item } = await receipts.lookup({ kind: 'id', value: id }, actor);
    receiptLines.push({ variantId: id, quantity: index + 2, inventoryVersion: item.inventoryVersion, reviewToken: item.reviewToken });
  }
  const receipt = await receipts.receive({ reason: 'Recovery fixture +2/+3', lines: receiptLines }, actor, receiptKey);
  // Record existing pending jobs only in this isolated DB. No worker/provider.
  await catalog.publish(productId, { channel: 'trendyol', publish: true }, actor, randomUUID());
  const priceVariant = receiptVariantIds[0], priceKey = randomUUID();
  const priceVersion = (await db.query('SELECT version FROM variants WHERE id=$1', [priceVariant])).rows[0].version;
  const price = await catalog.price(priceVariant, { priceCents: 1750, listPriceCents: 1850, version: priceVersion }, actor, priceKey);
  const metadataKey = randomUUID();
  let productVersion = (await db.query('SELECT version FROM products WHERE id=$1', [productId])).rows[0].version;
  const metadata = await catalog.edit(productId, { name: 'Restore original edit', description: 'Original committed metadata', images: ['https://example.invalid/restore-a.jpg', 'https://example.invalid/restore-b.jpg'], version: productVersion }, actor, metadataKey);
  productVersion = (await db.query('SELECT version FROM products WHERE id=$1', [productId])).rows[0].version;
  await catalog.edit(productId, { name: 'Restore later edit', description: 'Later current metadata', images: ['https://example.invalid/restore-b.jpg', 'https://example.invalid/restore-a.jpg'], version: productVersion }, actor, randomUUID());
  const originalReceipt = await new ReceiptHistoryService(db).history(receipt.receiptId, actor);
  const originalPrice = await new PriceUpdatesService(db).attempt(priceVariant, actor, priceKey);
  const originalMetadata = await new ProductEditsService(db).attempt(productId, actor, metadataKey);
  proof(originalPrice.state === 'committed' && canonicalJson(originalPrice.result) === canonicalJson(price), 'PRICE_REFERENCE_CHANGED');
  proof(originalMetadata.state === 'committed' && canonicalJson(originalMetadata.result) === canonicalJson(metadata), 'METADATA_REFERENCE_CHANGED');
  const currentProduct = (await db.query('SELECT name,version FROM products WHERE id=$1', [productId])).rows[0];
  proof(currentProduct.name === 'Restore later edit' && currentProduct.version === metadata.afterVersion + 1 && originalReceipt.item.lines.every(line => line.productName === 'Restore test'), 'ORIGINAL_HISTORY_NOT_DISTINCT');
  const originalCheckout = await checkout.get(sale.id, sale.token);
  proof(originalCheckout.status === 'paid' && originalCheckout.lines.length === 1 && originalCheckout.lines[0].quantity === 3 && originalCheckout.lines[0].unitPriceCents === 1550, 'CHECKOUT_REFERENCE_CHANGED');
  const [original, restoredExpected, restoreFacts] = await db.tx(async c => {
    await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'); await c.query("SET LOCAL TIME ZONE 'UTC'");
    const schema = (await c.query(SCHEMA_ROWS_SQL)).rows.map(row => row.row as string);
    const normal: Record<string, string[]> = {}, restored: Record<string, string[]> = {};
    for (const table of BACKUP_TABLES) {
      normal[table] = (await c.query(tableRowsSql(table))).rows.map(row => row.row as string);
      restored[table] = table === 'sessions' ? [] : table === 'system_state' ? restoredSystemStateRows(normal[table]) : normal[table];
    }
    const balance = (await c.query('SELECT * FROM inventory_balances WHERE variant_id=$1', [variant])).rows;
    assert.equal(balance.length, 1); assert.equal(balance[0].balance, 17); assert.equal(balance[0].reserved, 2); assert.equal(balance[0].allocated, 8); assert.equal(balance[0].safety, 2);
    return [databaseSnapshot(request.fixtureDatabase, normal, schema), databaseSnapshot(request.fixtureDatabase, restored, schema), { systemStateRows: normal.system_state }] as const;
  });
  const capsule: BackupCapsule = { ...request, actor, productId, primaryVariantId: variant, receiptVariantIds, safetyKey, safety: 2,
    receipt: { id: receipt.receiptId, key: receiptKey, expected: originalReceipt }, price: { variantId: priceVariant, key: priceKey, expected: originalPrice },
    metadata: { productId, key: metadataKey, expected: originalMetadata }, checkout: { id: sale.id, token: sale.token, expected: originalCheckout }, original, restoredExpected, restoreFacts };
  capsuleProjection(capsule, request);
  await writeFile(resolve(context, 'capsule.json'), JSON.stringify(capsule), { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ fixtureReady: true, runId, sourceDigest, tableCount: BACKUP_TABLES.length, originalSha256: original.sha256, expectedRestoredSha256: restoredExpected.sha256 }));
} finally { await db.onModuleDestroy(); }
