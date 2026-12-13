import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { acquireAcceptanceLock } from './acceptance-lock.mjs';
import { runAcceptanceLifecycle } from './acceptance-lifecycle.mjs';

const initialSummary = () => ({ status: 'running', groups: [] });
async function removeTemporary(root) {
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.ok(path.basename(root).startsWith('zentra-lifecycle-'));
  await fs.rm(root, { recursive: true });
}

test('setup failure after acquisition removes the owned lock and saves a failed summary', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zentra-lifecycle-'));
  try {
    const releaseLock = await acquireAcceptanceLock(root, 'setup-failure');
    const summary = initialSummary(), calls = [];
    await runAcceptanceLifecycle({
      summary, releaseLock,
      execute: async () => { calls.push('setup'); throw new Error('Injected evidence directory setup failure'); },
      cleanupSteps: () => [{ name: 'later-cleanup', run: async () => { calls.push('cleanup'); } }],
      writeSummary: async value => {
        await fs.mkdir(path.join(root, 'evidence'), { recursive: true });
        await fs.writeFile(path.join(root, 'evidence/summary.json'), JSON.stringify(value));
      },
      reportError: () => {},
    });
    await assert.rejects(fs.readFile(path.join(root, '.local/acceptance.lock.json')), { code: 'ENOENT' });
    const saved = JSON.parse(await fs.readFile(path.join(root, 'evidence/summary.json'), 'utf8'));
    assert.equal(saved.status, 'failed');
    assert.match(saved.error, /setup failure/);
    assert.ok(saved.completedAt);
    assert.deepEqual(calls, ['setup', 'cleanup']);
  } finally { await removeTemporary(root); }
});

test('service, log, config and snapshot cleanup failures do not prevent later cleanup or release', async () => {
  const summary = initialSummary(), calls = [], diagnostics = [];
  let saved;
  const failures = ['service-stop', 'service-log', 'restore-config', 'source-snapshot'];
  await runAcceptanceLifecycle({
    summary,
    execute: async () => { throw new Error('Original acceptance failure'); },
    cleanupSteps: () => [
      ...failures.map(name => ({ name, run: async () => { calls.push(name); throw new Error(`Injected ${name} failure`); } })),
      { name: 'remaining-service', run: async () => { calls.push('remaining-service'); } },
    ],
    releaseLock: async () => { calls.push('release'); },
    writeSummary: async value => { calls.push('summary'); saved = structuredClone(value); },
    reportError: message => diagnostics.push(message),
  });
  assert.deepEqual(calls, [...failures, 'remaining-service', 'release', 'summary']);
  assert.deepEqual(saved.cleanupErrors.map(error => error.step), failures);
  assert.equal(saved.error, 'Original acceptance failure');
  assert.equal(saved.status, 'failed');
  assert.equal(diagnostics.length, failures.length);
});

test('cleanup planning or diagnostic failures still release the lock and write the summary', async () => {
  const summary = initialSummary(), calls = [];
  await runAcceptanceLifecycle({
    summary, execute: async () => {},
    cleanupSteps: () => { throw new Error('Injected cleanup planning failure'); },
    releaseLock: async () => { calls.push('release'); },
    writeSummary: async () => { calls.push('summary'); },
    reportError: () => { throw new Error('Injected stderr failure'); },
  });
  assert.deepEqual(calls, ['release', 'summary']);
  assert.equal(summary.status, 'failed');
  assert.equal(summary.cleanupErrors[0].step, 'cleanup-plan');
});

test('a changed foreign lock is preserved while its release failure is saved', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zentra-lifecycle-'));
  try {
    const releaseLock = await acquireAcceptanceLock(root, 'original-owner');
    const lock = path.join(root, '.local/acceptance.lock.json');
    await fs.writeFile(lock, 'foreign-owner');
    const summary = initialSummary();
    let saved;
    await runAcceptanceLifecycle({
      summary, releaseLock, execute: async () => {}, cleanupSteps: () => [],
      writeSummary: async value => { saved = structuredClone(value); }, reportError: () => {},
    });
    assert.equal(await fs.readFile(lock, 'utf8'), 'foreign-owner');
    assert.equal(saved.status, 'failed');
    assert.match(saved.lockError, /ownership changed/);
    assert.equal(saved.cleanupErrors[0].step, 'lock-release');
  } finally { await removeTemporary(root); }
});

test('unavailable summary storage is reported after release and remains a failed outcome', async () => {
  const summary = initialSummary(), calls = [], diagnostics = [];
  await runAcceptanceLifecycle({
    summary, execute: async () => {}, cleanupSteps: () => [],
    releaseLock: async () => { calls.push('release'); },
    writeSummary: async () => { calls.push('summary'); throw new Error('Injected evidence storage failure'); },
    reportError: message => diagnostics.push(message),
  });
  assert.deepEqual(calls, ['release', 'summary']);
  assert.equal(summary.status, 'failed');
  assert.equal(summary.cleanupErrors[0].step, 'summary-write');
  assert.match(diagnostics[0], /summary-write.*evidence storage failure/);
});

test('successful acceptance remains passed after cleanup, release and summary persistence', async () => {
  const summary = initialSummary(), calls = [];
  let saved;
  await runAcceptanceLifecycle({
    summary, execute: async () => { calls.push('execute'); },
    cleanupSteps: () => [{ name: 'owned-service', run: async () => { calls.push('cleanup'); } }],
    releaseLock: async () => { calls.push('release'); },
    writeSummary: async value => { calls.push('summary'); saved = structuredClone(value); },
    reportError: () => assert.fail('Successful lifecycle must not report a cleanup error'),
  });
  assert.deepEqual(calls, ['execute', 'cleanup', 'release', 'summary']);
  assert.equal(saved.status, 'passed');
  assert.equal(saved.cleanupErrors, undefined);
  assert.ok(saved.completedAt);
});
