import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { apiTypeScriptEnvironment, cleanChildEnvironment } from './sample-preview-guard.mjs';

const installedLoader = process.env.ZENTRA_TSX_LOADER
  ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../apps/api/node_modules/tsx/dist/loader.mjs');
let fixtureRoot, apiRoot, importer, decorated, cleanEnvironment;
const preservedChildren = new Set();

before(async () => {
  assert.ok(path.isAbsolute(installedLoader), 'TSX loader must be an explicit local absolute path');
  await fs.access(installedLoader);
  fixtureRoot = await fs.mkdtemp(path.join(tmpdir(), 'zentra-sample-tsx-test-'));
  apiRoot = path.join(fixtureRoot, 'apps', 'api');
  const sampleRoot = path.join(fixtureRoot, '.local', 'synthetic-preview');
  const fixtureConfig = {
    databaseUrl: 'postgresql://fixture-user:unused-fixture@127.0.0.1:54329/zentra_synthetic_preview_v1',
    setupTokenFile: path.join(sampleRoot, 'setup-token'), sampleRoot,
    environmentId: '11111111-1111-4111-8111-111111111111', buildRunId: '22222222-2222-4222-8222-222222222222',
    storeUrl: 'http://localhost:4174', consoleUrl: 'http://localhost:3002', apiUrl: 'http://localhost:4102/api',
  };
  // Use the production scrubber. The fixture never imports API/framework modules or uses its dummy DB URL.
  cleanEnvironment = { ...cleanChildEnvironment(process.env, fixtureConfig, 'ab'.repeat(32)), TSX_DISABLE_CACHE: '1' };
  await fs.mkdir(path.join(apiRoot, 'src'), { recursive: true });
  await fs.mkdir(path.join(fixtureRoot, 'scripts'));
  await fs.writeFile(path.join(fixtureRoot, 'package.json'), JSON.stringify({ type: 'module' }));
  await fs.writeFile(path.join(fixtureRoot, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler' }, include: ['src'],
  }));
  await fs.writeFile(path.join(apiRoot, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', experimentalDecorators: true },
    include: ['src/**/*.ts'], exclude: ['node_modules', 'dist'],
  }));
  decorated = path.join(apiRoot, 'src', 'decorated.ts');
  await fs.writeFile(decorated, [
    'const applied: string[] = [];',
    'function LegacyClass(_constructor: Function) { applied.push("class"); }',
    'function LegacyParameter(_target: object, _property: string | symbol | undefined, index: number) { applied.push("parameter:" + index); }',
    '@LegacyClass',
    'class PureDecorated { constructor(@LegacyParameter readonly label: string) {} }',
    'const instance = new PureDecorated("local-fixture");',
    'export const specimen = { label: instance.label, applied };',
    '',
  ].join('\n'));
  importer = path.join(fixtureRoot, 'scripts', 'import-decorator.mjs');
  await fs.writeFile(importer, [
    'import assert from "node:assert/strict";',
    'import { pathToFileURL } from "node:url";',
    'const { specimen } = await import(pathToFileURL(process.argv[2]).href);',
    'assert.equal(specimen.label, "local-fixture");',
    'assert.deepEqual(specimen.applied.slice().sort(), ["class", "parameter:0"]);',
    'process.stdout.write("decorator-fixture:ok\\n");',
    '',
  ].join('\n'));
});

after(async () => {
  if (!fixtureRoot) return;
  if (preservedChildren.size) return; // Keep files needed by an unconfirmed process; no forced cleanup.
  assert.equal(path.dirname(path.resolve(fixtureRoot)), path.resolve(tmpdir()));
  assert.ok(path.basename(fixtureRoot).startsWith('zentra-sample-tsx-test-'));
  await fs.rm(fixtureRoot, { recursive: true, force: true });
});

async function transform(cwd, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', pathToFileURL(installedLoader).href, importer, decorated], {
      cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    const observation = setTimeout(() => {
      preservedChildren.add(child);
      child.unref(); child.stdout.unref?.(); child.stderr.unref?.();
      reject(new Error(`Decorator fixture did not exit within 10 seconds. Process ${child.pid ?? 'unknown'} and fixture ${fixtureRoot} preserved; no termination requested.`));
    }, 10000);
    child.stdout.on('data', bytes => { stdout += bytes; });
    child.stderr.on('data', bytes => { stderr += bytes; });
    child.once('error', error => { clearTimeout(observation); reject(error); });
    child.once('close', (code, signal) => { clearTimeout(observation); preservedChildren.delete(child); resolve({ code, signal, stdout, stderr }); });
  });
}

test('installed TSX reproduces root-cwd parameter decorator failure without the API config', async () => {
  const result = await transform(fixtureRoot, cleanEnvironment);
  assert.notEqual(result.code, 0);
  assert.equal(result.signal, null, 'the fixture should fail its transform rather than time out');
  assert.match(result.stderr, /TransformError/);
  assert.match(result.stderr, /Parameter decorators only work when experimental decorators are enabled/);
});

test('explicit API tsconfig transforms dynamically imported decorated TS from root cwd', async () => {
  const env = apiTypeScriptEnvironment(cleanEnvironment, fixtureRoot);
  assert.equal(env.TSX_TSCONFIG_PATH, path.resolve(fixtureRoot, 'apps/api/tsconfig.json'));
  const result = await transform(fixtureRoot, env);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.signal, null);
  assert.equal(result.stdout, 'decorator-fixture:ok\n');
});

test('explicit API tsconfig also transforms the same import from API cwd', async () => {
  const result = await transform(apiRoot, apiTypeScriptEnvironment(cleanEnvironment, fixtureRoot));
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.signal, null);
  assert.equal(result.stdout, 'decorator-fixture:ok\n');
});

test('an inherited unrelated tsconfig is replaced without mutating the caller environment', async () => {
  const inherited = { ...cleanEnvironment, TSX_TSCONFIG_PATH: path.join(fixtureRoot, 'tsconfig.json') };
  const beforeEnvironment = { ...inherited };
  const env = apiTypeScriptEnvironment(inherited, fixtureRoot);
  assert.deepEqual(inherited, beforeEnvironment);
  assert.notEqual(env.TSX_TSCONFIG_PATH, inherited.TSX_TSCONFIG_PATH);
  assert.equal(env.TSX_TSCONFIG_PATH, path.resolve(fixtureRoot, 'apps/api/tsconfig.json'));
  const result = await transform(fixtureRoot, env);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, 'decorator-fixture:ok\n');
});
