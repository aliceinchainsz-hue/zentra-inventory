import { testDatabasePort } from './integration-test-port.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import pg from 'pg';
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { Db, hash } from '../src/db.js';
import { settings } from '../src/config.js';
import type { Actor } from '../src/auth.js';
import { GoodsReceiptsService } from '../src/goods-receipts.js';
import { ReceiptHistoryService } from '../src/receipt-history.js';
import { movement, lockBalance, issue } from '../src/inventory.js';

const enabled = process.env.ZENTRA_INTEGRATION_TEST === 'true';
async function assertTestDatabase(db: Pick<Db, 'query'>) {
  assert.match(new URL(settings.databaseUrl).pathname, /^\/zentra_test_[0-9]+$/);
  const current = (await db.query('SELECT current_database() AS name,host(inet_server_addr()) AS host,inet_server_port() AS port')).rows[0];
  assert.match(current.name, /^zentra_test_[0-9]+$/); assert.equal(current.host, '127.0.0.1'); assert.equal(current.port, testDatabasePort());
}
async function isolated(run: (db: Db, receipts: GoodsReceiptsService, history: ReceiptHistoryService) => Promise<void>) {
  assert.match(new URL(settings.databaseUrl).pathname, /^\/zentra_test_[0-9]+$/);
  const schema = `zn_receipt_history_test_${randomUUID().replaceAll('-', '')}`, admin = new pg.Pool({ connectionString: settings.databaseUrl });
  let db: Db | undefined, created = false;
  try {
    await assertTestDatabase({ query: admin.query.bind(admin) } as Pick<Db, 'query'>);
    await admin.query(`CREATE SCHEMA ${schema}`); created = true;
    db = Object.create(Db.prototype) as Db;
    Object.defineProperty(db, 'pool', { value: new pg.Pool({ connectionString: settings.databaseUrl, max: 4, options: `-c search_path=${schema}` }) });
    const migrations = new URL('../migrations/', import.meta.url);
    for (const name of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) await db.query(await readFile(new URL(name, migrations), 'utf8'));
    await run(db, new GoodsReceiptsService(db), new ReceiptHistoryService(db));
  } finally {
    try { await db?.onModuleDestroy(); } finally {
      assert.match(schema, /^zn_receipt_history_test_[0-9a-f]{32}$/);
      try { if (created) await admin.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await admin.end(); }
    }
  }
}
async function user(db: Db, role: Actor['role'] = 'admin', active = true): Promise<Actor> {
  const actor: Actor = { id: randomUUID(), email: `${randomUUID()}@example.invalid`, name: 'History test', role };
  await db.query('INSERT INTO users(id,email,name,password_hash,role,active) VALUES($1,$2,$3,$4,$5,$6)', [actor.id, actor.email, actor.name, 'not-a-login-hash', role, active]); return actor;
}
async function variant(db: Db, balance = 10) {
  const productId = randomUUID(), id = randomUUID(), sku = ` MiXeD-${randomUUID()} `, barcode = `0000AbC${randomUUID().slice(0, 8)}`;
  const options = JSON.parse('{"":"","__proto__":"opaque","İç renk":" mavi "}');
  await db.query('INSERT INTO products(id,name,brand,category,model_code,status) VALUES($1,$2,\'ZN\',\'Test\',$3,$4)', [productId, 'Özgün ürün', randomUUID(), 'archived']);
  await db.query('INSERT INTO variants(id,product_id,sku,barcode,options,price_cents,list_price_cents,vat_rate,origin) VALUES($1,$2,$3,$4,$5,1000,1100,20,\'TR\')', [id, productId, sku, barcode, JSON.stringify(options)]);
  // INV-002: a negative fixture balance is zero physical stock plus an open shortfall.
  const physical = Math.max(0, balance), missing = Math.max(0, -balance);
  await db.query('INSERT INTO inventory_balances(variant_id,balance,reserved,allocated,safety,suspended,version) VALUES($1,$2,2,1,1,true,7)', [id, physical]);
  await db.query("INSERT INTO inventory_movements(id,variant_id,kind,delta,balance_after,reference,reason) VALUES($1,$2,'opening',$3,$3,$4,'Isolated history fixture')", [randomUUID(), id, physical, productId]);
  if (missing) await db.query("INSERT INTO stock_issues(id,variant_id,reference,kind,detail,shortfall_quantity) VALUES($1,$2,$3,'count_shortfall','Fixture open shortfall',$4)", [randomUUID(), id, 'fixture:' + id, missing]);
  return { id, productId, sku, barcode, options };
}
async function commit(receipts: GoodsReceiptsService, actor: Actor, variants: { id: string; quantity: number }[], key = randomUUID()) {
  const lines = await Promise.all(variants.map(async line => { const { item } = await receipts.lookup({ kind: 'id', value: line.id }, actor); return { variantId: line.id, quantity: line.quantity, inventoryVersion: item.inventoryVersion, reviewToken: item.reviewToken }; }));
  return receipts.receive({ reason: 'Özgün teslimat açıklaması', lines }, actor, key);
}
async function snapshot(db: Db) {
  const result: Record<string, unknown> = {};
  for (const table of ['products', 'variants', 'inventory_balances', 'inventory_movements', 'stock_issues', 'audit_logs', 'idempotency_records', 'sync_jobs']) result[table] = (await db.query(`SELECT * FROM ${table} ORDER BY row_to_json(${table})::text`)).rows;
  return result;
}

test('history preserves the complete original signed receipt after later metadata, stock and issue changes', { skip: !enabled }, async () => isolated(async (db, receipts, history) => {
  const admin = await user(db), operator = await user(db, 'operator'), negative = await variant(db, -9), ordinary = await variant(db, 10), key = randomUUID();
  const committed = await commit(receipts, admin, [{ id: negative.id, quantity: 2 }, { id: ordinary.id, quantity: 4 }], key);
  const original = (await history.history(committed.receiptId.toUpperCase(), operator)).item;
  assert.deepEqual(original, { receiptId: committed.receiptId, createdAt: committed.createdAt, reason: committed.intent.reason, totalQuantity: committed.totalQuantity, lines: committed.lines });
  await db.query('UPDATE products SET name=$2,status=$3 WHERE id=$1', [negative.productId, 'Sonraki ürün adı', 'active']);
  await db.query('UPDATE variants SET sku=$2,barcode=$3,options=$4,price_cents=5000,list_price_cents=5500 WHERE id=$1', [negative.id, `changed-${randomUUID()}`, `changed-${randomUUID().slice(0, 8)}`, JSON.stringify({ changed: 'new' })]);
  await db.tx(async c => { const balance = await lockBalance(c, negative.id); await movement(c, balance, 'adjustment', 30, randomUUID(), 'Later stock change', admin.id); await issue(c, negative.id, randomUUID(), 'manual_review', 'Later issue detail'); });
  const beforeRead = await snapshot(db);
  assert.deepEqual((await history.history(committed.receiptId, admin)).item, original);
  assert.deepEqual((await history.history(committed.receiptId, operator)).item, original);
  assert.deepEqual(await snapshot(db), beforeRead);
  const serialized = JSON.stringify(original);
  for (const field of ['idempotencyKey', 'intentHash', 'scope', key, admin.id, 'Later issue detail']) assert.equal(serialized.includes(field), false);
  assert.equal(original.lines.find(line => line.variantId === negative.id)!.balanceAfter, 2); // INV-002: physical stock never below zero
  assert.deepEqual(original.lines.find(line => line.variantId === negative.id)!.options, negative.options);
}));

test('unknown, malformed and unauthorized history reads neither change stock nor disclose another scope', { skip: !enabled }, async () => isolated(async (db, receipts, history) => {
  const admin = await user(db), inactive = await user(db, 'operator', false), item = await variant(db), committed = await commit(receipts, admin, [{ id: item.id, quantity: 2 }]);
  const before = await snapshot(db);
  await assert.rejects(() => history.history(randomUUID(), admin), NotFoundException);
  await assert.rejects(() => history.history("' OR true --", admin));
  await assert.rejects(() => history.history(committed.receiptId, inactive), ForbiddenException);
  await db.query('UPDATE users SET role=$2 WHERE id=$1', [admin.id, 'operator']);
  // Active operator is a valid staff reader even if the earlier Actor says admin.
  assert.equal((await history.history(committed.receiptId, admin)).item.receiptId, committed.receiptId);
  await db.query('UPDATE users SET active=false WHERE id=$1', [admin.id]);
  await assert.rejects(() => history.history(committed.receiptId, admin), ForbiddenException);
  assert.deepEqual(await snapshot(db), before);
}));

test('the full thirty-line receipt remains one complete history snapshot for staff', { skip: !enabled }, async () => isolated(async (db, receipts, history) => {
  const admin = await user(db), operator = await user(db, 'operator'), variants = [];
  for (let index = 0; index < 30; index++) variants.push(await variant(db, index - 15));
  const committed = await commit(receipts, admin, variants.map((item, index) => ({ id: item.id, quantity: index + 1 })));
  const before = await snapshot(db), original = (await history.history(committed.receiptId, operator)).item;
  assert.equal(original.lines.length, 30); assert.equal(original.totalQuantity, 465);
  assert.deepEqual(original.lines, committed.lines); assert.deepEqual(await snapshot(db), before);
}));

test('missing or ambiguous original snapshots refuse history without reconstructing live balances', { skip: !enabled }, async () => isolated(async (db, receipts, history) => {
  const admin = await user(db), item = await variant(db), key = randomUUID(), committed = await commit(receipts, admin, [{ id: item.id, quantity: 2 }], key);
  const scope = `goods-receipt:${admin.id}`, record = (await db.query('SELECT * FROM idempotency_records WHERE scope=$1 AND key=$2', [scope, key])).rows[0];
  await db.query('DELETE FROM idempotency_records WHERE scope=$1 AND key=$2', [scope, key]);
  const missing = await snapshot(db); await assert.rejects(() => history.history(committed.receiptId, admin), ConflictException); assert.deepEqual(await snapshot(db), missing);
  await db.query('INSERT INTO idempotency_records(scope,key,request_hash,response) VALUES($1,$2,$3,$4)', [scope, key, record.request_hash, JSON.stringify(record.response)]);
  await db.query('INSERT INTO idempotency_records(scope,key,request_hash,response) VALUES($1,$2,$3,$4)', [scope, randomUUID(), record.request_hash, JSON.stringify(record.response)]);
  const ambiguous = await snapshot(db); await assert.rejects(() => history.history(committed.receiptId, admin), ConflictException); assert.deepEqual(await snapshot(db), ambiguous);
}));

test('malformed snapshot and extra immutable movement refuse the entire cohort', { skip: !enabled }, async () => isolated(async (db, receipts, history) => {
  const admin = await user(db), item = await variant(db), extra = await variant(db), key = randomUUID(), committed = await commit(receipts, admin, [{ id: item.id, quantity: 2 }], key);
  await db.query("UPDATE idempotency_records SET response=jsonb_set(response,'{totalQuantity}','99') WHERE scope=$1 AND key=$2", [`goods-receipt:${admin.id}`, key]);
  await assert.rejects(() => history.history(committed.receiptId, admin), ConflictException);
  await db.query('UPDATE idempotency_records SET response=$3 WHERE scope=$1 AND key=$2', [`goods-receipt:${admin.id}`, key, JSON.stringify(committed)]);
  await db.query("INSERT INTO inventory_movements(id,variant_id,kind,delta,balance_after,reference,reason,actor_id) VALUES($1,$2,'receipt_in',1,11,$3,$4,$5)", [randomUUID(), extra.id, committed.receiptId, committed.intent.reason, admin.id]);
  const before = await snapshot(db); await assert.rejects(() => history.history(committed.receiptId, admin), ConflictException); assert.deepEqual(await snapshot(db), before);
}));

test('an over-budget original response is rejected before transferring or returning a partial receipt', { skip: !enabled }, async () => isolated(async (db, receipts, history) => {
  const admin = await user(db), item = await variant(db), key = randomUUID(), committed = await commit(receipts, admin, [{ id: item.id, quantity: 2 }], key);
  committed.lines[0]!.options = Object.fromEntries(Array.from({ length: 70_000 }, (_, index) => [`opaque-${index}`, '漢'.repeat(100)]));
  await db.query('UPDATE idempotency_records SET response=$3 WHERE scope=$1 AND key=$2', [`goods-receipt:${admin.id}`, key, JSON.stringify(committed)]);
  const evidenceBefore = (await db.query("SELECT (SELECT count(*)::int FROM inventory_movements) AS movements,(SELECT count(*)::int FROM audit_logs) AS audits,(SELECT count(*)::int FROM stock_issues) AS issues,(SELECT count(*)::int FROM idempotency_records) AS attempts")).rows[0];
  await assert.rejects(() => history.history(committed.receiptId, admin), ConflictException);
  assert.deepEqual((await db.query("SELECT (SELECT count(*)::int FROM inventory_movements) AS movements,(SELECT count(*)::int FROM audit_logs) AS audits,(SELECT count(*)::int FROM stock_issues) AS issues,(SELECT count(*)::int FROM idempotency_records) AS attempts")).rows[0], evidenceBefore);
}));

test('installed history HTTP routes allow active staff and preserve literal attempt-route priority', { skip: !enabled }, async () => {
  const db = new Db(); let app: INestApplication | undefined;
  try {
    await assertTestDatabase(db);
    const admin = await user(db), operator = await user(db, 'operator'), item = await variant(db), committed = await commit(new GoodsReceiptsService(db), admin, [{ id: item.id, quantity: 2 }]);
    const tokens = new Map<string, string>();
    for (const actor of [admin, operator]) { const token = randomBytes(32).toString('hex'); await db.query("INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [hash(token), actor.id, randomBytes(32).toString('hex')]); tokens.set(actor.id, `zn_session=${token}`); }
    process.env.ZENTRA_NO_LISTEN = 'true'; const { bootstrap } = await import('../src/main.js'); app = await bootstrap(0);
    const base = (await app.getUrl()) + '/api/inventory/receipts';
    assert.equal((await fetch(base + '/' + committed.receiptId)).status, 401);
    for (const actor of [admin, operator]) { const response = await fetch(base + '/' + committed.receiptId, { headers: { Cookie: tokens.get(actor.id)! } }); assert.equal(response.status, 200); const body = await response.json(); assert.equal(body.item.receiptId, committed.receiptId); assert.equal(JSON.stringify(body).includes('idempotencyKey'), false); }
    assert.equal((await fetch(base + '/invalid-id', { headers: { Cookie: tokens.get(operator.id)! } })).status, 400);
    assert.equal((await fetch(base + '/' + randomUUID(), { headers: { Cookie: tokens.get(operator.id)! } })).status, 404);
    const attempt = await fetch(base + '/attempt', { headers: { Cookie: tokens.get(admin.id)!, 'Idempotency-Key': randomUUID() } });
    assert.equal(attempt.status, 200); assert.equal((await attempt.json()).state, 'unconfirmed');
    await db.query('UPDATE users SET active=false WHERE id=$1', [operator.id]);
    assert.equal((await fetch(base + '/' + committed.receiptId, { headers: { Cookie: tokens.get(operator.id)! } })).status, 401);
  } finally { try { await app?.close(); } finally { await db.onModuleDestroy(); } }
});
