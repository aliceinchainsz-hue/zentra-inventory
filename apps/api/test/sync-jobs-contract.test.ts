import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Db } from '../src/db.js';
import { SyncService } from '../src/sync.js';
import { statusText } from '../../console/lib/domain.js';

function fixture(channels: string[]) {
  const rows = channels.map((channel, index) => ({
    id: `job-${index}`, channel, kind: channel === 'website' ? 'catalog_snapshot' : 'price',
    product_id: channel === 'website' ? null : `product-${index}`, variant_id: channel === 'website' ? null : `variant-${index}`,
    status: index === 0 ? 'blocked' : 'unknown', phase: 'prepare', attempts: index + 1,
    target_version: 4, batch_id: null, last_error: 'Preserved queue evidence',
    next_attempt_at: '2026-10-05T02:00:00.000Z', created_at: '2026-10-05T01:00:00.000Z', updated_at: '2026-10-05T01:30:00.000Z',
    result: { providerRaw: 'synthetic-private-provider-result' },
    dispatch_token: index === 0 ? null : 'synthetic-private-dispatch-token',
    payload: { privateRequest: 'synthetic-private-request' },
  }));
  let queries = 0;
  const db = {
    async query(sql: string) {
      queries++;
      const projection = sql.match(/^SELECT ([a-z_,]+) FROM sync_jobs ORDER BY created_at DESC LIMIT 300$/);
      assert.ok(projection, 'Job listing must remain a single bounded read');
      const selected = projection[1].split(',');
      return { rows: rows.map(row => Object.fromEntries(selected.map(key => [key, row[key as keyof typeof row]]))) };
    },
    async tx() { throw new Error('Job listing must not write'); },
  } as unknown as Db;
  return { rows, service: new SyncService(db, () => { throw new Error('Job listing must not contact a provider'); }), queryCount: () => queries };
}

test('sync jobs DTO preserves each stored channel and the console can render its label', async () => {
  const own = fixture(['trendyol', 'website', 'future_channel']);
  const before = structuredClone(own.rows);
  const response = JSON.parse(JSON.stringify(await own.service.jobs()));
  assert.equal(own.queryCount(), 1);
  assert.deepEqual(own.rows, before);
  assert.deepEqual(response.items.map((job: { channel: string }) => job.channel), ['trendyol', 'website', 'future_channel']);
  assert.deepEqual(response.items.map((job: { channel: string }) => statusText(job.channel)), ['Trendyol', 'Web sitesi', 'future_channel']);
  for (const [index, job] of response.items.entries()) {
    const row = before[index];
    assert.deepEqual(job, {
      id: row.id, kind: row.kind, channel: row.channel, productId: row.product_id, variantId: row.variant_id,
      status: row.status, phase: row.phase, attempts: row.attempts, targetVersion: row.target_version,
      batchId: row.batch_id, lastError: row.last_error, nextAttemptAt: row.next_attempt_at,
      createdAt: row.created_at, updatedAt: row.updated_at,
      canRetry: index === 0, canCancel: index === 0,
    });
    assert.equal(Object.hasOwn(job, 'result'), false);
    assert.equal(Object.hasOwn(job, 'dispatch_token'), false);
    assert.equal(Object.hasOwn(job, 'dispatchToken'), false);
    assert.equal(Object.hasOwn(job, 'payload'), false);
    assert.equal(typeof statusText(job.status), 'string');
  }
  assert.equal(JSON.stringify(response).includes('synthetic-private-'), false);
});

test('sync jobs empty queue remains a single read without provider or mutation calls', async () => {
  const own = fixture([]);
  assert.deepEqual(await own.service.jobs(), { items: [] });
  assert.equal(own.queryCount(), 1);
});
