import 'reflect-metadata';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Db } from '../src/db.js';
import { apiRoot } from '../src/config.js';

const enabled = process.env.ZENTRA_INTEGRATION_TEST === 'true';
const db = new Db();
after(async () => db.onModuleDestroy());
async function variant(c: { query: Db['query'] }, balance: number) {
  const product = randomUUID(), id = randomUUID();
  await c.query("INSERT INTO products(id,name,brand,category,model_code,status) VALUES($1,'Migration fixture','ZN','Test',$2,'draft')", [product, randomUUID()]);
  await c.query("INSERT INTO variants(id,product_id,sku,barcode,options,price_cents,list_price_cents,vat_rate,origin) VALUES($1,$2,$3,$4,'{}',1000,1000,20,'TR')", [id, product, 'MIG-' + id, '000' + id.slice(0, 8)]);
  await c.query('INSERT INTO inventory_balances(variant_id,balance) VALUES($1,$2)', [id, balance]);
  return id;
}

test('INV-002: the database rejects a negative physical balance', { skip: !enabled }, async () => {
  const id = await variant(db, 1);
  await assert.rejects(db.query('UPDATE inventory_balances SET balance=-1 WHERE variant_id=$1', [id]), /inventory_balances_balance_nonnegative/);
});

test('INV-002: migration 019 reclassifies negative balances into open shortfalls without losing quantity', { skip: !enabled }, async () => {
  const sql = await readFile(resolve(apiRoot, 'migrations/019_nonnegative_balance.sql'), 'utf8');
  // Replay only the data reclassification part on a database that still has negative rows.
  const statements = sql.replace(/--[^\n]*\n/g, '\n').split(';').map(s => s.trim()).filter(Boolean)
    .filter(s => !/^ALTER TABLE stock_issues/.test(s) && !/ADD CONSTRAINT inventory_balances_balance_nonnegative/.test(s));
  assert.equal(statements.length, 3);
  await db.tx(async c => {
    await c.query('ALTER TABLE inventory_balances DROP CONSTRAINT inventory_balances_balance_nonnegative');
    const negative = await variant(c as never, -7), positive = await variant(c as never, 4);
    for (const statement of statements) await c.query(statement);
    const b = (await c.query('SELECT balance,suspended FROM inventory_balances WHERE variant_id=$1', [negative])).rows[0];
    assert.deepEqual(b, { balance: 0, suspended: true });
    const issue = (await c.query("SELECT kind,shortfall_quantity,shortfall_settled,resolved_at FROM stock_issues WHERE variant_id=$1", [negative])).rows;
    assert.deepEqual(issue, [{ kind: 'count_shortfall', shortfall_quantity: 7, shortfall_settled: 0, resolved_at: null }]);
    const moved = (await c.query("SELECT delta,balance_after FROM inventory_movements WHERE variant_id=$1 AND kind='shortfall_reclassified'", [negative])).rows;
    assert.deepEqual(moved, [{ delta: 7, balance_after: 0 }]);
    assert.equal((await c.query('SELECT balance FROM inventory_balances WHERE variant_id=$1', [positive])).rows[0].balance, 4);
    assert.equal((await c.query('SELECT count(*)::int AS n FROM stock_issues WHERE variant_id=$1', [positive])).rows[0].n, 0);
    await c.query('ALTER TABLE inventory_balances ADD CONSTRAINT inventory_balances_balance_nonnegative CHECK (balance >= 0)');
    throw Object.assign(new Error('rollback'), { rollback: true });
  }).catch(error => { if (!(error as { rollback?: boolean }).rollback) throw error; });
});
