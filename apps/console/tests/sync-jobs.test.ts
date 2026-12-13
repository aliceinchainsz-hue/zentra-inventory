import test from 'node:test';
import assert from 'node:assert/strict';
import { canRetrySyncJob, readSyncBatchSummary, sendingSyncRetry, syncJobId, syncRetryAcknowledgement, syncRetryFailure, syncRetryScope } from '../lib/sync-jobs.ts';
import type { SyncJob } from '../lib/domain';

const summary = { itemCount: 2, successfulItemCount: 1, failedItemCount: 1, failedBarcodes: ['ZN-FAILED'], omittedFailedBarcodeCount: 0 };
const job = (overrides = {}): SyncJob => ({ id: '90000000-0000-4000-8000-000000000001', kind: 'publish', status: 'partial_failed', channel: 'trendyol', attempts: 1, createdAt: '2026-10-06T08:00:00Z', lastError: null, ...overrides });
test('staff retry eligibility matches exact server supported statuses and excludes uncertain/inflight/unknown and historical RETRY', () => {
  for (const status of ['blocked', 'failed', 'partial_failed', 'PARTIAL_FAILED']) assert.equal(canRetrySyncJob(status), true);
  for (const status of ['retry', 'retrying', 'pending', 'unknown', 'manual_review', 'processing', 'dispatching', 'polling', 'verifying', 'future', ' failed']) assert.equal(canRetrySyncJob(status), false);
  assert.equal(syncJobId(job().id), true); assert.equal(syncJobId('../foreign/retry'), false);
});
test('summary reader reconstructs only bounded validated counts and barcode fields', () => {
  assert.deepEqual(readSyncBatchSummary({ ...summary, failureReasons: ['Synthetic raw text'] }), summary);
  for (const value of [null, {}, { ...summary, itemCount: 3 }, { ...summary, failedItemCount: '1' }, { ...summary, failedBarcodes: ['..'] }, { ...summary, failedBarcodes: ['<private>'] }, { ...summary, omittedFailedBarcodeCount: 1 }]) assert.equal(readSyncBatchSummary(value), null);
  assert.equal(readSyncBatchSummary({ itemCount: 1, successfulItemCount: 1, failedItemCount: 0, failedBarcodes: [], omittedFailedBarcodeCount: 0 }, 'partial_failed'), null);
});
test('summary cap requires exact displayed/omitted counts and rejects duplicate or oversized barcode output', () => {
  const value = { itemCount: 61, successfulItemCount: 1, failedItemCount: 60, failedBarcodes: Array.from({ length: 50 }, (_, i) => `ZN-${i}`), omittedFailedBarcodeCount: 10 };
  assert.deepEqual(readSyncBatchSummary(value), value);
  assert.equal(readSyncBatchSummary({ ...value, omittedFailedBarcodeCount: 9 }), null);
  assert.equal(readSyncBatchSummary({ ...value, failedBarcodes: Array(50).fill('ZN-1') }), null);
  assert.equal(readSyncBatchSummary({ ...value, failedBarcodes: [...value.failedBarcodes, 'ZN-51'] }), null);
});
test('retry scope preserves whole-current-job semantics and separate read resume/uncertainty', () => {
  assert.match(syncRetryScope(job({ phase: 'poll', batchId: 'synthetic-batch', batchSummary: summary })), /tamamı yeniden hazırlanır.*yalnız başarısız barkodlar/);
  assert.match(syncRetryScope(job({ phase: 'verify', batchId: 'synthetic-batch' })), /yeni kanal gönderimi başlatılmaz/);
  assert.match(syncRetryScope(job({ phase: 'poll', batchId: 'synthetic-batch' })), /sürdürebilir.*Ayrıntı doğrulanamadı/);
});
test('sending, acknowledged pending/poll/verify and invalid ACK never assert final completion', () => {
  assert.equal(sendingSyncRetry().kind, 'sending');
  for (const state of ['pending', 'polling', 'verifying']) { const result = syncRetryAcknowledgement({ ok: true, state }); assert.equal(result.kind, 'acknowledged'); assert.match(result.message, /İşlem tamamlandı anlamına gelmez/); }
  for (const value of [null, {}, { ok: true, state: 'succeeded' }, { ok: false, state: 'pending' }, { ok: true, state: { toString: () => 'pending' } }]) assert.equal(syncRetryAcknowledgement(value).kind, 'unknown');
});
test('definite 4xx refusal stays distinct from lost response/5xx ambiguity and asks for a read before further dispatch', () => {
  for (const status of [400, 403, 409, 429]) assert.equal(syncRetryFailure(status).kind, 'rejected');
  for (const status of [0, 500, 503, undefined]) { const result = syncRetryFailure(status); assert.equal(result.kind, 'unknown'); assert.match(result.message, /kuyruğu yeniden okuyun.*Otomatik yeniden gönderim yapılmaz/); }
});
