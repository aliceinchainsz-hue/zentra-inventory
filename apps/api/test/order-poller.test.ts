import test, { before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../src/db.js';
import { settings } from '../src/config.js';
import { OrderPoller, nextOrderWindow, advanceOrderPage, historyFloor } from '../src/order-poller.js';
import type { OrderPollState } from '../src/order-poller.js';
import type { OrderStreamQuery } from '../src/channels/index.js';
import { syntheticIntegration } from './fixtures/integration-binding.js';

const DAY = 86400000;
const now = Date.UTC(2026, 9, 1, 12);
const cutoff = now - 3 * DAY;
function pending(): OrderPollState { return { version: 1, baselineAt: cutoff, completedThrough: cutoff, window: { start: cutoff, end: now - 5000, cursor: null, cursorHashes: [], pages: 0 }, nextAttemptAt: 0, failures: 0, lastError: null }; }

test('new windows overlap five seconds, freeze an end and never exceed fourteen days', () => {
  const result = nextOrderWindow(now - 20 * DAY, now - 25 * DAY, now);
  assert.equal(result.status, 'ready');
  assert.equal(result.window!.start, now - 20 * DAY - 5000);
  assert.equal(result.window!.end - result.window!.start, 14 * DAY);
  assert.equal(nextOrderWindow(now - 5000, cutoff, now).status, 'waiting');
});

test('three-month history floor handles month ends and never silently skips an inaccessible gap', () => {
  assert.equal(historyFloor(Date.UTC(2026, 4, 31)), Date.UTC(2026, 1, 28));
  assert.equal(nextOrderWindow(now - 100 * DAY, now - 101 * DAY, now).status, 'history_gap');
});

test('intermediate cursor pages cannot advance a completed watermark', () => {
  const state = pending();
  const more = advanceOrderPage(state, { content: [], hasMore: true, nextCursor: 'opaque-token', size: 200 }, now);
  assert.equal(more.completedThrough, cutoff);
  assert.equal(more.window!.start, state.window!.start); assert.equal(more.window!.end, state.window!.end);
  assert.equal(more.window!.cursor, 'opaque-token');
  const final = advanceOrderPage(more, { content: [], hasMore: false, nextCursor: null, size: 200 }, now + 5000);
  assert.equal(final.completedThrough, state.window!.end); assert.equal(final.window, null);
});

test('missing or cyclic cursors fail closed instead of marking a partial window complete', () => {
  const state = pending();
  assert.throws(() => advanceOrderPage(state, { content: [], hasMore: true, nextCursor: null, size: 200 }, now));
  const first = advanceOrderPage(state, { content: [], hasMore: true, nextCursor: 'same', size: 200 }, now);
  assert.throws(() => advanceOrderPage(first, { content: [], hasMore: true, nextCursor: 'same', size: 200 }, now));
  assert.equal(state.completedThrough, cutoff);
});

test('order polling is disabled without explicit opt-in and does not even acquire a database connection', async () => {
  const old = process.env.TRENDYOL_ORDER_INGEST_ENABLED;
  delete process.env.TRENDYOL_ORDER_INGEST_ENABLED;
  try { assert.equal((await new OrderPoller({} as Db).tick()).status, 'disabled'); }
  finally { if (old === undefined) delete process.env.TRENDYOL_ORDER_INGEST_ENABLED; else process.env.TRENDYOL_ORDER_INGEST_ENABLED = old; }
});

const integration = process.env.ZENTRA_INTEGRATION_TEST === 'true';
const db = new Db();
const seller = '123';
const stateKey = `trendyol_order_poll:stage:${seller}`;
const keys = [stateKey, `trendyol_order_cutover:${seller}`, 'trendyol_order_account_lock'];
const envKeys = ['TRENDYOL_ORDER_INGEST_ENABLED', 'TRENDYOL_SELLER_ID', 'TRENDYOL_API_KEY', 'TRENDYOL_API_SECRET', 'TRENDYOL_ENVIRONMENT', 'NODE_ENV'];
const oldEnvironment = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
let savedRows: Array<{ key: string; value: unknown }> = [];
before(async () => {
  if (!integration) return;
  assert.match(new URL(settings.databaseUrl).pathname, /^\/zentra_test_/);
  await syntheticIntegration(db);
  savedRows = (await db.query('SELECT key,value FROM system_state WHERE key=ANY($1::text[])', [keys])).rows as Array<{ key: string; value: unknown }>;
  process.env.TRENDYOL_ORDER_INGEST_ENABLED = 'true'; process.env.TRENDYOL_SELLER_ID = seller;
  process.env.TRENDYOL_API_KEY = 'test-only-key'; process.env.TRENDYOL_API_SECRET = 'test-only-secret';
  process.env.TRENDYOL_ENVIRONMENT = 'stage'; process.env.NODE_ENV = 'test';
});
beforeEach(async () => {
  if (!integration) return;
  await db.query('DELETE FROM system_state WHERE key=ANY($1::text[])', [keys]);
  process.env.TRENDYOL_ENVIRONMENT = 'stage';
});
after(async () => {
  if (integration) {
    await db.query('DELETE FROM system_state WHERE key=ANY($1::text[])', [keys]);
    for (const row of savedRows) await db.query('INSERT INTO system_state(key,value) VALUES($1,$2)', [row.key, JSON.stringify(row.value)]);
  }
  for (const [key, value] of Object.entries(oldEnvironment)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  await db.onModuleDestroy();
});
async function baseline() { await db.query('INSERT INTO system_state(key,value) VALUES($1,$2)', [`trendyol_order_cutover:${seller}`, JSON.stringify(cutoff)]); }
async function stored(): Promise<OrderPollState> { return (await db.query('SELECT value FROM system_state WHERE key=$1', [stateKey])).rows[0].value; }

test('postgres: absent opening baseline blocks network access', { skip: !integration }, async () => {
  let called = false;
  const poller = new OrderPoller(db, { now: () => now, clientFactory: () => ({ async getOrdersStream() { called = true; return { content: [], hasMore: false, nextCursor: null, size: 200 }; } }) });
  assert.equal((await poller.tick()).status, 'baseline_required'); assert.equal(called, false);
});

test('postgres: restart resumes the persisted cursor with identical filters and completes only the final page', { skip: !integration }, async () => {
  await baseline();
  let clock = now;
  const queries: OrderStreamQuery[] = [];
  const factory = () => ({ async getOrdersStream(query: OrderStreamQuery) {
    queries.push(query);
    return query.nextCursor ? { content: [], hasMore: false, nextCursor: null, size: 200 } : { content: [], hasMore: true, nextCursor: 'opaque-1', size: 200 };
  } });
  const first = new OrderPoller(db, { now: () => clock, clientFactory: factory });
  assert.equal((await first.tick()).status, 'page_processed');
  assert.equal((await stored()).completedThrough, cutoff);
  assert.equal((await first.tick()).status, 'waiting'); assert.equal(queries.length, 1);
  clock += 5000;
  const restarted = new OrderPoller(db, { now: () => clock, clientFactory: factory });
  assert.equal((await restarted.tick()).status, 'window_completed');
  assert.equal(queries[1]!.nextCursor, 'opaque-1');
  assert.equal(queries[0]!.lastModifiedStartDate, queries[1]!.lastModifiedStartDate);
  assert.equal(queries[0]!.lastModifiedEndDate, queries[1]!.lastModifiedEndDate);
  assert.equal((await stored()).completedThrough, now - 5000);
});

test('postgres: partial page failure preserves its cursor and does not persist customer data in errors', { skip: !integration }, async () => {
  await baseline();
  let calls = 0;
  let clock = now;
  const poller = new OrderPoller(db, { now: () => clock,
    clientFactory: () => ({ async getOrdersStream() { return { content: [{ id: 1 }, { id: 2 }], hasMore: false, nextCursor: null, size: 200 }; } }),
    orders: { async ingestProvider() { if (++calls === 2) throw new Error('private-customer@example.invalid'); return { id: 'safe-record', status: 'processed', duplicate: false }; } },
  });
  const failed = await poller.tick(); assert.equal(failed.status, 'failed'); assert.equal(failed.processed, 1);
  const state = await stored(); assert.equal(state.completedThrough, cutoff); assert.equal(state.window!.cursor, null);
  assert.doesNotMatch(JSON.stringify(state), /private-customer/);
  clock += 5000;
  assert.equal((await poller.tick()).status, 'window_completed'); assert.equal(calls, 4);
});

test('postgres: another worker owns the session lock and an environment switch cannot reuse the catalog', { skip: !integration }, async () => {
  await baseline();
  const poller = new OrderPoller(db, { now: () => now, clientFactory: () => ({ async getOrdersStream() { return { content: [], hasMore: false, nextCursor: null, size: 200 }; } }) });
  const connection = await db.pool.connect();
  try {
    await connection.query("SELECT pg_advisory_lock(hashtextextended('zentra-order-poller',0))");
    assert.equal((await poller.tick()).status, 'busy');
  } finally { await connection.query("SELECT pg_advisory_unlock(hashtextextended('zentra-order-poller',0))"); connection.release(); }
  assert.equal((await poller.tick()).status, 'window_completed');
  process.env.TRENDYOL_ENVIRONMENT = 'production';
  assert.equal((await poller.tick()).status, 'environment_mismatch');
});

test('postgres: changing a baseline cannot silently skip an already tracked period', { skip: !integration }, async () => {
  await baseline();
  let clock = now;
  const poller = new OrderPoller(db, { now: () => clock, clientFactory: () => ({ async getOrdersStream() { return { content: [], hasMore: false, nextCursor: null, size: 200 }; } }) });
  assert.equal((await poller.tick()).status, 'window_completed');
  await db.query('UPDATE system_state SET value=$2 WHERE key=$1', [`trendyol_order_cutover:${seller}`, JSON.stringify(cutoff + DAY)]);
  clock += 5000;
  assert.equal((await poller.tick()).status, 'baseline_changed');
});
