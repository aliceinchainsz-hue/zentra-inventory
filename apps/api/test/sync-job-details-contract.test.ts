import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Db } from '../src/db.js';
import { SyncService } from '../src/sync.js';

test('actual jobs DTO performs one bounded read, exposes only validated stored batch summary and leaves rows untouched', async () => {
  const result = { batchRequestId: 'synthetic-batch', terminal: true, state: 'PARTIALLY_FAILED', status: 'COMPLETED', itemCount: 2, failedItemCount: 1,
    items: [{ barcode: 'ZN-FAILED', state: 'FAILED', failureReasons: ['Synthetic provider text never exposed'], requestItem: { private: 'Synthetic payload' } }, { barcode: 'ZN-OK', state: 'SUCCESS', failureReasons: [] }] };
  const rows = [result, null, { ...result, failedItemCount: 2 }].map((result, index) => ({ id: `synthetic-job-${index}`, channel: 'trendyol', kind: 'publish', status: 'partial_failed', phase: 'poll', attempts: 1,
    product_id: null, variant_id: null, target_version: 1, batch_id: 'synthetic-batch', last_error: null, next_attempt_at: '2026-10-06T08:00:00Z', created_at: '2026-10-06T07:00:00Z', updated_at: '2026-10-06T08:00:00Z', result }));
  const before = structuredClone(rows); let queries = 0;
  const db = { async query(sql: string) {
    queries++; const match = sql.match(/^SELECT ([a-z_,]+) FROM sync_jobs ORDER BY created_at DESC LIMIT 300$/); assert.ok(match);
    const columns = match[1].split(','); assert.ok(columns.includes('result')); assert.ok(!columns.includes('payload') && !columns.includes('dispatch_payload'));
    return { rows: rows.map(row => Object.fromEntries(columns.map(column => [column, row[column as keyof typeof row]]))) };
  }, async tx() { throw new Error('Jobs GET must never write'); } } as unknown as Db;
  const service = new SyncService(db, () => { throw new Error('Jobs GET must never contact a provider'); });
  const response = JSON.parse(JSON.stringify(await service.jobs()));
  assert.equal(queries, 1); assert.deepEqual(rows, before);
  assert.deepEqual(response.items[0].batchSummary, { itemCount: 2, successfulItemCount: 1, failedItemCount: 1, failedBarcodes: ['ZN-FAILED'], omittedFailedBarcodeCount: 0 });
  assert.ok(!Object.hasOwn(response.items[1], 'batchSummary') && !Object.hasOwn(response.items[2], 'batchSummary'));
  assert.doesNotMatch(JSON.stringify(response), /failureReasons|requestItem|Synthetic provider|Synthetic payload/);
});
