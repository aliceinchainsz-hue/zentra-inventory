import assert from 'node:assert/strict';
import test from 'node:test';
import { BACKUP_INPUT_PINS, BACKUP_TABLES, BackupProofError, assertSnapshotEqual, assertSourcePins, canonicalJson, capsuleProjection, childConfirmed, childOutcome, databaseSnapshot, requestProjection, restoredNameFromOutput, restoredSystemStateRows, rowsFingerprint, sha256, snapshotProjection, tableRowsSql, type BackupCapsule, type ChildProof } from '../src/backup-proof.js';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const sourceDigest = 'a'.repeat(64);
const request = requestProjection({ format: 1, runId: id(1), sourceDigest, fixtureDatabase: 'zentra_test_1790000000000' });
function fixture() {
  const rows: Record<string, string[]> = Object.fromEntries(BACKUP_TABLES.map(table => [table, []]));
  rows.system_state = ['{"key":"recovery_mode","value":false}', '{"key":"worker_heartbeat","value":null}'];
  rows.sessions = ['{"token_hash":"private-test-hash","created_at":"2026-10-02T00:00:00.123456+00:00"}'];
  rows.inventory_movements = ['{"id":"' + id(20) + '","delta":2,"created_at":"2026-10-02T00:00:00.123456+00:00"}'];
  rows.idempotency_records = ['{"request_hash":"original-hash","response":{"afterVersion":5}}'];
  rows.schema_migrations = ['{"name":"001_core.sql","checksum":"' + 'b'.repeat(64) + '"}'];
  const schema = ['{"kind":"trigger","name":"ledger_immutable","definition":"BEFORE UPDATE OR DELETE"}'];
  const original = databaseSnapshot(request.fixtureDatabase, rows, schema);
  const restoredRows: Record<string, string[]> = { ...rows, sessions: [], system_state: restoredSystemStateRows(rows.system_state) };
  const restoredExpected = databaseSnapshot(request.fixtureDatabase, restoredRows, schema);
  const capsule: BackupCapsule = { ...request, actor: { id: id(2), role: 'admin', email: 'restore@example.invalid', name: 'Fake non-login fixture' }, productId: id(3), primaryVariantId: id(4), receiptVariantIds: [id(5), id(6)], safety: 2, safetyKey: id(7), receipt: { id: id(8), key: id(9), expected: { item: { receiptId: id(8) } } }, price: { variantId: id(5), key: id(10), expected: { state: 'committed' } }, metadata: { productId: id(3), key: id(11), expected: { state: 'committed' } }, checkout: { id: id(12), token: 'c'.repeat(64), expected: { status: 'paid' } }, original, restoredExpected, restoreFacts: { systemStateRows: rows.system_state } };
  return { rows, restoredRows, schema, capsule };
}
const rejects = (fn: () => unknown, code: string) => assert.throws(fn, (error: unknown) => error instanceof BackupProofError && error.code === code);

test('native PostgreSQL row text distinguishes microseconds that Date would collapse', () => {
  const a = ['{"created_at":"2026-10-02T00:00:00.123456+00:00"}'], b = ['{"created_at":"2026-10-02T00:00:00.123457+00:00"}'];
  assert.equal(new Date(JSON.parse(a[0]).created_at).getTime(), new Date(JSON.parse(b[0]).created_at).getTime());
  assert.notEqual(rowsFingerprint(a).sha256, rowsFingerprint(b).sha256);
});
test('readback comparison preserves ordinary JSON Date serialization without parsing native row text', () => {
  assert.equal(canonicalJson({ expiresAt: new Date('2026-10-02T00:00:00.123Z') }), canonicalJson({ expiresAt: '2026-10-02T00:00:00.123Z' }));
  assert.notEqual(canonicalJson(['a\nb', 'c']), canonicalJson(['a', 'b\nc']));
});
test('a restored database can have a different name while identical rows and schema remain required', () => {
  const { restoredRows, schema, capsule } = fixture();
  const copy = databaseSnapshot('zentra_restore_20261002000000_12345678', restoredRows, schema);
  assertSnapshotEqual(capsule.restoredExpected, copy);
  for (const table of ['inventory_movements', 'idempotency_records', 'audit_logs', 'sync_jobs']) {
    const changed = databaseSnapshot(copy.database, { ...restoredRows, [table]: [...restoredRows[table], '{"unexpected":true}'] }, schema);
    rejects(() => assertSnapshotEqual(copy, changed), 'DATABASE_FINGERPRINT_CHANGED');
  }
});
test('ledger trigger/schema alteration and migration checksum alteration cannot pass restored proof', () => {
  const { restoredRows, schema, capsule } = fixture();
  rejects(() => assertSnapshotEqual(capsule.restoredExpected, databaseSnapshot('copy', restoredRows, ['{"kind":"trigger","name":"ledger_immutable","definition":"AFTER UPDATE"}'])), 'DATABASE_FINGERPRINT_CHANGED');
  rejects(() => assertSnapshotEqual(capsule.restoredExpected, databaseSnapshot('copy', { ...restoredRows, schema_migrations: ['{"checksum":"changed"}'] }, schema)), 'DATABASE_FINGERPRINT_CHANGED');
});
test('proof refuses extra or missing public tables instead of silently ignoring new histories', () => {
  const { rows, schema } = fixture();
  rejects(() => databaseSnapshot('copy', { ...rows, hidden_table: [] }, schema), 'TABLE_SET_CHANGED');
  const missing = { ...rows }; delete missing.idempotency_records;
  rejects(() => databaseSnapshot('copy', missing, schema), 'TABLE_SET_CHANGED');
  rejects(() => tableRowsSql('inventory_movements; DROP DATABASE zentra'), 'UNKNOWN_TABLE');
});
test('only original session removal and the single recovery flag transform are authorized', () => {
  const { capsule } = fixture();
  assert.equal(capsuleProjection(capsule, request), capsule);
  assert.deepEqual(restoredSystemStateRows(capsule.restoreFacts.systemStateRows), ['{"key":"recovery_mode","value":true}', '{"key":"worker_heartbeat","value":null}']);
  rejects(() => restoredSystemStateRows(['{"key":"worker_heartbeat","value":null}']), 'INVALID_RESTORE_TRANSFORM');
  rejects(() => restoredSystemStateRows(['{"key":"recovery_mode","value":false}', '{"key":"recovery_mode","value":false}']), 'INVALID_RESTORE_TRANSFORM');
});
test('a coherent forged expected checksum cannot authorize changed non-recovery system state', () => {
  const { capsule, restoredRows, schema } = fixture();
  const changed = databaseSnapshot(request.fixtureDatabase, { ...restoredRows, system_state: ['{"key":"recovery_mode","value":true}', '{"key":"worker_heartbeat","value":"changed"}'] }, schema);
  rejects(() => capsuleProjection({ ...capsule, restoredExpected: changed }, request), 'INVALID_RESTORE_TRANSFORM');
  rejects(() => capsuleProjection({ ...capsule, restoreFacts: { systemStateRows: ['{"key":"recovery_mode","value":false}', '{"key":"worker_heartbeat","value":"changed"}'] } }, request), 'INVALID_RESTORE_TRANSFORM');
});
test('a forged empty-count session digest or changed non-exempt table is rejected', () => {
  const { capsule, restoredRows, schema } = fixture();
  const changed = databaseSnapshot(request.fixtureDatabase, { ...restoredRows, sessions: ['{"unexpected":true}'] }, schema);
  rejects(() => capsuleProjection({ ...capsule, restoredExpected: changed }, request), 'INVALID_RESTORE_TRANSFORM');
  const tableChanged = databaseSnapshot(request.fixtureDatabase, { ...restoredRows, products: ['{"version":99}'] }, schema);
  rejects(() => capsuleProjection({ ...capsule, restoredExpected: tableChanged }, request), 'INVALID_RESTORE_TRANSFORM');
});
test('request/capsule scopes refuse normal database, another run/source and overlapping receipt variants', () => {
  const { capsule } = fixture();
  rejects(() => requestProjection({ ...request, fixtureDatabase: 'zentra' }), 'INVALID_REQUEST');
  rejects(() => requestProjection({ ...request, fixtureDatabase: 'zentra_test_1;DROP DATABASE zentra' }), 'INVALID_REQUEST');
  rejects(() => capsuleProjection({ ...capsule, runId: id(99) }, request), 'CAPSULE_SCOPE_CHANGED');
  rejects(() => capsuleProjection({ ...capsule, sourceDigest: 'd'.repeat(64) }, request), 'CAPSULE_SCOPE_CHANGED');
  rejects(() => capsuleProjection({ ...capsule, receiptVariantIds: [capsule.primaryVariantId, id(6)] }, request), 'INVALID_CAPSULE');
});
test('opaque operation keys and token bytes remain exact in the private capsule', () => {
  const { capsule } = fixture();
  const key = 'ABCDEFAB-1234-4ABC-8ABC-ABCDEFABCDEF', token = 'ABCDEF'.repeat(10) + 'ABCD';
  const projected = capsuleProjection({ ...capsule, metadata: { ...capsule.metadata, key }, checkout: { ...capsule.checkout, token } }, request);
  assert.equal(projected.metadata.key, key); assert.equal(projected.checkout.token, token);
});
test('full-source and fixed production/migration pins are both required before execution', () => {
  const files = { ...BACKUP_INPUT_PINS, 'apps/api/src/backup-proof.ts': 'e'.repeat(64) };
  assertSourcePins({ digest: sourceDigest, files }, sourceDigest);
  rejects(() => assertSourcePins({ digest: 'd'.repeat(64), files }, sourceDigest), 'SOURCE_DIGEST_CHANGED');
  rejects(() => assertSourcePins({ digest: sourceDigest, files: { ...files, 'apps/api/src/product-edits.ts': 'f'.repeat(64) } }, sourceDigest), 'SOURCE_INPUT_CHANGED');
  rejects(() => assertSourcePins({ digest: sourceDigest, files: { ...files, 'apps/api/src/checkout-read-adapter.ts': 'f'.repeat(64) } }, sourceDigest), 'SOURCE_INPUT_CHANGED');
  rejects(() => assertSourcePins({ digest: sourceDigest, files: { ...files, 'apps/api/migrations/005_unreviewed.sql': 'f'.repeat(64) } }, sourceDigest), 'MIGRATION_SET_CHANGED');
});
test('snapshot self-check rejects digest substitution even when table counts look unchanged', () => {
  const { capsule } = fixture();
  rejects(() => snapshotProjection({ ...capsule.original, sha256: '0'.repeat(64) }), 'INVALID_SNAPSHOT');
  assert.equal(sha256(canonicalJson({ tables: capsule.original.tables, schemaSha256: capsule.original.schemaSha256, migrationsSha256: capsule.original.migrationsSha256 })), capsule.original.sha256);
});
test('restore identity comes only from exactly one official ready line', () => {
  const ready = 'İzole kurtarma hazır: zentra_restore_20261002000000_12345678. Satışlar kapalı; doğrulama tamamlanmadan normal veritabanına taşımayın.';
  assert.equal(restoredNameFromOutput('diagnostic zentra_restore_1_deadbeef\n' + ready), 'zentra_restore_20261002000000_12345678');
  rejects(() => restoredNameFromOutput('error mentions zentra_restore_20261002000000_12345678'), 'RESTORE_IDENTITY_MISSING');
  rejects(() => restoredNameFromOutput(ready + '\n' + ready), 'RESTORE_IDENTITY_MISSING');
});
test('physical child close is mandatory and a spawn/log failure stays failed after natural exit', () => {
  const good: ChildProof = { label: 'fixture', pid: 123, closed: true, code: 0, signal: null, spawnError: false, logError: false };
  assert.equal(childOutcome(good), 'passed'); assert.equal(childConfirmed(good), true);
  assert.equal(childOutcome({ ...good, closed: false, code: 0 }), 'unconfirmed');
  for (const state of [{ logError: true }, { spawnError: true }, { signal: 'SIGTERM' }, { code: null }, { code: 1 }]) assert.equal(childOutcome({ ...good, ...state }), 'failed');
  assert.equal(childOutcome({ ...good, code: 1 }, true), 'passed');
  assert.equal(childOutcome({ ...good, logError: true, code: 1 }, true), 'failed');
});
