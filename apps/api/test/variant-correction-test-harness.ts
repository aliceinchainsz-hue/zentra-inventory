import { testDatabasePort } from './integration-test-port.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import pg from 'pg';
import { Db, type Tx } from '../src/db.js';
import { CatalogService } from '../src/catalog.js';
import { settings } from '../src/config.js';
import type { Actor } from '../src/auth.js';
import type { VariantCorrectionInput } from '../src/variant-correction-input.js';

export const enabled = process.env.ZENTRA_INTEGRATION_TEST === 'true';
export type TestProduct = { id: string; version: number; variants: { id: string; sku: string; barcode: string; options: Record<string, string>; version: number }[] };
export async function isolated(run: (db: Db, catalog: CatalogService) => Promise<void>) {
  // Both configured and actual connection identity are mandatory. Never use the
  // normal local server (54329), a substituted reported port or the public schema.
  assert.equal(process.env.ZENTRA_INTEGRATION_TEST, 'true');
  assert.equal(settings.databaseUrl, process.env.DATABASE_URL);
  const configured = new URL(settings.databaseUrl);
  assert.equal(configured.hostname, '127.0.0.1'); assert.equal(configured.port, String(testDatabasePort(54339)));
  assert.match(configured.pathname, /^\/zentra_test_[0-9]+$/);
  const schema = `zn_variant_correction_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: settings.databaseUrl, max: 2 });
  let db: Db | undefined, created = false;
  try {
    const actual = (await admin.query('SELECT current_database() AS name,host(inet_server_addr()) AS host,inet_server_port() AS port')).rows[0];
    assert.match(actual.name, /^zentra_test_[0-9]+$/); assert.equal(actual.name, configured.pathname.slice(1));
    assert.equal(actual.host, '127.0.0.1'); assert.equal(actual.port, testDatabasePort(54339));
    await admin.query(`CREATE SCHEMA ${schema}`); created = true;
    db = Object.create(Db.prototype) as Db;
    Object.defineProperty(db, 'pool', { value: new pg.Pool({ connectionString: settings.databaseUrl, max: 12, options: `-c search_path=${schema}` }) });
    assert.equal((await db.query('SELECT current_schema() AS name')).rows[0].name, schema);
    const migrations = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(migrations)).filter(file => file.endsWith('.sql')).sort()) await db.query(await readFile(new URL(file, migrations), 'utf8'));
    await run(db, new CatalogService(db));
  } finally {
    try { await db?.onModuleDestroy(); } finally {
      assert.match(schema, /^zn_variant_correction_test_[0-9a-f]{32}$/);
      try { if (created) await admin.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await admin.end(); }
    }
  }
}
export async function user(db: Db, role: Actor['role'] = 'admin', active = true): Promise<Actor> {
  const actor: Actor = { id: randomUUID(), email: `${randomUUID()}@example.invalid`, name: 'VARIANT_CORRECTION test', role };
  await db.query('INSERT INTO users(id,email,name,password_hash,role,active) VALUES($1,$2,$3,$4,$5,$6)', [actor.id, actor.email, actor.name, 'not-a-login-hash', role, active]);
  return actor;
}
export async function fixture(catalog: CatalogService, actor: Actor): Promise<TestProduct> {
  return await catalog.create({ name: 'VARIANT_CORRECTION draft', brand: 'ZN', category: 'Test', modelCode: randomUUID(),
    variants: [{ sku: `MiXeD-${randomUUID()}`, barcode: `000AbC${randomUUID().slice(0, 12)}`, options: { size: '36', color: ' Mavi ' },
      priceCents: 1000, listPriceCents: 1200, vatRate: 10, origin: 'TR', initialStock: 0 }] }, actor, randomUUID()) as unknown as TestProduct;
}
export function correction(product: TestProduct, change: Partial<VariantCorrectionInput> = {}): VariantCorrectionInput {
  const variant = product.variants[0]!;
  return { sku: ` Corrected-${randomUUID()} `, barcode: `00New-${randomUUID().slice(0, 12)}`, options: { size: '38', color: ' Mavi ' },
    version: variant.version, productVersion: product.version, ...change };
}
export async function snapshot(db: Db) {
  const result: Record<string, unknown> = {};
  for (const table of ['products', 'variants', 'inventory_balances', 'inventory_movements', 'inventory_reservations', 'stock_issues',
    'sales', 'sale_lines', 'external_orders', 'external_packages', 'external_order_lines', 'channel_listings', 'sync_jobs', 'sync_dispatches',
    'integration_inbox', 'audit_logs', 'idempotency_records']) {
    result[table] = (await db.query(`SELECT * FROM ${table} ORDER BY row_to_json(${table})::text`)).rows;
  }
  return result;
}
export async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try { return await Promise.race([promise, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('VARIANT_CORRECTION concurrency latch timed out.')), 4000); })]); }
  finally { if (timer) clearTimeout(timer); }
}
/** Pause a real transaction after a matching PostgreSQL query has completed. */
export function pauseQuery(db: Db, pattern: RegExp, match?: (args: unknown[]) => boolean) {
  const original = db.tx, realTx = db.tx.bind(db);
  let reached!: () => void, release!: () => void, taken = false;
  const seen = new Promise<void>(resolve => { reached = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  db.tx = (async run => realTx(async client => run(new Proxy(client, { get(target, property) {
    if (property === 'query') return async (...args: unknown[]) => {
      const result = await Reflect.apply(target.query, target, args);
      if (!taken && typeof args[0] === 'string' && pattern.test(args[0]) && (!match || match(args))) { taken = true; reached(); await gate; }
      return result;
    };
    const value = Reflect.get(target, property); return typeof value === 'function' ? value.bind(target) : value;
  } }) as Tx))) as Db['tx'];
  return { seen, release, restore() { release(); db.tx = original; } };
}
/** Observe submission, including a real query currently blocked on a lock. */
export function observeQuery(db: Db, pattern: RegExp, match?: (args: unknown[]) => boolean) {
  const original = db.tx, realTx = db.tx.bind(db); let reached!: () => void;
  const seen = new Promise<void>(resolve => { reached = resolve; });
  db.tx = (async run => realTx(async client => run(new Proxy(client, { get(target, property) {
    if (property === 'query') return (...args: unknown[]) => {
      const result = Reflect.apply(target.query, target, args);
      if (typeof args[0] === 'string' && pattern.test(args[0]) && (!match || match(args))) reached();
      return result;
    };
    const value = Reflect.get(target, property); return typeof value === 'function' ? value.bind(target) : value;
  } }) as Tx))) as Db['tx'];
  return { seen, restore() { db.tx = original; } };
}
