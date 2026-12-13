import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeJobBatch } from '../src/sync-job-summary.js';

const batch = (failed = 1, succeeded = 1) => ({ batchRequestId: 'synthetic-batch', terminal: true, status: 'COMPLETED',
  state: failed === 0 ? 'SUCCEEDED' : succeeded === 0 ? 'FAILED' : 'PARTIALLY_FAILED', itemCount: failed + succeeded, failedItemCount: failed,
  items: Array.from({ length: failed + succeeded }, (_, index) => ({ barcode: `ZN-${index}`, state: index < failed ? 'FAILED' : 'SUCCESS', failureReasons: index < failed ? ['Synthetic raw provider text must never be exposed'] : [], requestItem: { private: 'Synthetic request body must never be exposed' } })) });

test('stored terminal batch projection reports exact counts/barcodes without raw provider or request fields', () => {
  const source = batch(), before = structuredClone(source), summary = summarizeJobBatch(source, 'synthetic-batch');
  assert.deepEqual(summary, { itemCount: 2, successfulItemCount: 1, failedItemCount: 1, failedBarcodes: ['ZN-0'], omittedFailedBarcodeCount: 0 });
  assert.deepEqual(source, before);
  assert.doesNotMatch(JSON.stringify(summary), /provider|requestItem|private|failureReasons|batchRequestId/);
});
test('all-failed and all-successful stored batches remain distinct complete outcomes', () => {
  assert.equal(summarizeJobBatch(batch(2, 0), 'synthetic-batch')?.failedItemCount, 2);
  assert.deepEqual(summarizeJobBatch(batch(0, 2), 'synthetic-batch')?.failedBarcodes, []);
});
test('failed barcode output is bounded at50 and omitted count is explicit', () => {
  const summary = summarizeJobBatch(batch(60, 1), 'synthetic-batch');
  assert.equal(summary?.itemCount, 61); assert.equal(summary?.failedItemCount, 60);
  assert.equal(summary?.failedBarcodes.length, 50); assert.equal(summary?.omittedFailedBarcodeCount, 10);
});
test('missing, nonterminal, mismatched batch/count/state and unsafe or duplicate barcodes fail closed', () => {
  const cases: unknown[] = [null, {}, { ...batch(), terminal: false }, { ...batch(), status: 'IN_PROGRESS' }, { ...batch(), batchRequestId: 'foreign-batch' },
    { ...batch(), itemCount: 3 }, { ...batch(), failedItemCount: 0 }, { ...batch(), state: 'SUCCEEDED' }, { ...batch(), failedItemCount: '1' },
    ...[null, '.', '..', '<private>', 'x'.repeat(41), 'ZN-1'].map(barcode => { const value = batch(); value.items[0].barcode = barcode as string; return value; }),
    { ...batch(), items: [{ barcode: 'ZN-0', state: { toString: () => 'SUCCESS' } }] }];
  for (const value of cases) assert.equal(summarizeJobBatch(value, 'synthetic-batch'), null);
  assert.equal(summarizeJobBatch(batch(), null), null);
  const contradictory = batch(); contradictory.items[1].failureReasons = ['Synthetic failed success']; assert.equal(summarizeJobBatch(contradictory, 'synthetic-batch'), null);
  assert.equal(summarizeJobBatch(batch(0, 2), 'synthetic-batch', 'partial_failed'), null);
});
test('oversized batches are rejected before any item scan; Unicode barcodes preserve exact bytes', () => {
  const items = new Array(1001); Object.defineProperty(items, 0, { get() { throw new Error('Must not scan an oversized batch'); } });
  assert.equal(summarizeJobBatch({ ...batch(), items, itemCount: 1001 }, 'synthetic-batch'), null);
  const value = batch(); value.items[0].barcode = 'Öğe_İ-1';
  assert.deepEqual(summarizeJobBatch(value, 'synthetic-batch')?.failedBarcodes, ['Öğe_İ-1']);
});
test('approved content batches report bounded content identities without inventing barcode failures',()=>{
 const value={batchRequestId:'synthetic-content',terminal:true,status:'COMPLETED',state:'PARTIALLY_FAILED',itemCount:61,failedItemCount:60,items:Array.from({length:61},(_,i)=>({barcode:null,contentId:i+1,state:i<60?'FAILED':'SUCCESS',failureReasons:i<60?['Sanitized provider rejection']:[]}))};
 const summary=summarizeJobBatch(value,'synthetic-content');assert.equal(summary?.failedItemCount,60);assert.equal(summary?.successfulItemCount,1);assert.deepEqual(summary?.failedBarcodes,[]);assert.equal(summary?.failedContentIds?.length,50);assert.equal(summary?.omittedFailedContentIdCount,10);assert.equal(summary?.omittedFailedBarcodeCount,0);
 value.items[1]!.contentId=1;assert.equal(summarizeJobBatch(value,'synthetic-content'),null);
});
