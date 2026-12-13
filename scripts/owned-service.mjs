import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const ownership = new WeakMap();
const kinds = new Set(['api', 'api-compiled', 'vite-preview', 'next-start', 'module']);
const labels = /^[a-z][a-z0-9-]{0,63}$/;

function timeout(promise, milliseconds, message) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), milliseconds); })])
    .finally(() => clearTimeout(timer));
}
function identityMatches(message, expected, pid) {
  return message && typeof message === 'object' && !Array.isArray(message) && message.protocol === 'zentra-owned-service-v1'
    && message.runId === expected.runId && message.name === expected.name && message.nonce === expected.nonce && message.pid === pid;
}

// The record is tied to the exact ChildProcess IPC channel, never rediscovered
// by PID/name/port. Exported separately so pure tests can use a fake child.
export function trackOwnedService(child, { runId, name, nonce, kind = 'module' }) {
  if (typeof runId !== 'string' || !runId || !labels.test(name) || typeof nonce !== 'string' || !nonce) throw new Error('Invalid owned-service identity.');
  let resolveReady, rejectReady, resolveClosed;
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  ready.catch(() => {});
  const closed = new Promise(resolve => { resolveClosed = resolve; });
  const state = { runId, name, nonce, kind, closed: false, ready: false, stop: null, stopRequested: false, stopAcknowledged: false, failure: null };
  const record = { child, runId, name, nonce, ready, closed };
  ownership.set(record, state);
  child.on('message', message => {
    if (message?.protocol !== 'zentra-owned-service-v1') return;
    if (!identityMatches(message, state, child.pid)) {
      state.failure = new Error(`${name} control identity mismatch; no process signal sent.`);
      rejectReady(state.failure); return;
    }
    if (message.type === 'ready') { state.ready = true; resolveReady(); }
    if (message.type === 'stopping' && state.stopRequested) state.stopAcknowledged = true;
    if (message.type === 'error') { state.failure = new Error(`${name} graceful control failed; inspect its owned log.`); rejectReady(state.failure); }
  });
  child.on('error', () => { state.failure = new Error(`${name} owned process or IPC failed.`); rejectReady(state.failure); });
  child.once('close', (code, signal) => {
    state.closed = true;
    const expectedCode = state.kind === 'next-start' ? 130 : 0;
    if (!state.stopRequested || !state.stopAcknowledged) state.failure ??= new Error(`${name} exited before confirmed owned shutdown; acceptance cannot pass.`);
    else if (signal !== null || code !== expectedCode) state.failure ??= new Error(`${name} graceful shutdown exited abnormally (${code ?? signal}); acceptance cannot pass.`);
    if (!state.ready) rejectReady(new Error(`${name} exited before its graceful control was ready.`));
    resolveClosed({ code, signal });
  });
  return record;
}

export function spawnOwnedService({ root, runId, name, kind, args = [], cwd, env, execArgv = [] }) {
  if (!kinds.has(kind) || !labels.test(name) || typeof runId !== 'string' || !runId || !Array.isArray(args) || args.some(value => typeof value !== 'string')
    || !Array.isArray(execArgv) || execArgv.some(value => typeof value !== 'string')) throw new Error('Invalid owned-service launch.');
  const nonce = randomUUID(), resolvedRoot = path.resolve(root);
  const descriptor = { protocol: 'zentra-owned-service-v1', root: resolvedRoot, runId, name, nonce, kind, args };
  const child = spawn(process.execPath, [...execArgv, path.join(resolvedRoot, 'scripts', 'owned-service-entry.mjs'), JSON.stringify(descriptor)], {
    cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  return trackOwnedService(child, descriptor);
}

export function ownedServiceIsClosed(record) {
  const state = ownership.get(record);
  if (!state) throw new Error('Cannot inspect an unowned service.');
  return state.closed;
}

export async function releaseLockAfterOwnedServices(records, summary, releaseLock) {
  const outstanding = records.filter(record => !ownedServiceIsClosed(record));
  if (outstanding.length) {
    summary.lockPreserved = true;
    summary.blockedServices = outstanding.map(record => { const state = ownership.get(record); return { name: state.name, pid: record.child.pid, runId: state.runId, control: 'private-ipc' }; });
    throw new Error('Owned service shutdown is unconfirmed; acceptance lock preserved. No forced termination attempted.');
  }
  await releaseLock();
}

export async function stopOwnedService(record, { timeoutMs = 20000 } = {}) {
  const state = ownership.get(record);
  if (!state) throw new Error('Cannot stop an unowned service.');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) throw new Error('Invalid graceful shutdown timeout.');
  if (state.closed) { if (state.failure) throw state.failure; return record.closed; }
  if (state.stop) return state.stop;
  state.stop = (async () => {
    if (state.failure) throw state.failure;
    if (record.child.exitCode !== null || record.child.signalCode !== null) {
      await timeout(record.closed, timeoutMs, `${state.name} close was not confirmed; no forced termination attempted.`);
      if (state.failure) throw state.failure;
      return record.closed;
    }
    if (!record.child.connected) throw new Error(`${state.name} has no owned IPC channel; no forced termination attempted.`);
    const message = { protocol: 'zentra-owned-service-v1', type: 'stop', runId: state.runId, name: state.name, nonce: state.nonce, pid: record.child.pid };
    const delivered = new Promise((resolve, reject) => {
      state.stopRequested = true;
      try { record.child.send(message, error => error ? reject(new Error(`${state.name} graceful request could not be delivered.`)) : resolve()); }
      catch { reject(new Error(`${state.name} graceful request could not be delivered.`)); }
    });
    await timeout(delivered.then(() => record.closed), timeoutMs, `${state.name} is still unconfirmed after its graceful stop request; process preserved, acceptance blocked.`);
    if (state.failure) throw state.failure;
    return record.closed;
  })();
  return state.stop;
}
