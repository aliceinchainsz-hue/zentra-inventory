import { assertServiceIdentity } from './sample-preview-guard.mjs';

const expectedNames = ['sample-api', 'sample-expiry', 'sample-store', 'sample-console'];
export function assertOwnedRecordsLive(records, isClosed, { complete = false } = {}) {
  if (complete && (records.length !== expectedNames.length || new Set(records.map(record => record.name)).size !== records.length || expectedNames.some(name => !records.some(record => record.name === name)))) throw new Error('All four exact owned sample services must establish readiness.');
  for (const record of records) {
    if (!record.controlReady || record.failed || !Number.isSafeInteger(record.child.pid) || record.child.pid < 1 || record.child.exitCode !== null || record.child.signalCode !== null || isClosed(record.owned) || (complete && !record.identityReady)) throw new Error('An owned sample service ended or lost readiness before handoff.');
  }
}

export async function confirmOwnedReadiness(records, isClosed, readIdentity) {
  assertOwnedRecordsLive(records, isClosed, { complete: true });
  for (const record of records) {
    assertServiceIdentity(await readIdentity(record), record.identityExpected);
    assertOwnedRecordsLive(records, isClosed, { complete: true });
  }
}

export async function closeOwnedRecords(records, stopOwned, isClosed, writeLog) {
  const errors = [], unclosed = [];
  for (const record of records.slice().reverse()) {
    try { await stopOwned(record.owned); } catch (error) { errors.push(error); }
    try { await writeLog(record); } catch (error) { errors.push(error); }
  }
  for (const record of records) {
    try { if (!isClosed(record.owned)) unclosed.push(record); }
    catch (error) { errors.push(error); unclosed.push(record); }
  }
  return { errors, unclosed };
}

export async function shutdownOwnedLifecycle(records, { retain, stopOwned, isClosed, writeLog, publish, release }) {
  retain(); // Protect ownership before a stop, log write, or other awaited operation can fail.
  const outcome = await closeOwnedRecords(records, stopOwned, isClosed, writeLog);
  try { await publish(outcome); } catch (error) { outcome.errors.push(error); }
  if (outcome.unclosed.length) throw new AggregateError(outcome.errors, 'Owned sample shutdown is unconfirmed; supervisor lease preserved.');
  try { await release(); } catch (error) { outcome.errors.push(error); }
  if (outcome.errors.length) throw new AggregateError(outcome.errors, 'Owned sample processes closed, but shutdown or evidence failed.');
}
