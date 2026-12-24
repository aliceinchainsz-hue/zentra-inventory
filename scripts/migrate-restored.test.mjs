import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));
const target = 'nhinv_restore_0123456789abcdef';
const api = 'apps/api';
const manifest = await fs.readFile(path.join(repo, api, 'package.json'));
const version = JSON.parse(manifest).devDependencies.tsx;

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(repo, '.restore test #'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  async function write(file, contents) {
    const full = path.join(root, file);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, contents);
  }
  await fs.copyFile(new URL('./local/migrate-restored.mjs', import.meta.url), path.join(root, 'migrate-restored.mjs'));
  // Exercise the real launcher and child process without opening a profile or a database.
  await write('profile.mjs', `
    import { fileURLToPath } from 'node:url';
    export const codeRoot = fileURLToPath(new URL('./', import.meta.url));
    export const loadProfile = async () => ({ database: { name: 'original' } });
    export const apiEnvironment = async ({ database }) => ({ TARGET: database.name });
  `);
  function run(name = target) {
    const result = spawnSync(process.execPath, [path.join(root, 'migrate-restored.mjs'), 'fixture', name],
      { cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 10000 });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return result;
  }
  async function source(prefix = '') {
    const pkg = prefix + 'node_modules/tsx';
    await fs.copyFile(path.join(repo, 'package-lock.json'), path.join(root, 'package-lock.json'));
    await write(api + '/package.json', manifest);
    await write(api + '/tsconfig.json', '{}');
    await write(pkg + '/package.json', JSON.stringify({ name: 'tsx', version }));
    // A local --import probe treats the JS-only .ts fixture as ESM even on early Node 22.
    await write(pkg + '/dist/loader.mjs', `
      import { register } from 'node:module';
      import { isMainThread } from 'node:worker_threads';
      if (isMainThread) {
        process.stdout.write('loader ');
        register(import.meta.url);
      }
      export function load(url, context, next) {
        return next(url, url.endsWith('.ts') ? { ...context, format: 'module' } : context);
      }
    `);
    await write(api + '/src/migrate.ts', `
      import assert from 'node:assert/strict';
      import path from 'node:path';
      assert.equal(process.env.TSX_TSCONFIG_PATH, path.resolve('apps/api/tsconfig.json'));
      process.stdout.write('source ' + process.env.TARGET);
    `);
  }
  return { root, run, source, write };
}

for (const prefix of ['', api + '/']) {
  test(`source restore uses ${prefix}node_modules/tsx and the API config`, async t => {
    const f = await fixture(t);
    await f.source(prefix);
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'loader source ' + target);
  });
}

test('compiled restore needs no source dependencies and never retries failure via TS', async t => {
  const f = await fixture(t);
  const compiled = api + '/dist/migrate.js';
  const probe = "process.stdout.write('compiled ' + process.env.TARGET);";
  await f.write(compiled, probe);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'compiled ' + target);
  await f.source();
  await f.write(compiled, probe + 'process.exitCode = 7;');
  fails(f.run(), /RESTORE_MIGRATION_FAILED/, 'compiled ' + target);
});

function fails(result, error, output = '') {
  assert.equal(result.status, 1);
  assert.match(result.stderr, error);
  assert.equal(result.stdout, output);
}

test('invalid restore names cannot launch a child and source failure is final', async t => {
  const f = await fixture(t);
  await f.source();
  fails(f.run('original'), /RESTORED_DATABASE_NAME_REJECTED/);
  await f.write(api + '/src/migrate.ts', "process.stdout.write('failed'); process.exitCode = 7;");
  fails(f.run(), /RESTORE_MIGRATION_FAILED/, 'loader failed');
});

for (const file of ['apps/api/src/migrate.ts', 'apps/api/tsconfig.json', 'package-lock.json',
                    'node_modules/tsx', 'node_modules/tsx/dist/loader.mjs']) {
  test('source restore fails closed without ' + file, async t => {
    const f = await fixture(t);
    await f.source();
    await fs.rename(path.join(f.root, file), path.join(f.root, 'missing'));
    fails(f.run(), /RESTORE_MIGRATION_UNAVAILABLE/);
  });
}

test('matching installed and declared versions still require a matching lock', async t => {
  const f = await fixture(t);
  await f.source();
  const lock = JSON.parse(await fs.readFile(path.join(f.root, 'package-lock.json')));
  lock.packages['node_modules/tsx'].version = '0.0.0';
  await f.write('package-lock.json', JSON.stringify(lock));
  fails(f.run(), /RESTORE_MIGRATION_UNAVAILABLE/);
});

test('an unpinned API-local tsx cannot run or fall through to the hoisted copy', async t => {
  const f = await fixture(t);
  await f.source();
  await f.source(api + '/');
  await f.write(api + '/node_modules/tsx/package.json', JSON.stringify({ name: 'tsx', version: '0.0.0' }));
  fails(f.run(), /RESTORE_MIGRATION_UNAVAILABLE/);
});

test('a redirected tsx directory or invalid compiled entry cannot trigger fallback', async t => {
  const f = await fixture(t);
  await f.source();
  const link = path.join(f.root, api, 'node_modules/tsx');
  await fs.mkdir(path.dirname(link));
  await fs.symlink(path.join(f.root, 'node_modules/tsx'), link, 'junction');
  fails(f.run(), /RESTORE_MIGRATION_UNAVAILABLE/);
  await fs.unlink(link);
  await fs.mkdir(path.join(f.root, api, 'dist/migrate.js'), { recursive: true });
  fails(f.run(), /RESTORE_MIGRATION_UNAVAILABLE/);
});
