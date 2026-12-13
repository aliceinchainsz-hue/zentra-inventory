import test from 'node:test';
import assert from 'node:assert/strict';
import { assertOwnedRecordsLive, confirmOwnedReadiness, closeOwnedRecords, shutdownOwnedLifecycle } from './sample-preview-lifecycle.mjs';

const fixture = () => ['sample-api', 'sample-expiry', 'sample-store', 'sample-console'].map((name, index) => ({ name, child: { pid: index + 101, exitCode: null, signalCode: null }, owned: { closed: false }, controlReady: true, identityReady: true, identityExpected: { name, run: 'owned-fixture' } }));
const isClosed = owned => owned.closed;

test('an earlier API or expiry exit prevents the final readiness handoff', async () => {
  for (const failedIndex of [0, 1]) {
    const records = fixture();
    await assert.rejects(confirmOwnedReadiness(records, isClosed, async record => {
      if (record.name === 'sample-console') { records[failedIndex].child.exitCode = 1; records[failedIndex].owned.closed = true; }
      return { ...record.identityExpected };
    }), /ended or lost readiness/);
  }
});

test('complete readiness requires each exact live child, IPC readiness, and current HTTP identity', async () => {
  await confirmOwnedReadiness(fixture(), isClosed, async record => record.identityExpected);
  for (const change of [record => { record.controlReady = false; }, record => { record.identityReady = false; }, record => { record.child.signalCode = 'unexpected-fixture'; }, record => { record.owned.closed = true; }]) {
    const records = fixture(); change(records[0]); assert.throws(() => assertOwnedRecordsLive(records, isClosed, { complete: true }), /lost readiness/);
  }
  await assert.rejects(confirmOwnedReadiness(fixture(), isClosed, async record => ({ ...record.identityExpected, run: 'foreign' })), /identity mismatch/);
  assert.throws(() => assertOwnedRecordsLive(fixture().slice(1), isClosed, { complete: true }), /four exact/);
});

test('stop and log failures preserve their errors while all remaining owned stops still run', async () => {
  const records = fixture(), calls = [], stopError = new Error('owned graceful close failed'), evidenceError = new Error('private log write failed');
  const result = await closeOwnedRecords(records, async owned => { calls.push(`stop:${records.find(record => record.owned === owned).name}`); owned.closed = true; if (owned === records[3].owned) throw stopError; }, isClosed, async record => { calls.push(`log:${record.name}`); if (record === records[3]) throw evidenceError; });
  assert.deepEqual(result.errors, [stopError, evidenceError]); assert.deepEqual(result.unclosed, []);
  assert.deepEqual(calls.filter(value => value.startsWith('stop:')), ['stop:sample-console', 'stop:sample-store', 'stop:sample-expiry', 'stop:sample-api']);
});

test('a live child or unconfirmed ownership remains blocked despite evidence failures', async () => {
  const records = fixture(), failure = new Error('evidence failure');
  const result = await closeOwnedRecords(records, async owned => { if (owned !== records[0].owned) owned.closed = true; }, owned => { if (owned === records[1].owned) throw new Error('ownership unconfirmed'); return owned.closed; }, async () => { throw failure; });
  assert.deepEqual(result.unclosed, [records[0], records[1]]); assert.equal(result.errors.length, 5);
});

test('retention precedes every shutdown operation and no evidence failure releases a live owner', async () => {
  const records = fixture(), calls = []; let retained = false, released = false;
  await assert.rejects(shutdownOwnedLifecycle(records, {
    retain: () => { retained = true; calls.push('retain'); },
    stopOwned: async owned => { assert.equal(retained, true); calls.push('stop'); if (owned !== records[0].owned) owned.closed = true; },
    isClosed,
    writeLog: async () => { assert.equal(retained, true); calls.push('log'); throw new Error('log write failed'); },
    publish: async () => { calls.push('publish'); throw new Error('state write failed'); },
    release: async () => { released = true; },
  }), /lease preserved/);
  assert.equal(calls[0], 'retain'); assert.equal(calls.filter(value => value === 'stop').length, 4); assert.equal(released, false);
});

test('all confirmed closed owners permit lease release while aggregated failures remain visible', async () => {
  const records = fixture(), failure = new Error('failed log'); let releases = 0;
  await assert.rejects(shutdownOwnedLifecycle(records, {
    retain: () => {}, stopOwned: async owned => { owned.closed = true; }, isClosed,
    writeLog: async record => { if (record === records[0]) throw failure; }, publish: async () => {}, release: async () => { releases++; },
  }), error => { assert.equal(error.name, 'AggregateError'); assert.deepEqual(error.errors, [failure]); return true; });
  assert.equal(releases, 1);
});
