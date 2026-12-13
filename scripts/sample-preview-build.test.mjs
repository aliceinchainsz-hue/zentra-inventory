import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';

const source = await fs.readFile(new URL('./sample-preview.mjs', import.meta.url), 'utf8');
const start = source.indexOf('async function build(config, source) {');
const end = source.indexOf('\nasync function ', start + 1);
assert.ok(start >= 0 && end > start, 'test must execute the actual staged build function');

function fixture({ buildError, foreign = false, writeError, readError } = {}) {
  const root = path.resolve('sample-build-inert-fixture'), events = [], reads = new Map();
  const original = new Map([['next-env.d.ts', 'original declarations'], ['tsconfig.json', 'original config']]);
  const current = new Map([['next-env.d.ts', foreign ? 'foreign concurrent edit' : 'owned generated declarations'], ['tsconfig.json', 'owned generated config']]);
  const build = vm.runInNewContext(`(${source.slice(start, end)})`, {
    path, repoRoot: root, process: { execPath: 'unused-no-process-start' }, AggregateError,
    cleanChildEnvironment: () => ({}),
    execute: async label => { events.push(label); if (buildError) throw buildError; },
    generatedSampleConfigCanRestore: name => !(name === 'next-env.d.ts' && foreign),
    fs: {
      async readFile(file) {
        if (file.endsWith('main.ts')) return 'sampleServiceIdentity';
        if (file.endsWith('next.config.ts')) return 'ZENTRA_SAMPLE_BUILD_ID';
        const name = path.basename(file), count = reads.get(name) ?? 0; reads.set(name, count + 1);
        if (count > 0 && name === 'next-env.d.ts' && readError) throw readError;
        return count === 0 ? original.get(name) : current.get(name);
      },
      async writeFile(file, content) { const name = path.basename(file); events.push(`restore:${name}`); if (writeError && name === 'tsconfig.json') throw writeError; current.set(name, content); },
    },
  });
  return { build: () => build({ buildRunId: 'unused-pure-fixture' }, { digest: 'unused' }), events, original, current };
}

test('build failure and restoration failure survive together while foreign configuration remains unchanged', async () => {
  const buildError = new Error('build failed'), writeError = new Error('restore write failed');
  const value = fixture({ buildError, foreign: true, writeError });
  await assert.rejects(value.build(), error => {
    assert.equal(error.name, 'AggregateError'); assert.equal(error.errors.length, 3);
    assert.equal(error.errors[0], buildError); assert.match(error.errors[1].message, /changes were preserved/); assert.equal(error.errors[2], writeError); return true;
  });
  assert.equal(value.current.get('next-env.d.ts'), 'foreign concurrent edit');
  assert.deepEqual(value.events, ['sample-store-build', 'restore:tsconfig.json']);
});

test('a restoration read failure does not prevent restoration of the next owned file', async () => {
  const buildError = new Error('original build failure'), readError = new Error('restore read failed');
  const value = fixture({ buildError, readError });
  await assert.rejects(value.build(), error => { assert.deepEqual(error.errors, [buildError, readError]); return true; });
  assert.equal(value.current.get('tsconfig.json'), value.original.get('tsconfig.json'));
});

test('successful build still refuses concurrent settings without overwriting them', async () => {
  const value = fixture({ foreign: true });
  await assert.rejects(value.build(), error => { assert.equal(error.name, 'AggregateError'); assert.equal(error.errors.length, 1); return true; });
  assert.equal(value.current.get('next-env.d.ts'), 'foreign concurrent edit');
  assert.deepEqual(value.events, ['sample-store-build', 'sample-console-build', 'restore:tsconfig.json']);
});
