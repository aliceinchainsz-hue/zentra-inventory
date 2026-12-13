import 'reflect-metadata';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Db } from '../src/db.js';
import { DatabaseCredentialVault } from '../src/database-credential-vault.js';
import { RuntimeApprovedV2Adapter, VaultTrendyolRuntime } from '../src/channel-runtime.js';
import { ZENTRA_COMPANY_ID } from '../src/company-boundary.js';
import { syntheticIntegration } from './fixtures/integration-binding.js';
import { SyncService } from '../src/sync.js';
import { InventoryService } from '../src/inventory.js';
import { CatalogService } from '../src/catalog.js';
import { OrderService } from '../src/orders.js';
import { AmbiguousWriteError, TrendyolClient } from '../src/channels/index.js';
import type { TrendyolSettings, BatchResult } from '../src/channels/index.js';
import type { Actor } from '../src/auth.js';

const enabled = process.env.ZENTRA_INTEGRATION_TEST === 'true', db = new Db();
const identity = { companyId: ZENTRA_COMPANY_ID, environment: 'stage' as const, sellerId: '123' };
const actor: Actor = { id: randomUUID(), email: 'runtime-owner@example.invalid', name: 'Synthetic runtime owner', role: 'admin' };
const master = Buffer.alloc(32, 91), cutoff = Date.now() - 3600000;
let vault: DatabaseCredentialVault, runtime: VaultTrendyolRuntime, configuration: TrendyolSettings | undefined;
let reads = 0, writes = 0, destroyed = 0, quantity = 0, ambiguous = false;
const completedBatch: BatchResult = { batchRequestId: 'synthetic-batch', state: 'SUCCEEDED', terminal: true, status: 'COMPLETED', items: [], failedItemCount: 0, itemCount: 1 };
let barcode = '';
before(async () => {
  if (!enabled) return;
  await syntheticIntegration(db);
  await db.query("INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,'synthetic-no-login','admin')", [actor.id, actor.email, actor.name]);
  vault = new DatabaseCredentialVault(db, { identity, activeKeyId: 'synthetic-runtime', keys: new Map([['synthetic-runtime', master]]), verifiedHttps: () => true });
  runtime = new VaultTrendyolRuntime(db, vault, input => {
    configuration = input;
    return {
      async getCategories() { await input.beforeRequest?.(); reads++; return { categories: [] }; },
      async getApprovedProducts() { await input.beforeRequest?.(); reads++; return { content: [], nextPageToken: null }; },
      async getProduct(value: string) { await input.beforeRequest?.(); reads++; return { barcode: value, approved: true, archived: false, contentId: 1, listingId: 'synthetic-listing', state: 'ON_SALE' }; },
      async getInventoryAndPrice() { await input.beforeRequest?.(); reads++; return { content: [{ variants: [{ barcode, quantity }] }] }; },
      async updateInventory(items: { barcode: string; quantity: number }[]) { await input.beforeRequest?.(); writes++; if (ambiguous) throw new AmbiguousWriteError(); quantity = items[0]!.quantity; return { batchRequestId: 'synthetic-batch' }; },
      async getBatch() { await input.beforeRequest?.(); reads++; return completedBatch; },
      destroy() { destroyed++; },
    } as unknown as TrendyolClient;
  });
});
after(async () => { runtime?.close(); vault?.destroy(); master.fill(0); await db.onModuleDestroy(); });
const grant = async (overrides: Record<string, unknown> = {}) => runtime.authorize({ version: (await runtime.status()).version,
  readsEnabled: true, writesEnabled: true, ordersEnabled: true, cutoverAt: cutoff, reviewedAccount: true,
  reviewedExternalAccess: true, reviewedLiveWrites: true, reviewedOrderStockEffects: true, ...overrides }, actor, randomUUID());
async function freshOrders() { await db.query('INSERT INTO system_state(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value', ['trendyol_order_poll:stage:123', JSON.stringify({ version: 1, baselineAt: cutoff, completedThrough: Date.now(), window: null, nextAttemptAt: 0, failures: 0, lastError: null })]); }
async function due(id: string) { await db.query('UPDATE sync_jobs SET next_attempt_at=now() WHERE id=$1', [id]); }
async function job(id: string) { return (await db.query('SELECT * FROM sync_jobs WHERE id=$1', [id])).rows[0]; }
async function fixture() {
  const code = 'RUNTIME-' + randomUUID().slice(0, 12); barcode = code;
  const product = await new CatalogService(db).create({ name: 'Synthetic runtime dress', description: 'Synthetic only', brand: 'ZN', category: 'Elbise', modelCode: code,
    images: ['https://images.example.com/synthetic.jpg'], variants: [{ sku: code, barcode: code, priceCents: 1000, initialStock: 20 }] }, actor, randomUUID());
  await db.query("UPDATE products SET trendyol_desired=true,status='active' WHERE id=$1", [product.id]);
  return { productId: String(product.id), variantId: String((product.variants as { id: string }[])[0]!.id) };
}

test('runtime is default-off, and saving an encrypted key alone cannot contact the provider', { skip: !enabled }, async () => {
  assert.equal((await runtime.status()).authorized, false);
  await assert.rejects(runtime.withClient('read', c => c.getCategories()));
  const challenge = await vault.prepare(actor.id, 0);
  await vault.submit({ ...identity, actorId: actor.id, challengeId: challenge.challengeId, version: 0, action: 'store', apiKey: 'synthetic-runtime-key', apiSecret: 'synthetic-runtime-secret' });
  const state = await runtime.status(); assert.equal(state.credentialsConfigured, true); assert.equal(state.readsEnabled, false);
  assert.equal(reads, 0); assert.equal(writes, 0); assert.equal(configuration, undefined);
});

test('runtime requires explicit separate read/write/order reviews and opening cutoff; grant retries are idempotent', { skip: !enabled }, async () => {
  await assert.rejects(grant({ reviewedLiveWrites: false }));
  await assert.rejects(grant({ cutoverAt: undefined }));
  const key = randomUUID(), input = { version: 0, readsEnabled: true, writesEnabled: false, ordersEnabled: false, reviewedAccount: true, reviewedExternalAccess: true };
  const [first, second] = await Promise.all([runtime.authorize(input, actor, key), runtime.authorize(input, actor, key)]);
  assert.deepEqual(first, second); assert.equal((await runtime.status()).version, 1);
  await assert.rejects(runtime.authorize({ ...input, readsEnabled: false }, actor, key));
  await runtime.withClient('read', c => c.getCategories());
  assert.equal(configuration!.key, 'synthetic-runtime-key'); assert.equal(configuration!.secret, 'synthetic-runtime-secret');
  assert.equal(process.env.TRENDYOL_API_KEY, ''); assert.equal(process.env.TRENDYOL_API_SECRET, '');
  assert.equal(destroyed, 1); assert.equal(reads, 1); assert.equal(writes, 0);
});

test('pause, role revocation, recovery and shutdown prevent scoped use; approved read adapter fails closed', { skip: !enabled }, async () => {
  const adapter = new RuntimeApprovedV2Adapter(runtime);
  assert.equal(await adapter.available(), true);
  await runtime.pause(true, actor, randomUUID()); assert.equal(await adapter.available(), false);
  await assert.rejects(runtime.withClient('read', c => c.getCategories()));
  await runtime.pause(false, actor, randomUUID());
  await db.query("UPDATE users SET role='operator' WHERE id=$1", [actor.id]);
  assert.equal((await runtime.status()).authorized, false); await assert.rejects(runtime.withClient('read', c => c.getCategories()));
  await db.query("UPDATE users SET role='admin' WHERE id=$1", [actor.id]);
  await db.query("INSERT INTO system_state(key,value) VALUES('recovery_mode','true') ON CONFLICT(key) DO UPDATE SET value='true'");
  assert.equal((await runtime.status()).reason, 'recovery_mode'); await assert.rejects(grant());
  await db.query("UPDATE system_state SET value='false' WHERE key='recovery_mode'");
  await grant();
  const changed = new VaultTrendyolRuntime(db, { identity: { ...identity, sellerId: '456' }, withCredentials: async () => { throw new Error('must-not-decrypt'); } });
  await assert.rejects(changed.status()); changed.close();
});

test('runtime write/order authorization uses fresh capabilities instead of a cached administrator Actor', { skip: !enabled }, async () => {
  try { await db.query('UPDATE users SET capability_overrides=$2 WHERE id=$1',[actor.id,JSON.stringify({'channel.publish':false,'stock.adjust':false})]);
    assert.equal((await runtime.status()).writesEnabled,false);assert.equal((await runtime.status()).ordersEnabled,false);
    await assert.rejects(runtime.withClient('write',c=>c.updateInventory([{barcode:'SYNTHETIC',quantity:0}])));await assert.rejects(runtime.pause(false,actor,randomUUID()));
    await assert.rejects(grant());
    await grant({writesEnabled:false,ordersEnabled:false});
  } finally { await db.query('UPDATE users SET capability_overrides=NULL WHERE id=$1',[actor.id]); }
  await grant();
});
test('read/order credential callbacks cannot obtain a write-enabled client even under a full grant',{skip:!enabled},async()=>{await runtime.withClient('read',c=>c.getCategories());assert.equal(configuration!.writesEnabled,false);await runtime.withClient('orders',c=>c.getCategories());assert.equal(configuration!.writesEnabled,false);});
test('website-only local activation cannot revive an existing full Trendyol grant',{skip:!enabled},async()=>{const closed=new VaultTrendyolRuntime(db,vault,()=>{throw Error('must-not-create-client');},{activationAllowed:()=>false});const status=await closed.status();assert.equal(status.reason,'local_activation_required');assert.equal(status.readsEnabled,false);assert.equal(status.writesEnabled,false);assert.equal(status.ordersEnabled,false);await assert.rejects(closed.withClient('read',c=>c.getCategories()));await assert.rejects(closed.authorize({version:status.version,readsEnabled:true,writesEnabled:false,ordersEnabled:false,reviewedAccount:true,reviewedExternalAccess:true},actor,randomUUID()));closed.close();});

test('allocation increase has one fenced stock batch, observed readback and no duplicate write', { skip: !enabled }, async () => {
  const f = await fixture(); quantity = 0; await freshOrders();
  await new InventoryService(db).allocate(f.variantId, { quantity: 8, reason: 'Synthetic channel allocation' }, actor, randomUUID());
  const id = String((await db.query("SELECT id FROM sync_jobs WHERE variant_id=$1 AND kind='allocation_increase'", [f.variantId])).rows[0].id);
  const sync = new SyncService(db, undefined, runtime), beforeWrites = writes;
  await Promise.all([sync.tick(), sync.tick()]); assert.equal(writes, beforeWrites + 1); assert.equal((await job(id)).status, 'polling');
  await due(id); await sync.tick(); assert.equal((await job(id)).status, 'verifying');
  await freshOrders(); await due(id); await sync.tick(); assert.equal((await job(id)).status, 'succeeded');
  assert.equal((await db.query('SELECT observed_quantity FROM channel_listings WHERE variant_id=$1', [f.variantId])).rows[0].observed_quantity, 8);
  await sync.tick(); assert.equal(writes, beforeWrites + 1);
});

test('allocation reduction waits for post-dispatch orders and releases only the reconciled difference once', { skip: !enabled }, async () => {
  const row = (await db.query('SELECT v.id,v.product_id,v.barcode FROM variants v WHERE barcode=$1', [barcode])).rows[0];
  const sync = new SyncService(db, undefined, runtime); await freshOrders();
  await new InventoryService(db).allocate(row.id, { quantity: 3, reason: 'Synthetic lower channel limit' }, actor, randomUUID());
  const id = String((await db.query("SELECT id FROM sync_jobs WHERE variant_id=$1 AND kind='allocation_reduce' ORDER BY created_at DESC LIMIT 1", [row.id])).rows[0].id);
  await sync.tick(); assert.equal(quantity, 3); await due(id); await sync.tick();
  await db.query('UPDATE system_state SET value=$2 WHERE key=$1', ['trendyol_order_poll:stage:123', JSON.stringify({ baselineAt: cutoff, completedThrough: cutoff, failures: 0, lastError: null })]);
  await due(id); await sync.tick(); assert.equal((await job(id)).status, 'verifying');
  assert.equal((await db.query('SELECT allocated FROM inventory_balances WHERE variant_id=$1', [row.id])).rows[0].allocated, 8);
  await new OrderService(db).ingest({ sellerId: '123', orderNumber: 'SYNTHETIC-RUNTIME-ORDER', packageId: 'SYNTHETIC-RUNTIME-PACKAGE', status: 'Created',
    lastModifiedAt: Date.now(), orderDate: Date.now(), createdBy: 'order-creation', originPackageIds: [],
    lines: [{ lineId: 'synthetic-runtime-line', barcode, quantity: 1, status: 'Created', unitPriceCents: 1000 }] });
  quantity = 2; await freshOrders(); await due(id); await sync.tick(); assert.equal((await job(id)).status, 'succeeded');
  const balance = (await db.query('SELECT balance,allocated FROM inventory_balances WHERE variant_id=$1', [row.id])).rows[0]; assert.deepEqual(balance, { balance: 19, allocated: 2 });
  assert.equal((await db.query("SELECT count(*)::int AS n FROM inventory_movements WHERE variant_id=$1 AND kind='allocation_release' AND reference=$2", [row.id, id])).rows[0].n, 1);
  await sync.tick(); assert.deepEqual((await db.query('SELECT balance,allocated FROM inventory_balances WHERE variant_id=$1', [row.id])).rows[0], balance);
});

test('unknown stock write keeps the physical hold and cannot be cancelled or blindly retried', { skip: !enabled }, async () => {
  const f = await fixture(); quantity = 0; ambiguous = true; await freshOrders();
  await new InventoryService(db).allocate(f.variantId, { quantity: 5, reason: 'Synthetic unknown write' }, actor, randomUUID());
  const id = String((await db.query("SELECT id FROM sync_jobs WHERE variant_id=$1 AND kind='allocation_increase'", [f.variantId])).rows[0].id);
  const sync = new SyncService(db, undefined, runtime), beforeWrites = writes;
  await sync.tick(); assert.equal((await job(id)).status, 'unknown'); assert.equal(writes, beforeWrites + 1);
  assert.equal((await db.query('SELECT allocated FROM inventory_balances WHERE variant_id=$1', [f.variantId])).rows[0].allocated, 5);
  assert.equal((await sync.batch({ ids: [id] }, 'retry', actor, randomUUID())).rejected, 1);
  assert.equal((await sync.batch({ ids: [id] }, 'cancel', actor, randomUUID())).rejected, 1);
  await sync.tick(); assert.equal(writes, beforeWrites + 1); ambiguous = false;
});

test('queue pause retains unsent work and duplicate batch cancellation cannot remove records or free stock', { skip: !enabled }, async () => {
  const f = await fixture(); quantity = 0; await freshOrders();
  await new InventoryService(db).allocate(f.variantId, { quantity: 4, reason: 'Synthetic cancellable hold' }, actor, randomUUID());
  const id = String((await db.query("SELECT id FROM sync_jobs WHERE variant_id=$1 AND kind='allocation_increase'", [f.variantId])).rows[0].id), sync = new SyncService(db, undefined, runtime);
  await sync.pause(true, actor, randomUUID()); const before = writes; await sync.tick(); assert.equal(writes, before); assert.equal((await job(id)).status, 'pending');
  const key = randomUUID(), result = await sync.batch({ ids: [id] }, 'cancel', actor, key); assert.deepEqual(await sync.batch({ ids: [id] }, 'cancel', actor, key), result);
  assert.equal(result.items[0]!.allocationHeld, true); assert.equal((await job(id)).status, 'cancelled');
  assert.equal((await db.query('SELECT allocated FROM inventory_balances WHERE variant_id=$1', [f.variantId])).rows[0].allocated, 4);
  await sync.pause(false, actor, randomUUID()); runtime.close(); assert.equal((await runtime.status()).reason, 'runtime_shutdown');
  await assert.rejects(runtime.withClient('read', c => c.getCategories()));
});
