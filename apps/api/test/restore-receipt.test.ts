import assert from 'node:assert/strict';
import test from 'node:test';
import { BackupProofError, RESTORE_RECEIPT_PREFIX, assertRestoreReceiptIdentity, requestProjection, restoreReceiptFromOutput, restoreReceiptProjection, type ChildProof, type RestoreReceipt } from '../src/backup-proof.js';

const request = requestProjection({ format: 1, runId: '00000000-0000-4000-8000-000000000001', sourceDigest: 'a'.repeat(64), fixtureDatabase: 'zentra_test_1790000000000' });
const backupSha256 = 'b'.repeat(64);
const identity = { name: 'zentra_restore_20261006000000_12345678', owner: 'zentra', database_owner: 'zentra', started: '2026-10-06 00:00:00.123456+00', address: '127.0.0.1', port: 54329 };
const normalIdentity = { ...identity, name: 'zentra' };
const closed: ChildProof = { label: 'restore', pid: 123, closed: true, code: 0, signal: null, spawnError: false, logError: false };
const receipt = (): RestoreReceipt => ({ ...request, kind: 'zentra-isolated-restore', backupSha256, restoredDatabase: identity.name, databaseIdentity: { ...identity }, safety: { sessions: 0, recoveryMode: true, ledgerMismatches: 0 } });
const output = (raw: unknown = receipt()) => RESTORE_RECEIPT_PREFIX + JSON.stringify(raw);
const parse = (text: string, child: ChildProof = closed) => restoreReceiptFromOutput(text, request, backupSha256, child);
const rejects = (fn: () => unknown, code: string) => assert.throws(fn, (error: unknown) => error instanceof BackupProofError && error.code === code && error.message === code);

test('versioned receipt is accepted independently of translated diagnostics and UTF8 chunk boundaries', () => {
  const text = '\uFEFFİzole tanılama: \uFFFD\r\n' + output() + '\r\nKurtarma sonucu\r\n';
  const bytes = Buffer.from(text);
  const chunks = Array.from(bytes, byte => Buffer.from([byte]));
  assert.deepEqual(parse(Buffer.concat(chunks).toString('utf8')), receipt());
  assertRestoreReceiptIdentity(parse(text), { ...identity }, { ...normalIdentity }, false);
});
test('exit0 and translated ready line do not substitute for a receipt', () => {
  rejects(() => parse('İzole kurtarma hazır: ' + identity.name + '. Satışlar kapalı;'), 'RESTORE_RECEIPT_MISSING_OR_DUPLICATE');
  rejects(() => parse('diagnostic ' + output()), 'RESTORE_RECEIPT_MISSING_OR_DUPLICATE');
});
test('duplicate receipt lines remain ambiguous even when both match', () => {
  rejects(() => parse(output() + '\n' + output()), 'RESTORE_RECEIPT_MISSING_OR_DUPLICATE');
});
test('partial or malformed receipt never leaks its payload in an error', () => {
  rejects(() => parse(RESTORE_RECEIPT_PREFIX + '{"private":"synthetic-sensitive-marker"'), 'INVALID_RESTORE_RECEIPT');
  rejects(() => parse(output().slice(0, -1)), 'INVALID_RESTORE_RECEIPT');
});
test('protocol rejects non-ASCII replacement corruption and internal BOM', () => {
  rejects(() => parse(output().replace('zentra-isolated-restore', 'zentra-\uFFFD-restore')), 'INVALID_RESTORE_RECEIPT');
  rejects(() => parse(RESTORE_RECEIPT_PREFIX + '\uFEFF' + JSON.stringify(receipt())), 'INVALID_RESTORE_RECEIPT');
});
test('receipt input is bounded before JSON projection', () => {
  rejects(() => parse('x'.repeat(1024 * 1024 + 1)), 'RESTORE_OUTPUT_TOO_LARGE');
  rejects(() => parse(RESTORE_RECEIPT_PREFIX + 'x'.repeat(4097)), 'INVALID_RESTORE_RECEIPT');
});
test('receipt cannot authorize another run, source, backup or fixture', () => {
  for (const mutation of [{ runId: '00000000-0000-4000-8000-000000000002' }, { sourceDigest: 'c'.repeat(64) }, { backupSha256: 'd'.repeat(64) }, { fixtureDatabase: 'zentra' }, { format: 2 }, { kind: 'other-restore' }])
    rejects(() => parse(output({ ...receipt(), ...mutation })), 'RESTORE_RECEIPT_SCOPE_CHANGED');
});
test('only isolated restore database names and exact safe receipt keys are allowed', () => {
  for (const name of ['zentra', request.fixtureDatabase, 'zentra_restore_1_DEADBEEF', identity.name + ';DROP'])
    rejects(() => parse(output({ ...receipt(), restoredDatabase: name })), 'INVALID_RESTORE_RECEIPT');
  rejects(() => parse(output({ ...receipt(), unexpectedPayload: 'synthetic-sensitive-marker' })), 'INVALID_RESTORE_RECEIPT');
  const { backupSha256: ignored, ...incomplete } = receipt(); void ignored;
  rejects(() => parse(output(incomplete)), 'INVALID_RESTORE_RECEIPT');
});
test('unsafe sessions, recovery or ledger facts reject a successful child', () => {
  for (const safety of [{ sessions: 1, recoveryMode: true, ledgerMismatches: 0 }, { sessions: 0, recoveryMode: false, ledgerMismatches: 0 }, { sessions: 0, recoveryMode: true, ledgerMismatches: 1 }, { ...receipt().safety, other: true }])
    rejects(() => parse(output({ ...receipt(), safety })), 'INVALID_RESTORE_SAFETY');
});
test('receipt database endpoint and ownership have a strict isolated local identity', () => {
  for (const change of [{ name: 'zentra' }, { owner: 'other' }, { database_owner: 'other' }, { address: 'remote.example.invalid' }, { port: 5432 }, { port: '54329' }, { started: '' }, { started: 'time\nother' }, { extra: true }])
    rejects(() => parse(output({ ...receipt(), databaseIdentity: { ...identity, ...change } })), 'INVALID_RESTORE_DATABASE_IDENTITY');
});
test('an emitted receipt never substitutes for physical child close or clean exit/logging', () => {
  rejects(() => parse(output(), { ...closed, closed: false }), 'RESTORE_CHILD_CLOSE_UNCONFIRMED');
  for (const change of [{ code: 1 }, { code: null }, { signal: 'SIGTERM' }, { spawnError: true }, { logError: true }, { label: 'other-child' }, { pid: null }, { pid: 0 }])
    rejects(() => parse(output(), { ...closed, ...change }), 'RESTORE_CHILD_FAILED');
});
test('independent readback rejects a pre-existing database or another server lifetime', () => {
  const value = parse(output());
  rejects(() => assertRestoreReceiptIdentity(value, identity, normalIdentity, true), 'RESTORE_DATABASE_ALREADY_EXISTED');
  rejects(() => assertRestoreReceiptIdentity(value, { ...identity, started: 'another-server-lifetime' }, normalIdentity, false), 'RESTORE_DATABASE_IDENTITY_CHANGED');
  rejects(() => assertRestoreReceiptIdentity(value, identity, { ...normalIdentity, started: 'another-server-lifetime' }, false), 'RESTORE_SERVER_IDENTITY_CHANGED');
  rejects(() => assertRestoreReceiptIdentity(value, { ...identity, name: 'zentra' }, normalIdentity, false), 'INVALID_RESTORE_DATABASE_IDENTITY');
});
test('the expected scope is validated rather than treated as arbitrary caller input', () => {
  rejects(() => restoreReceiptProjection(receipt(), { ...request, fixtureDatabase: 'zentra' }, backupSha256), 'INVALID_REQUEST');
  rejects(() => restoreReceiptProjection(receipt(), request, 'bad-digest'), 'INVALID_RESTORE_BACKUP_DIGEST');
});
