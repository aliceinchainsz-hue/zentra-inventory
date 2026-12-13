import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { installOwnedServiceControl } from './owned-service-control.mjs';
import { trackOwnedService, stopOwnedService, ownedServiceIsClosed, releaseLockAfterOwnedServices } from './owned-service.mjs';

const descriptor = { protocol: 'zentra-owned-service-v1', runId: 'test-run', name: 'test-service', nonce: 'private-test-channel' };
function fakeChild() {
  const child = new EventEmitter();
  Object.assign(child, { pid: 1234, connected: true, exitCode: null, signalCode: null, sent: [], kill() { assert.fail('Forced termination is never a fallback.'); } });
  child.send = (message, callback) => { child.sent.push(message); child.emit('message', { ...message, type: 'stopping' }); callback(); };
  return child;
}
function fakeRuntime() {
  const runtime = new EventEmitter();
  Object.assign(runtime, { pid: 1234, connected: true, sent: [], disconnected: false });
  runtime.send = (message, callback) => { runtime.sent.push(message); callback(); };
  runtime.disconnect = () => { runtime.disconnected = true; runtime.connected = false; };
  return runtime;
}
const request = () => ({ ...descriptor, type: 'stop', pid: 1234 });

test('an owned stop uses the original channel identity and completes only after actual close', async () => {
  const child = fakeChild(), record = trackOwnedService(child, { ...descriptor, kind: 'next-start' });
  child.emit('message', { ...descriptor, type: 'ready', pid: child.pid }); await record.ready;
  let done = false;
  const pending = stopOwnedService(record, { timeoutMs: 1000 }).then(() => { done = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(child.sent, [request()]); assert.equal(done, false); assert.equal(ownedServiceIsClosed(record), false);
  child.exitCode = 130; child.emit('close', 130, null);
  await pending; assert.equal(done, true); assert.equal(ownedServiceIsClosed(record), true);
  await stopOwnedService(record); assert.equal(child.sent.length, 1);
});

test('concurrent cleanup makes one stop request and accepts an already-confirmed requested close', async () => {
  const child = fakeChild(), record = trackOwnedService(child, descriptor);
  const first = stopOwnedService(record, { timeoutMs: 1000 }), second = stopOwnedService(record, { timeoutMs: 1000 });
  child.emit('close', 0, null); await Promise.all([first, second]); assert.equal(child.sent.length, 1);
  await stopOwnedService(record); assert.equal(child.sent.length, 1);
});

test('unexpected successful exits and abnormal requested exits fail acceptance but permit closed-service lock release', async () => {
  const unexpected = fakeChild(), record = trackOwnedService(unexpected, descriptor);
  unexpected.emit('message', { ...descriptor, type: 'ready', pid: unexpected.pid }); await record.ready;
  unexpected.emit('close', 0, null);
  await assert.rejects(() => stopOwnedService(record), /before confirmed owned shutdown/);
  let releases = 0; await releaseLockAfterOwnedServices([record], {}, async () => { releases++; }); assert.equal(releases, 1);
  const bad = fakeChild(), badRecord = trackOwnedService(bad, descriptor), pending = stopOwnedService(badRecord);
  bad.emit('close', 130, null); await assert.rejects(pending, /exited abnormally/);
});

test('the lock remains untouched when one owned service remains unconfirmed after other cleanup', async () => {
  const stopped = fakeChild(), first = trackOwnedService(stopped, descriptor);
  const stopping = stopOwnedService(first); stopped.emit('close', 0, null); await stopping;
  const live = fakeChild(), second = trackOwnedService(live, { ...descriptor, name: 'remaining-service' });
  const summary = {}; let releases = 0;
  await assert.rejects(() => releaseLockAfterOwnedServices([first, second], summary, async () => { releases++; }), /lock preserved/);
  assert.equal(releases, 0); assert.equal(summary.lockPreserved, true);
  assert.deepEqual(summary.blockedServices, [{ name: 'remaining-service', pid: live.pid, runId: descriptor.runId, control: 'private-ipc' }]);
});

test('unknown records mismatched control identity and missing channels never signal a process', async () => {
  const unknown = fakeChild(); await assert.rejects(() => stopOwnedService({ child: unknown }), /unowned/); assert.equal(unknown.sent.length, 0);
  const child = fakeChild(), record = trackOwnedService(child, descriptor);
  child.emit('message', { ...descriptor, nonce: 'foreign', type: 'ready', pid: child.pid });
  await assert.rejects(record.ready, /identity mismatch/); await assert.rejects(() => stopOwnedService(record), /identity mismatch/); assert.equal(child.sent.length, 0);
  const missing = fakeChild(), missingRecord = trackOwnedService(missing, descriptor); missing.connected = false;
  await assert.rejects(() => stopOwnedService(missingRecord), /no owned IPC channel/); assert.equal(missing.sent.length, 0);
});

test('undelivered requests and timeout fail explicitly with the process preserved', async () => {
  const child = fakeChild(), record = trackOwnedService(child, descriptor); child.send = (_message, callback) => callback(new Error('Injected broken pipe'));
  await assert.rejects(() => stopOwnedService(record), /could not be delivered/); assert.equal(ownedServiceIsClosed(record), false);
  const stalled = fakeChild(), stalledRecord = trackOwnedService(stalled, descriptor);
  await assert.rejects(() => stopOwnedService(stalledRecord, { timeoutMs: 10 }), /preserved, acceptance blocked/);
  assert.equal(stalled.sent.length, 1); assert.equal(ownedServiceIsClosed(stalledRecord), false);
});

test('control ignores wrong nonce run target PID and extra fields; only exact private intent closes', async () => {
  const runtime = fakeRuntime(), control = installOwnedServiceControl(runtime, descriptor); let closes = 0;
  control.register(async () => { closes++; });
  for (const modified of [{ nonce: 'wrong' }, { runId: 'wrong' }, { name: 'wrong' }, { pid: 999 }, { extra: true }, { type: 'kill' }]) runtime.emit('message', { ...request(), ...modified });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(closes, 0); assert.equal(runtime.disconnected, false);
  runtime.emit('message', request()); await new Promise(resolve => setImmediate(resolve));
  assert.equal(closes, 1); assert.equal(runtime.disconnected, true);
});

test('startup stop intent waits for its close callback and concurrent requests await resources', async () => {
  const runtime = fakeRuntime(), control = installOwnedServiceControl(runtime, descriptor); let closes = 0, finish;
  runtime.emit('message', request());
  const drained = new Promise(resolve => { finish = resolve; });
  control.register(async () => { closes++; await drained; });
  runtime.emit('message', request()); await new Promise(resolve => setImmediate(resolve));
  assert.equal(closes, 1); assert.equal(runtime.disconnected, false); assert.equal(runtime.sent.some(message => message.type === 'stopped'), false);
  finish(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(runtime.disconnected, true); assert.equal(runtime.sent.some(message => message.type === 'stopped'), true);
});

test('close callback failure reports an error and retains the owned process/channel', async () => {
  const runtime = fakeRuntime(), control = installOwnedServiceControl(runtime, descriptor);
  control.register(async () => { throw new Error('Injected drain failure'); });
  runtime.emit('message', request()); await new Promise(resolve => setImmediate(resolve));
  assert.equal(runtime.disconnected, false); assert.equal(runtime.exitCode, 1);
  assert.equal(runtime.sent.at(-1).type, 'error');
});

test('private stopping acknowledgement finishes before invoking a CLI cleanup that may exit immediately', async () => {
  const runtime = fakeRuntime(), control = installOwnedServiceControl(runtime, descriptor); let finishAck, closes = 0;
  runtime.send = (message, callback) => { runtime.sent.push(message); if (message.type === 'stopping') finishAck = callback; else callback(); };
  control.register(async () => { closes++; }); runtime.emit('message', request());
  await new Promise(resolve => setImmediate(resolve)); assert.equal(closes, 0);
  finishAck(); await new Promise(resolve => setImmediate(resolve)); assert.equal(closes, 1);
  const failed = fakeRuntime(), failedControl = installOwnedServiceControl(failed, descriptor); let failedCloses = 0;
  failed.send = (message, callback) => { failed.sent.push(message); callback(message.type === 'stopping' ? new Error('Injected ACK loss') : undefined); };
  failedControl.register(async () => { failedCloses++; }); failed.emit('message', request());
  await new Promise(resolve => setImmediate(resolve)); assert.equal(failedCloses, 0); assert.equal(failed.disconnected, false); assert.equal(failed.sent.at(-1).type, 'error');
});

test('parent disconnect queues during startup and awaits the same owned resource drain without a signal', async () => {
  const runtime = fakeRuntime(), control = installOwnedServiceControl(runtime, descriptor); let finish, closes = 0;
  runtime.connected = false; runtime.emit('disconnect');
  const drain = new Promise(resolve => { finish = resolve; });
  control.register(async () => { closes++; await drain; }); runtime.emit('disconnect');
  await new Promise(resolve => setImmediate(resolve)); assert.equal(closes, 1); assert.equal(runtime.disconnected, false);
  finish(); await new Promise(resolve => setImmediate(resolve)); assert.equal(closes, 1);
  assert.deepEqual(runtime.sent, []);
});

test('parent disconnect during a pending acknowledgement closes once instead of stranding the service', async () => {
  const runtime = fakeRuntime(), control = installOwnedServiceControl(runtime, descriptor); let finishAck, closes = 0;
  runtime.send = (message, callback) => { runtime.sent.push(message); if (message.type === 'stopping') finishAck = callback; else callback(); };
  control.register(async () => { closes++; }); runtime.emit('message', request());
  runtime.connected = false; runtime.emit('disconnect');
  await new Promise(resolve => setImmediate(resolve)); assert.equal(closes, 1);
  finishAck(new Error('Parent has gone')); await new Promise(resolve => setImmediate(resolve)); assert.equal(closes, 1);
});
// Pending-exit ordering regression: exit status precedes actual stdio close.
test('pending exitCode or signalCode without an owned stop acknowledgement fails after close and releases only physically closed ownership', async () => {
  for (const [code, signal] of [[0, null], [null, 'SIGTERM']]) {
    const child = fakeChild(), record = trackOwnedService(child, descriptor);
    child.emit('message', { ...descriptor, type: 'ready', pid: child.pid }); await record.ready;
    child.exitCode = code; child.signalCode = signal;
    const stopping = stopOwnedService(record, { timeoutMs: 1000 });
    assert.equal(child.sent.length, 0); assert.equal(ownedServiceIsClosed(record), false);
    let releases = 0; const summary = {};
    await assert.rejects(() => releaseLockAfterOwnedServices([record], summary, async () => { releases++; }), /lock preserved/);
    assert.equal(releases, 0); assert.equal(summary.lockPreserved, true);
    // The real fast branch is already awaiting record.closed before this event.
    queueMicrotask(() => child.emit('close', code, signal));
    await assert.rejects(stopping, /before confirmed owned shutdown/);
    assert.equal(child.sent.length, 0); assert.equal(ownedServiceIsClosed(record), true);
    await releaseLockAfterOwnedServices([record], {}, async () => { releases++; }); assert.equal(releases, 1);
    await assert.rejects(() => stopOwnedService(record), /before confirmed owned shutdown/);
    assert.equal(child.sent.length, 0);
  }
});
