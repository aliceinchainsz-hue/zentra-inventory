import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';

const source = await fs.readFile(new URL('./sample-preview.mjs', import.meta.url), 'utf8');
const from = source.indexOf('async function start() {'), to = source.indexOf('\nasync function control(', from);
assert.ok(from >= 0 && to > from);
const definition = source.slice(from, to);
assert.equal(definition.split('fileURLToPath(import.meta.url)').length, 2);
// Inject only the module's own entry path; the complete actual start control flow remains intact.
const startDefinition = definition.replace('fileURLToPath(import.meta.url)', '"inert-owned-supervisor-entry"');

function fixture({ refuse = false } = {}) {
  const originalId = '11111111-1111-4111-8111-111111111111', nextId = '22222222-2222-4222-8222-222222222222';
  const repoRoot = path.resolve('inert-start-fixture'), config = { buildRunId: originalId, environmentId: 'owned-fixture', storeUrl: 'http://localhost:4174', consoleUrl: 'http://localhost:3002' };
  let saved = structuredClone(config), spawned = false; const events = [];
  const context = {
    path, repoRoot, sampleRoot: path.join(repoRoot, '.local/synthetic-preview'), configPath: path.join(repoRoot, '.local/synthetic-preview/config.json'), leasePath: path.join(repoRoot, '.local/synthetic-preview/runner.lock.json'), lease: undefined, handedOff: false,
    process: { env: {}, execPath: 'unused-fixture-node' }, console: { log() {}, error() {} },
    existingTools: async () => {}, readConfig: async () => config, randomUUID: () => nextId,
    takeLease: async buildRunId => { events.push('lease'); context.lease = { buildRunId }; },
    acquirePorts: async () => async () => {}, connectedClient: async () => ({ end: async () => { events.push('client-close'); } }), assertSampleDatabase: async () => {},
    assertRecoveryStartAllowed: async (_client, current) => { events.push('guard'); assert.equal(current.buildRunId, originalId); assert.deepEqual(current, saved); if (refuse) throw new Error('failed recovery receipt'); },
    sourceSnapshot: async () => ({ digest: 'inert-fixture-digest' }),
    privateWrite: async (file, value) => { if (file === context.configPath) { events.push('save-new-build'); saved = structuredClone(value); } },
    build: async current => { events.push('build'); assert.equal(current.buildRunId, nextId); return {}; },
    control: async () => spawned ? { buildRunId: nextId, status: 'ready' } : null,
    spawn: () => { spawned = true; events.push('spawn'); return { pid: 900, exitCode: null, on() {}, unref() {} }; },
    fs: { access: async () => {}, open: async () => ({ fd: -1, close: async () => {} }), readFile: async () => JSON.stringify(context.lease), unlink: async () => { events.push('release'); } },
  };
  const start = vm.runInNewContext(`(${startDefinition})`, context);
  return { start, events, config, saved: () => saved, originalId, nextId, context };
}

test('fresh START validates saved recovery configuration before rotating or writing the next build UUID', async () => {
  const value = fixture(); await value.start();
  assert.equal(value.saved().buildRunId, value.nextId); assert.equal(value.context.handedOff, true);
  assert.deepEqual(value.events, ['lease', 'guard', 'client-close', 'save-new-build', 'build', 'spawn']);
});

test('failed final recovery receipt prevents configuration writes, build work and child launch', async () => {
  const value = fixture({ refuse: true }); await assert.rejects(value.start(), /failed recovery receipt/);
  assert.equal(value.config.buildRunId, value.originalId); assert.equal(value.saved().buildRunId, value.originalId);
  assert.deepEqual(value.events, ['lease', 'guard', 'client-close', 'release']);
});
