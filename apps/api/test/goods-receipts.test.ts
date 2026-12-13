import { testDatabasePort } from './integration-test-port.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import pg from 'pg';
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { Db, hash, type Tx } from '../src/db.js';
import { settings } from '../src/config.js';
import type { Actor } from '../src/auth.js';
import { issue, lockBalance, movement } from '../src/inventory.js';
import { GoodsReceiptsService } from '../src/goods-receipts.js';
import { ReceiptHistoryService } from '../src/receipt-history.js';
import type { ReceiptInput } from '../src/goods-receipt-input.js';

const enabled = process.env.ZENTRA_INTEGRATION_TEST === 'true';
const changed = (error: unknown) => error instanceof ConflictException && (error.getResponse() as { code?: string }).code === 'RECEIPT_REVIEW_CHANGED';
const idempotencyConflict = (error: unknown) => error instanceof ConflictException && (error.getResponse() as { code?: string }).code === 'IDEMPOTENCY_CONFLICT';
const limitExceeded = (error: unknown) => error instanceof ConflictException && (error.getResponse() as { code?: string }).code === 'RECEIPT_LIMIT_EXCEEDED';

async function assertTestDatabase(db: Pick<Db, 'query'>) {
  assert.match(new URL(settings.databaseUrl).pathname, /^\/zentra_test_[0-9]+$/);
  const current = (await db.query('SELECT current_database() AS name,host(inet_server_addr()) AS host,inet_server_port() AS port')).rows[0];
  assert.match(current.name, /^zentra_test_[0-9]+$/);
  assert.equal(current.host, '127.0.0.1'); assert.equal(current.port, testDatabasePort());
}
async function isolated(run: (db: Db, receipts: GoodsReceiptsService) => Promise<void>) {
  assert.match(new URL(settings.databaseUrl).pathname, /^\/zentra_test_[0-9]+$/);
  const schema = `zn_receipt_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: settings.databaseUrl });
  let db: Db | undefined, created = false;
  try {
    await assertTestDatabase({ query: admin.query.bind(admin) } as Pick<Db, 'query'>);
    await admin.query(`CREATE SCHEMA ${schema}`); created = true;
    db = Object.create(Db.prototype) as Db;
    Object.defineProperty(db, 'pool', { value: new pg.Pool({ connectionString: settings.databaseUrl, max: 8, options: `-c search_path=${schema}` }) });
    const migrations = new URL('../migrations/', import.meta.url);
    for (const name of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) await db.query(await readFile(new URL(name, migrations), 'utf8'));
    await run(db, new GoodsReceiptsService(db));
  } finally {
    try { await db?.onModuleDestroy(); } finally {
      assert.match(schema, /^zn_receipt_test_[0-9a-f]{32}$/);
      try { if (created) await admin.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await admin.end(); }
    }
  }
}
async function user(db: Db, role: Actor['role'] = 'admin', active = true): Promise<Actor> {
  const actor: Actor = { id: randomUUID(), email: `${randomUUID()}@example.invalid`, name: 'Receipt test', role };
  await db.query('INSERT INTO users(id,email,name,password_hash,role,active) VALUES($1,$2,$3,$4,$5,$6)', [actor.id, actor.email, actor.name, 'not-a-login-hash', role, active]);
  return actor;
}
type FixtureInput = { sku?: string; barcode?: string; balance?: number; reserved?: number; allocated?: number; safety?: number; suspended?: boolean; stockVersion?: number; variantVersion?: number; status?: string };
async function variant(db: Db, input: FixtureInput = {}) {
  const productId = randomUUID(), id = randomUUID(), sku = input.sku ?? `MiXeD-${randomUUID()}`, barcode = input.barcode ?? `000AbC${randomUUID().replaceAll('-', '')}`;
  await db.query('INSERT INTO products(id,name,brand,category,model_code,status,website_published) VALUES($1,$2,$3,$4,$5,$6,$7)', [productId, 'TEST Receipt product', 'ZN', 'Test', randomUUID(), input.status ?? 'active', input.status !== 'archived']);
  await db.query('INSERT INTO variants(id,product_id,sku,barcode,options,price_cents,list_price_cents,vat_rate,origin,version) VALUES($1,$2,$3,$4,$5,1000,1100,20,\'TR\',$6)', [id, productId, sku, barcode, JSON.stringify({ Beden: ' 36 ', color: 'Mavi' }), input.variantVersion ?? 9]);
  // INV-002: a negative fixture balance is represented as zero physical stock plus an open shortfall.
  const physical = Math.max(0, input.balance ?? 10), missing = Math.max(0, -(input.balance ?? 10));
  await db.query('INSERT INTO inventory_balances(variant_id,balance,reserved,allocated,safety,suspended,version) VALUES($1,$2,$3,$4,$5,$6,$7)', [id, physical, input.reserved ?? 0, input.allocated ?? 0, input.safety ?? 0, input.suspended ?? false, input.stockVersion ?? 1]);
  await db.query("INSERT INTO inventory_movements(id,variant_id,kind,delta,balance_after,reference,reason) VALUES($1,$2,'opening',$3,$3,$4,'Isolated receipt fixture opening')", [randomUUID(), id, physical, productId]);
  if (missing) await db.query("INSERT INTO stock_issues(id,variant_id,reference,kind,detail,shortfall_quantity) VALUES($1,$2,$3,'count_shortfall','Fixture open shortfall',$4)", [randomUUID(), id, 'fixture:' + id, missing]);
  await db.query('INSERT INTO channel_listings(variant_id) VALUES($1)', [id]);
  return { id, productId, sku, barcode };
}
const read = async (receipts: GoodsReceiptsService, actor: Actor, variantId: string) => (await receipts.lookup({ kind: 'id', value: variantId }, actor)).item;
async function request(receipts: GoodsReceiptsService, actor: Actor, lines: Array<{ id: string; quantity: number }>, reason = 'Yeni ürün teslimi'): Promise<ReceiptInput> {
  return { reason, lines: await Promise.all(lines.map(async line => {
    const item = await read(receipts, actor, line.id);
    return { variantId: line.id, quantity: line.quantity, inventoryVersion: item.inventoryVersion, reviewToken: item.reviewToken };
  })) };
}
async function snapshot(db: Db) {
  const result: Record<string, unknown> = {};
  for (const table of ['products', 'variants', 'inventory_balances', 'inventory_movements', 'inventory_reservations', 'sales', 'sale_lines', 'external_orders', 'external_packages', 'external_order_lines', 'stock_issues', 'channel_listings', 'sync_jobs', 'system_state', 'audit_logs', 'idempotency_records']) result[table] = (await db.query(`SELECT * FROM ${table} ORDER BY row_to_json(${table})::text`)).rows;
  return result;
}
type QueuedIntent = { id: string; channel: string; kind: string; product_id: string | null; variant_id: string | null; status: string; target_version: number; dispatch_token: string | null; payload: { format?: string; causeProductIds?: string[]; initiatorId?: string | null; operationId?: string; snapshot?: unknown } };

test('literal staff lookup reaches older and unpublished variants, preserves identities and projects no secrets', { skip: !enabled }, async () => isolated(async (db, receipts) => {
  const admin = await user(db), operator = await user(db, 'operator');
  const target = await variant(db, { sku: ' MiXeD-İı%_ ', barcode: '00000AbC', stockVersion: 4, variantVersion: 27, status: 'archived' });
  await db.query('UPDATE products SET created_at=$2 WHERE id=$1', [target.productId, '2000-01-01T00:00:00Z']);
  const item = (await receipts.lookup({ kind: 'sku', value: target.sku }, operator)).item;
  assert.equal(item.variantId, target.id); assert.equal(item.sku, target.sku); assert.equal(item.barcode, '00000AbC'); assert.equal(item.inventoryVersion, 4);
  assert.equal(item.productStatus, 'archived'); assert.deepEqual(item.options, { Beden: ' 36 ', color: 'Mavi' });
  assert.deepEqual(Object.keys(item).sort(), ['allocated', 'available', 'balance', 'barcode', 'inventoryVersion', 'openIssues', 'options', 'productId', 'productName', 'productStatus', 'reserved', 'reviewToken', 'safety', 'sku', 'suspended', 'variantId'].sort());
  assert.equal((await receipts.lookup({ kind: 'barcode', value: '00000AbC' }, admin)).item.variantId, target.id);
  for (const query of [{ kind: 'sku', value: target.sku.trim() }, { kind: 'sku', value: target.sku.toLowerCase() }, { kind: 'sku', value: '%' }, { kind: 'barcode', value: '00000abc' }, { kind: 'barcode', value: 'AbC' }, { kind: 'sku', value: "' OR true --" }]) await assert.rejects(() => receipts.lookup(query, operator), NotFoundException);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM idempotency_records')).rows[0].count, 0);
}));

test('operators, forged stale roles and inactive administrators cannot receive or recover receipts', { skip: !enabled }, async () => isolated(async (db, receipts) => {
  const admin = await user(db), operator = await user(db, 'operator'), inactive = await user(db, 'admin', false), item = await variant(db);
  const body = await request(receipts, admin, [{ id: item.id, quantity: 3 }]), before = await snapshot(db);
  for (const actor of [operator, { ...operator, role: 'admin' as const }, inactive]) {
    await assert.rejects(() => receipts.receive(body, actor, randomUUID()), ForbiddenException);
    await assert.rejects(() => receipts.attempt(actor, randomUUID()), ForbiddenException);
  }
  await assert.rejects(() => receipts.lookup({ kind: 'id', value: item.id }, inactive), ForbiddenException);
  assert.deepEqual(await snapshot(db), before);
}));

test('one atomic receipt appends a common-reference movement and website intent per line while preserving other domains', { skip: !enabled }, async () => isolated(async (db, receipts) => {
  const admin = await user(db), first = await variant(db, { reserved: 2, allocated: 3, safety: 1 }), second = await variant(db, { balance: -4, reserved: 1, allocated: 2, safety: 1, suspended: true });
  for (const [variantId, quantity] of [[first.id, 2], [second.id, 1]] as const) {
    const sale = randomUUID();
    await db.query("INSERT INTO sales(id,channel,status,total_cents,expires_at) VALUES($1,'website','pending',$2,now()+interval '10 minutes')", [sale, quantity * 1000]);
    await db.query('INSERT INTO sale_lines(id,sale_id,variant_id,quantity,unit_price_cents) VALUES($1,$2,$3,$4,1000)', [randomUUID(), sale, variantId, quantity]);
    await db.query("INSERT INTO inventory_reservations(id,sale_id,variant_id,quantity,status,expires_at) VALUES($1,$2,$3,$4,'active',now()+interval '10 minutes')", [randomUUID(), sale, variantId, quantity]);
  }
  const paidReview = randomUUID(), externalSale = randomUUID(), externalLine = randomUUID(), packageId = randomUUID();
  await db.query("INSERT INTO sales(id,channel,status,total_cents) VALUES($1,'website','needs_review',1000),($2,'trendyol','awaiting_payment',2000)", [paidReview, externalSale]);
  await db.query('INSERT INTO sale_lines(id,sale_id,variant_id,quantity,unit_price_cents,applied_quantity) VALUES($1,$2,$3,1,1000,1)', [randomUUID(), paidReview, second.id]);
  await db.query('INSERT INTO external_orders(sale_id,seller_id,order_number) VALUES($1,$2,$3)', [externalSale, 'SYNTHETIC-RECEIPT', randomUUID()]);
  await db.query('INSERT INTO external_packages(seller_id,package_id,sale_id,status) VALUES($1,$2,$3,$4)', ['SYNTHETIC-RECEIPT', packageId, externalSale, 'awaiting_payment']);
  await db.query('INSERT INTO external_order_lines(id,sale_id,external_line_id,variant_id,barcode,observed_quantity,awaiting_quantity,status,last_package_id) VALUES($1,$2,$3,$4,$5,2,2,$6,$7)', [randomUUID(), externalSale, externalLine, first.id, first.barcode, 'awaiting_payment', packageId]);
  await db.query("INSERT INTO sync_jobs(id,kind,product_id,variant_id,target_version) VALUES($1,'allocation_increase',$2,$3,1)", [randomUUID(), first.productId, first.id]);
  await db.query("UPDATE channel_listings SET observed_state='active',observed_quantity=2 WHERE variant_id=$1", [first.id]);
  await db.tx(async c => { await lockBalance(c, second.id); await issue(c, second.id, paidReview, 'paid_stock_shortfall', 'Prior payment review must remain open.'); });
  const preserved = await snapshot(db), body = await request(receipts, admin, [{ id: second.id, quantity: 20 }, { id: first.id, quantity: 4 }]), key = randomUUID();
  const result = await receipts.receive(body, admin, key);
  assert.equal(result.actorId, admin.id); assert.equal(result.idempotencyKey, key); assert.equal(result.totalQuantity, 24); assert.equal(result.lines.length, 2);
  assert.deepEqual(result.lines.map(line => line.variantId), [first.id, second.id].sort());
  for (const line of result.lines) {
    assert.equal(line.balanceAfter, line.balanceBefore + line.quantity); assert.equal(line.inventoryVersion, line.inventoryVersionBefore + 1);
    const current = (await db.query('SELECT * FROM inventory_balances WHERE variant_id=$1', [line.variantId])).rows[0];
    assert.equal(current.balance, line.balanceAfter); assert.equal(current.reserved, line.reserved); assert.equal(current.allocated, line.allocated); assert.equal(current.safety, line.safety); assert.equal(current.suspended, line.suspended);
    const ledger = (await db.query('SELECT * FROM inventory_movements WHERE id=$1', [line.movementId])).rows[0];
    assert.equal(ledger.kind, 'receipt_in'); assert.equal(ledger.reference, result.receiptId); assert.equal(ledger.actor_id, admin.id); assert.equal(ledger.delta, line.quantity); assert.equal(ledger.reserved_delta, 0); assert.equal(ledger.allocated_delta, 0); assert.equal(ledger.balance_after, line.balanceAfter);
  }
  const held = result.lines.find(line => line.variantId === second.id)!;
  assert.equal(held.suspended, true); assert.equal(held.available, 0); assert.deepEqual(held.openIssues, held.openIssuesBefore);
  const after = await snapshot(db);
  for (const table of ['products', 'variants', 'inventory_reservations', 'sales', 'sale_lines', 'external_orders', 'external_packages', 'external_order_lines', 'stock_issues', 'channel_listings']) assert.deepEqual(after[table], preserved[table]);
  const priorJobs = preserved.sync_jobs as QueuedIntent[], currentJobs = after.sync_jobs as QueuedIntent[], priorIds = new Set(priorJobs.map(job => job.id));
  assert.deepEqual(currentJobs.filter(job => job.channel !== 'website'), priorJobs.filter(job => job.channel !== 'website'));
  for (const old of priorJobs.filter(job => job.channel === 'website')) assert.deepEqual(currentJobs.find(job => job.id === old.id), old);
  const newIntents = currentJobs.filter(job => !priorIds.has(job.id)); assert.equal(newIntents.length, result.lines.length);
  assert.deepEqual(newIntents.flatMap(job => job.payload.causeProductIds ?? []).sort(), [first.productId, second.productId].sort());
  assert.equal(new Set(newIntents.map(job => job.payload.operationId)).size, 2);
  for (const job of newIntents) { assert.equal(job.channel, 'website'); assert.equal(job.kind, 'catalog_snapshot'); assert.equal(job.product_id, null); assert.equal(job.variant_id, null); assert.equal(job.status, 'pending'); assert.equal(job.dispatch_token, null); assert.equal(job.payload.format, 'zn-website-publication-intent-v1'); assert.equal(job.payload.initiatorId, admin.id); assert.equal(job.payload.snapshot, undefined); }
  const priorState = preserved.system_state as { key: string; value: unknown }[], currentState = after.system_state as { key: string; value: unknown }[];
  assert.deepEqual(currentState.filter(row => row.key !== 'website_publication_revision_v1'), priorState.filter(row => row.key !== 'website_publication_revision_v1'));
  assert.equal((currentState.find(row => row.key === 'website_publication_revision_v1')!.value as { revision: number }).revision, (priorState.find(row => row.key === 'website_publication_revision_v1')!.value as { revision: number }).revision + newIntents.length);
  const auditRows = (await db.query("SELECT detail FROM audit_logs WHERE action='stock.receipt' AND entity_id=$1", [result.receiptId])).rows;
  assert.equal(auditRows.length, 1); assert.deepEqual(auditRows[0].detail, { reason: body.reason, totalQuantity: 24, lines: result.lines });
  assert.equal(JSON.stringify(auditRows[0].detail).includes(key), false);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM idempotency_records')).rows[0].count, 1);
}));

test('a still-insufficient positive receipt uses established shortfall handling and leaves commitments intact', { skip: !enabled }, async () => isolated(async (db, receipts) => {
  const admin = await user(db), item = await variant(db, { balance: -5, reserved: 2, allocated: 3, safety: 1 });
  const body = await request(receipts, admin, [{ id: item.id, quantity: 2 }]), key = randomUUID(), result = await receipts.receive(body, admin, key);
  const line = result.lines[0]!;
  // INV-002: physical balance stays non-negative (0 + 2); the earlier 5-unit shortfall stays open for explicit settlement.
  assert.equal(line.balanceAfter, 2); assert.equal(line.suspendedBefore, false); assert.equal(line.suspended, true); assert.equal(line.available, 0);
  assert.deepEqual(line.openIssues.kinds, ['count_shortfall']);
  assert.equal((await db.query("SELECT shortfall_quantity-shortfall_settled AS open FROM stock_issues WHERE variant_id=$1 AND reference LIKE 'fixture:%'", [item.id])).rows[0].open, 5);
  const problem = (await db.query('SELECT reference,kind,resolved_at FROM stock_issues WHERE variant_id=$1 AND reference=$2', [item.id, result.receiptId])).rows;
  assert.deepEqual(problem, [{ reference: result.receiptId, kind: 'count_shortfall', resolved_at: null }]);
  assert.deepEqual([line.reserved, line.allocated, line.safety], [2, 3, 1]);
  assert.equal((await db.query('SELECT version FROM inventory_balances WHERE variant_id=$1', [item.id])).rows[0].version, line.inventoryVersion);
  assert.equal(line.inventoryVersion, line.inventoryVersionBefore + 2);
  const history = new ReceiptHistoryService(db); assert.deepEqual((await history.history(result.receiptId, admin)).item.lines, result.lines);
  assert.deepEqual(await receipts.receive(body, admin, key), result);
  // Emulate a pre-fix immutable receipt. Recovery must retain its original +1
  // snapshot instead of silently rewriting it from the current version 3 row.
  const legacy = { ...result, lines: [{ ...line, inventoryVersion: line.inventoryVersionBefore + 1 }] };
  await db.query('UPDATE idempotency_records SET response=$3 WHERE scope=$1 AND key=$2', [`goods-receipt:${admin.id}`, key, JSON.stringify(legacy)]);
  const beforeReplay = await snapshot(db); assert.deepEqual(await receipts.receive(body, admin, key), legacy); assert.deepEqual(await receipts.attempt(admin, key), { state: 'committed', actorId: admin.id, idempotencyKey: key, result: legacy }); assert.deepEqual((await history.history(result.receiptId, admin)).item.lines, legacy.lines); assert.deepEqual(await snapshot(db), beforeReplay);
}));

test('thirty reviewed variants commit one receipt and a thirty-first line is rejected before stock writes', { skip: !enabled }, async () => isolated(async (db, receipts) => {
  const admin = await user(db), variants = [];
  for (let index = 0; index < 31; index++) variants.push(await variant(db));
  const oversized = await request(receipts, admin, variants.map(item => ({ id: item.id, quantity: 1 }))), before = await snapshot(db);
  await assert.rejects(() => receipts.receive(oversized, admin, randomUUID()));
  assert.deepEqual(await snapshot(db), before);
  const result = await receipts.receive({ ...oversized, lines: oversized.lines.slice(0, 30) }, admin, randomUUID());
  assert.equal(result.lines.length, 30); assert.equal(result.totalQuantity, 30);
  assert.equal((await db.query("SELECT count(*)::int AS count FROM inventory_movements WHERE kind='receipt_in' AND reference=$1", [result.receiptId])).rows[0].count, 30);
  assert.equal((await db.query("SELECT count(*)::int AS count FROM audit_logs WHERE action='stock.receipt' AND entity_id=$1", [result.receiptId])).rows[0].count, 1);
  assert.equal((await db.query('SELECT balance FROM inventory_balances WHERE variant_id=$1', [variants[30]!.id])).rows[0].balance, 10);
}));

test('any missing, duplicate or stale line rejects the complete receipt without a partial first movement', { skip: !enabled }, async () => isolated(async (db, receipts) => {
  const admin = await user(db), first = await variant(db), second = await variant(db), body = await request(receipts, admin, [{ id: first.id, quantity: 2 }, { id: second.id, quantity: 3 }]);
  const before = await snapshot(db);
  await assert.rejects(() => receipts.receive({ ...body, lines: [...body.lines, body.lines[0]] }, admin, randomUUID()));
  await assert.rejects(() => receipts.receive({ ...body, lines: [body.lines[0], { ...body.lines[1], variantId: randomUUID() }] }, admin, randomUUID()), NotFoundException);
  await assert.rejects(() => receipts.receive({ ...body, lines: [body.lines[0], { ...body.lines[1], inventoryVersion: 99 }] }, admin, randomUUID()), changed);
  assert.deepEqual(await snapshot(db), before);
}));

test('versioned suspension and non-versioned issue or identity changes all invalidate a receipt review', { skip: !enabled }, async () => isolated(async (db, receipts) => {
  const admin = await user(db), item = await variant(db);
  let body = await request(receipts, admin, [{ id: item.id, quantity: 2 }]);
  await db.tx(async c => { await lockBalance(c, item.id); await issue(c, item.id, randomUUID(), 'count_shortfall', 'New review with a versioned suspension'); });
  assert.equal((await read(receipts, admin, item.id)).inventoryVersion, body.lines[0]!.inventoryVersion + 1);
  let before = await snapshot(db); await assert.rejects(() => receipts.receive(body, admin, randomUUID()), changed); assert.deepEqual(await snapshot(db), before);
  body = await request(receipts, admin, [{ id: item.id, quantity: 2 }]);
  await db.query("UPDATE stock_issues SET detail='Changed review detail' WHERE variant_id=$1", [item.id]);
  assert.equal((await read(receipts, admin, item.id)).inventoryVersion, body.lines[0]!.inventoryVersion);
  before = await snapshot(db); await assert.rejects(() => receipts.receive(body, admin, randomUUID()), changed); assert.deepEqual(await snapshot(db), before);
  body = await request(receipts, admin, [{ id: item.id, quantity: 2 }]);
  await db.query('UPDATE variants SET sku=$2 WHERE id=$1', [item.id, item.sku.toLowerCase()]);
  before = await snapshot(db); await assert.rejects(() => receipts.receive(body, admin, randomUUID()), changed); assert.deepEqual(await snapshot(db), before);
  body = await request(receipts, admin, [{ id: item.id, quantity: 2 }]);
  await db.query("UPDATE stock_issues SET resolved_at=now() WHERE variant_id=$1", [item.id]);
  before = await snapshot(db); await assert.rejects(() => receipts.receive(body, admin, randomUUID()), changed); assert.deepEqual(await snapshot(db), before);
}));

test('lost-response replay is authoritative after newer balances and reviews while changed intent remains conflict', { skip: !enabled }, async () => isolated(async (db, receipts) => {
  const admin = await user(db), first = await variant(db), second = await variant(db), key = 'abcdefab-' + randomUUID().slice(9);
  const body = await request(receipts, admin, [{ id: first.id, quantity: 2 }, { id: second.id, quantity: 3 }]);
  const copies = await Promise.all(Array.from({ length: 5 }, () => receipts.receive(body, admin, key)));
  assert.equal(new Set(copies.map(result => result.receiptId)).size, 1);
  const original = copies[0]!;
  await db.tx(async c => { const b = await lockBalance(c, first.id); await movement(c, b, 'adjustment', -1, randomUUID(), 'Later unrelated adjustment', admin.id); await issue(c, first.id, randomUUID(), 'count_shortfall', 'Later review'); });
  const refreshed = await request(receipts, admin, [{ id: second.id.toUpperCase(), quantity: 3 }, { id: first.id.toUpperCase(), quantity: 2 }]), before = await snapshot(db);
  assert.deepEqual(await receipts.receive(refreshed, { ...admin, id: admin.id.toUpperCase() }, key), original);
  assert.deepEqual(await receipts.attempt(admin, key), { state: 'committed', actorId: admin.id, idempotencyKey: key, result: original });
  for (const change of [{ ...refreshed, reason: 'Different receipt reason' }, { ...refreshed, lines: refreshed.lines.map((line, index) => ({ ...line, quantity: index === 0 ? line.quantity + 1 : line.quantity })) }]) await assert.rejects(() => receipts.receive(change, admin, key), idempotencyConflict);
  assert.deepEqual(await snapshot(db), before);
  assert.equal((await db.query("SELECT count(*)::int AS count FROM inventory_movements WHERE kind='receipt_in'")).rows[0].count, 2);
}));

test('reversed overlapping receipts use one consistent lock order and only one reviewed version can commit', { skip: !enabled }, async () => isolated(async (db, receipts) => {
  const admin = await user(db), first = await variant(db), second = await variant(db), forward = await request(receipts, admin, [{ id: first.id, quantity: 2 }, { id: second.id, quantity: 3 }]);
  const result = await Promise.allSettled([receipts.receive(forward, admin, randomUUID()), receipts.receive({ ...forward, lines: [...forward.lines].reverse() }, admin, randomUUID())]);
  assert.equal(result.filter(item => item.status === 'fulfilled').length, 1);
  const failure = result.find(item => item.status === 'rejected'); assert.ok(failure?.status === 'rejected' && changed(failure.reason));
  assert.equal((await db.query("SELECT count(*)::int AS count FROM inventory_movements WHERE kind='receipt_in'")).rows[0].count, 2);
  assert.equal((await db.query("SELECT count(*)::int AS count FROM audit_logs WHERE action='stock.receipt'")).rows[0].count, 1);
  assert.equal((await db.query('SELECT balance FROM inventory_balances WHERE variant_id=$1', [first.id])).rows[0].balance, 12);
  assert.equal((await db.query('SELECT balance FROM inventory_balances WHERE variant_id=$1', [second.id])).rows[0].balance, 13);
}));

test('overflow on one row aborts every row, and archived/recovery flags introduce no new receipt policy', { skip: !enabled }, async () => isolated(async (db, receipts) => {
  const admin = await user(db), first = await variant(db), full = await variant(db, { balance: 2_147_483_647 });
  const body = await request(receipts, admin, [{ id: first.id, quantity: 2 }, { id: full.id, quantity: 1 }]), before = await snapshot(db);
  await assert.rejects(() => receipts.receive(body, admin, randomUUID()), limitExceeded); assert.deepEqual(await snapshot(db), before);
  const archived = await variant(db, { status: 'archived', suspended: true });
  await db.query("UPDATE system_state SET value='true' WHERE key='recovery_mode'");
  const result = await receipts.receive(await request(receipts, admin, [{ id: archived.id, quantity: 2 }]), admin, randomUUID());
  assert.equal(result.lines[0]!.suspended, true); assert.equal(result.lines[0]!.available, 0);
  assert.deepEqual((await db.query('SELECT status,website_published FROM products WHERE id=$1', [archived.productId])).rows[0], { status: 'archived', website_published: false });
  assert.equal((await db.query('SELECT count(*)::int AS count FROM sync_jobs')).rows[0].count, 0);
}));

test('two-step suspension version overflow rejects the complete receipt while an existing suspension can use the last version', { skip: !enabled }, async () => isolated(async (db, receipts) => {
  const admin = await user(db), first = await variant(db), twoStep = await variant(db, { balance: -5, reserved: 2, allocated: 3, safety: 1, stockVersion: 2_147_483_646 });
  const body = await request(receipts, admin, [{ id: first.id, quantity: 2 }, { id: twoStep.id, quantity: 2 }]), before = await snapshot(db);
  await assert.rejects(() => receipts.receive(body, admin, randomUUID()), limitExceeded); assert.deepEqual(await snapshot(db), before);
  const alreadySuspended = await variant(db, { balance: -5, reserved: 2, allocated: 3, safety: 1, suspended: true, stockVersion: 2_147_483_646 });
  const lastVersion = await receipts.receive(await request(receipts, admin, [{ id: alreadySuspended.id, quantity: 2 }]), admin, randomUUID());
  assert.equal(lastVersion.lines[0]!.inventoryVersion, 2_147_483_647); assert.equal((await db.query('SELECT version FROM inventory_balances WHERE variant_id=$1', [alreadySuspended.id])).rows[0].version, 2_147_483_647);
}));

test('actor and opaque key scope prevents cross-actor or key-case recovery disclosure', { skip: !enabled }, async () => isolated(async (db, receipts) => {
  const admin = await user(db), other = await user(db), item = await variant(db), key = 'abcdefab-' + randomUUID().slice(9);
  await receipts.receive(await request(receipts, admin, [{ id: item.id, quantity: 2 }]), admin, key);
  assert.deepEqual(await receipts.attempt(other, key), { state: 'unconfirmed', actorId: other.id, idempotencyKey: key });
  assert.deepEqual(await receipts.attempt(admin, key.toUpperCase()), { state: 'unconfirmed', actorId: admin.id, idempotencyKey: key.toUpperCase() });
  const changedCase = await receipts.receive(await request(receipts, admin, [{ id: item.id, quantity: 1 }]), admin, key.toUpperCase());
  assert.equal(changedCase.idempotencyKey, key.toUpperCase());
  assert.equal((await db.query("SELECT count(*)::int AS count FROM inventory_movements WHERE kind='receipt_in'")).rows[0].count, 2);
}));

test('late audit failure rolls back receipt movements, issue creation and idempotency together', { skip: !enabled }, async () => isolated(async (db, receipts) => {
  const admin = await user(db), first = await variant(db), second = await variant(db, { balance: -5, reserved: 2 });
  const body = await request(receipts, admin, [{ id: first.id, quantity: 2 }, { id: second.id, quantity: 1 }]), before = await snapshot(db);
  await db.query("CREATE FUNCTION reject_receipt_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='stock.receipt' THEN RAISE EXCEPTION 'Isolated receipt audit failure'; END IF; RETURN NEW; END; $$");
  await db.query('CREATE TRIGGER reject_receipt_audit BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION reject_receipt_audit()');
  await assert.rejects(() => receipts.receive(body, admin, randomUUID()));
  assert.deepEqual(await snapshot(db), before);
}));

test('attempt recovery observes a concurrent committed receipt after the identical advisory lock', { skip: !enabled }, async () => isolated(async (db, receipts) => {
  const admin = await user(db), item = await variant(db), key = randomUUID(), body = await request(receipts, admin, [{ id: item.id, quantity: 2 }]);
  let reached!: () => void, resume!: () => void, waiting!: () => void;
  const reachedLock = new Promise<void>(resolve => { reached = resolve; }), resumeCommit = new Promise<void>(resolve => { resume = resolve; });
  const recoveryWaiting = new Promise<void>(resolve => { waiting = resolve; });
  const writer = Object.create(Db.prototype) as Db;
  writer.tx = async fn => db.tx(async c => {
    const proxy = { query: async (sql: string, args?: unknown[]) => {
      if (sql.startsWith('INSERT INTO idempotency_records')) { reached(); await resumeCommit; }
      return c.query(sql, args);
    } } as unknown as Tx;
    return fn(proxy);
  });
  const reader = Object.create(Db.prototype) as Db;
  reader.tx = async fn => db.tx(async c => {
    const proxy = { query: (sql: string, args?: unknown[]) => {
      const pending = c.query(sql, args);
      if (sql.startsWith('SELECT pg_advisory_xact_lock')) waiting();
      return pending;
    } } as unknown as Tx;
    return fn(proxy);
  });
  const committed = new GoodsReceiptsService(writer).receive(body, admin, key);
  try {
    await reachedLock;
    const recovered = new GoodsReceiptsService(reader).attempt(admin, key);
    await recoveryWaiting;
    resume();
    const result = await committed;
    assert.deepEqual(await recovered, { state: 'committed', actorId: admin.id, idempotencyKey: key, result });
  } finally { resume(); await committed; }
}));

test('access revalidation waits for an in-progress admin removal and forbids every receipt write', { skip: !enabled }, async () => isolated(async (db, receipts) => {
  const admin = await user(db), item = await variant(db), body = await request(receipts, admin, [{ id: item.id, quantity: 2 }]), c = await db.pool.connect();
  let reached!: () => void;
  const checking = new Promise<void>(resolve => { reached = resolve; });
  const writer = Object.create(Db.prototype) as Db;
  writer.tx = async fn => db.tx(async client => {
    const proxy = { query: (sql: string, args?: unknown[]) => {
      const pending = client.query(sql, args);
      if (sql.includes('FROM users') && sql.endsWith('FOR SHARE')) reached();
      return pending;
    } } as unknown as Tx;
    return fn(proxy);
  });
  try {
    await c.query('BEGIN'); await c.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [admin.id]); await c.query('UPDATE users SET active=false WHERE id=$1', [admin.id]);
    const pending = new GoodsReceiptsService(writer).receive(body, admin, randomUUID());
    await checking;
    await c.query('COMMIT');
    await assert.rejects(() => pending, ForbiddenException);
    assert.equal((await db.query('SELECT balance FROM inventory_balances WHERE variant_id=$1', [item.id])).rows[0].balance, 10);
    assert.equal((await db.query("SELECT count(*)::int AS count FROM inventory_movements WHERE kind='receipt_in'")).rows[0].count, 0);
  } finally { await c.query('ROLLBACK'); c.release(); }
}));

test('installed HTTP receipt routes enforce session/admin/CSRF and allow staff lookup only', { skip: !enabled }, async () => {
  const db = new Db(); let app: INestApplication | undefined;
  try {
    await assertTestDatabase(db);
    const admin = await user(db), operator = await user(db, 'operator'), item = await variant(db), receipts = new GoodsReceiptsService(db);
    const tokens = new Map<string, { cookie: string; csrf: string }>();
    for (const actor of [admin, operator]) {
      const token = randomBytes(32).toString('hex'), csrf = randomBytes(32).toString('hex');
      await db.query("INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [hash(token), actor.id, csrf]);
      tokens.set(actor.id, { cookie: `zn_session=${token}`, csrf });
    }
    process.env.ZENTRA_NO_LISTEN = 'true'; const { bootstrap } = await import('../src/main.js'); app = await bootstrap(0);
    const base = (await app.getUrl()) + '/api', body = await request(receipts, admin, [{ id: item.id, quantity: 2 }]);
    const post = (headers: Record<string, string>) => fetch(base + '/inventory/receipts', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID(), ...headers }, body: JSON.stringify(body) });
    assert.equal((await post({})).status, 401);
    assert.equal((await post({ Cookie: tokens.get(admin.id)!.cookie })).status, 403);
    assert.equal((await post({ Cookie: tokens.get(operator.id)!.cookie, 'X-CSRF-Token': tokens.get(operator.id)!.csrf })).status, 403);
    assert.equal((await fetch(base + '/inventory/lookup?kind=id&value=' + item.id)).status, 401);
    const lookup = await fetch(base + '/inventory/lookup?kind=barcode&value=' + encodeURIComponent(item.barcode), { headers: { Cookie: tokens.get(operator.id)!.cookie } });
    assert.equal(lookup.status, 200); assert.equal((await lookup.json()).item.variantId, item.id);
    const deniedRecovery = await fetch(base + '/inventory/receipts/attempt', { headers: { Cookie: tokens.get(operator.id)!.cookie, 'Idempotency-Key': randomUUID() } });
    assert.equal(deniedRecovery.status, 403);
    const accepted = await post({ Cookie: tokens.get(admin.id)!.cookie, 'X-CSRF-Token': tokens.get(admin.id)!.csrf });
    assert.equal(accepted.status, 201); const result = await accepted.json(); assert.equal(result.lines[0].balanceAfter, 12);
    assert.equal((await db.query("SELECT count(*)::int AS count FROM inventory_movements WHERE variant_id=$1 AND kind='receipt_in'", [item.id])).rows[0].count, 1);
  } finally { try { await app?.close(); } finally { await db.onModuleDestroy(); } }
});
