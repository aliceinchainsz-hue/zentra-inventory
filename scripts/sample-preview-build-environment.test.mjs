import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  SAMPLE_DATABASE, SAMPLE_FORMAT, SAMPLE_SCOPE, cleanChildEnvironment,
  apiTypeScriptEnvironment, generatedSampleConfigCanRestore, verifyDigest,
} from './sample-preview-guard.mjs';

// Only public sibling source is read. Every build/service/filesystem dependency
// inside the extracted runner sections is injected; no process is spawned.
const runner = (await fs.readFile(new URL('./sample-preview.mjs', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const source = { digest: '34'.repeat(32) };
const repoRoot = path.resolve('synthetic-browser-environment-fixture');
const sampleRoot = path.join(repoRoot, '.local', 'synthetic-preview');
const config = Object.freeze({
  format: SAMPLE_FORMAT, scope: SAMPLE_SCOPE,
  environmentId: '10000000-0000-4000-8000-000000000001', buildRunId: '20000000-0000-4000-8000-000000000002',
  databaseName: SAMPLE_DATABASE, databaseUrl: `postgresql://synthetic_fixture:fixture_only_password@127.0.0.1:54329/${SAMPLE_DATABASE}`,
  sampleRoot, setupTokenFile: path.join(sampleRoot, 'setup-token'), controlTokenFile: path.join(sampleRoot, 'control-token'),
  accountFile: path.join(sampleRoot, 'accounts.json'), apiUrl: 'http://localhost:4102/api', storeUrl: 'http://localhost:4174', consoleUrl: 'http://localhost:3002',
});
const inherited = Object.freeze({
  PATH: 'synthetic-tool-path', SystemRoot: 'C:\\Windows', NODE_ENV: 'production', NODE_OPTIONS: '--inherited-loader-must-be-removed',
  DATABASE_URL: 'inherited-database-must-be-removed', SETUP_TOKEN_FILE: 'inherited-token-must-be-removed',
  TRENDYOL_API_KEY: 'synthetic-inherited-provider-key', TRENDYOL_API_SECRET: 'synthetic-inherited-provider-secret',
  TRENDYOL_SELLER_ID: 'synthetic-inherited-seller', TRENDYOL_PROVIDER_CONFIRMED: 'true', REMOTE_API_KEY: 'synthetic-other-secret',
});
const mockProcess = Object.freeze({ env: inherited, execPath: 'synthetic-node-executable', pid: 12345 });

function section(text, start, end, label) {
  assert.equal(text.split(start).length, 2, `Exactly one ${label} start is required`);
  const first = text.indexOf(start), last = text.indexOf(end, first + start.length);
  assert.ok(last > first, `${label} end is missing`);
  return text.slice(first, last);
}

function assertSafeBrowserEnvironment(env) {
  assert.equal(env.NODE_ENV, 'production');
  assert.equal(Object.hasOwn(env, 'DATABASE_URL'), false);
  assert.equal(Object.hasOwn(env, 'SETUP_TOKEN_FILE'), false);
  assert.equal(Object.hasOwn(env, 'REMOTE_API_KEY'), false);
  assert.equal(env.NODE_OPTIONS, ''); assert.equal(env.PAYMENT_MODE, 'test');
  assert.equal(env.ALLOWED_ORIGINS, 'http://localhost:4174,http://localhost:3002');
  for (const key of ['TRENDYOL_API_KEY', 'TRENDYOL_API_SECRET', 'TRENDYOL_SELLER_ID', 'TRENDYOL_PROVIDER_CONFIRMED']) assert.equal(env[key], '');
  for (const key of ['TRENDYOL_WRITES_ENABLED', 'TRENDYOL_ORDER_INGEST_ENABLED', 'TRENDYOL_PRODUCTION_WRITES_ENABLED']) assert.equal(env[key], 'false');
  assert.equal(env.VITE_API_URL, config.apiUrl); assert.equal(env.NEXT_PUBLIC_API_URL, config.apiUrl);
  assert.equal(env.ZENTRA_SAMPLE_ENVIRONMENT_ID, config.environmentId); assert.equal(env.ZENTRA_SAMPLE_BUILD_RUN_ID, config.buildRunId);
  assert.equal(env.ZENTRA_SAMPLE_SOURCE_DIGEST, source.digest);
}

async function injectedBuild({ failConsole = false } = {}) {
  const calls = [], bundleCalls = [], writes = [], snapshots = [];
  const consoleDir = path.join(repoRoot, 'apps', 'console');
  const originals = new Map([
    [path.join(consoleDir, 'next-env.d.ts'), 'import "./.next/types/routes.d.ts";\n'],
    [path.join(consoleDir, 'tsconfig.json'), JSON.stringify({ include: ['src'] })],
  ]);
  const files = new Map(originals);
  files.set(path.join(repoRoot, 'apps/api/src/main.ts'), '// sampleServiceIdentity');
  files.set(path.join(repoRoot, 'apps/console/next.config.ts'), '// ZENTRA_SAMPLE_BUILD_ID');
  const mockFs = {
    async readFile(file, encoding) { assert.equal(encoding, 'utf8'); assert.ok(files.has(file), 'Only known public fixture paths may be read'); return files.get(file); },
    async writeFile(file, text) { assert.ok(originals.has(file), 'Only generated console fixture paths may be restored'); files.set(file, text); writes.push(file); },
  };
  const execute = async (label, executable, argv, env, options) => {
    calls.push({ label, executable, argv, env: structuredClone(env), options });
    if (label === 'sample-console-build') {
      files.set(path.join(consoleDir, 'next-env.d.ts'), `import "./.next-synthetic/${config.buildRunId}/types/routes.d.ts";\n`);
      files.set(path.join(consoleDir, 'tsconfig.json'), JSON.stringify({ include: ['src', `.next-synthetic/${config.buildRunId}/types/**/*.ts`, `.next-synthetic/${config.buildRunId}/dev/types/**/*.ts`] }));
      if (failConsole) throw new Error('Injected console fixture build failure');
    }
  };
  const importBoundary = "await import(pathToFileURL(path.join(repoRoot, 'scripts/service-identity.mjs')).href)";
  const extracted = section(runner, 'async function build(config, source) {', 'async function recoverFailedEmpty() {', 'actual build');
  assert.equal(extracted.split(importBoundary).length, 2, 'Exactly one installed service-identity import boundary may be injected');
  const injected = extracted.replace(importBoundary, 'await injectedServiceIdentity()');
  assert.equal((injected.match(/\bimport\s*\(/g) ?? []).length, 0, 'No unmocked dynamic import may remain in the actual build section');
  let identityImportCalls = 0;
  const injectedServiceIdentity = async () => {
    identityImportCalls++;
    return { assertBundleApiTarget: async (directory, apiUrl) => { assert.equal(apiUrl, config.apiUrl); bundleCalls.push(directory); } };
  };
  const dependencies = { fs: mockFs, path, repoRoot, process: mockProcess, cleanChildEnvironment, execute,
    generatedSampleConfigCanRestore, verifyDigest, SAMPLE_SCOPE, injectedServiceIdentity,
    sourceSnapshot: async () => { snapshots.push('read-public-source-digest'); return source; },
    privateWrite: async (file, value) => { writes.push({ file, value }); },
  };
  const build = new Function(...Object.keys(dependencies), injected + '\nreturn build;')(...Object.values(dependencies));
  let returned, error;
  try { returned = await build(config, source); } catch (failure) { error = failure; }
  return { calls, returned, error, files, originals, bundleCalls, writes, snapshots, identityImportCalls };
}

test('actual build statements use production browser children and return the unchanged development/test API environment', async () => {
  const result = await injectedBuild();
  assert.equal(result.error, undefined);
  assert.deepEqual(result.calls.map(call => call.label), ['sample-store-build', 'sample-console-build']);
  for (const call of result.calls) assertSafeBrowserEnvironment(call.env);
  assert.equal(result.calls[1].options.cwd, path.join(repoRoot, 'apps', 'console'));
  assert.deepEqual(result.returned, cleanChildEnvironment(inherited, config, source.digest));
  assert.equal(result.returned.NODE_ENV, 'development'); assert.equal(result.returned.DATABASE_URL, config.databaseUrl);
  assert.equal(result.returned.SETUP_TOKEN_FILE, config.setupTokenFile); assert.equal(result.returned.PAYMENT_MODE, 'test');
  assert.equal(inherited.NODE_ENV, 'production'); assert.equal(inherited.DATABASE_URL, 'inherited-database-must-be-removed');
  assert.equal(result.identityImportCalls, 1); assert.equal(result.bundleCalls.length, 2); assert.equal(result.snapshots.length, 1);
  for (const [file, original] of result.originals) assert.equal(result.files.get(file), original, 'Recognized Next generated configuration must be restored');
});

test('an injected production console build failure still restores both recognized generated configuration files', async () => {
  const result = await injectedBuild({ failConsole: true });
  assert.ok(result.error instanceof AggregateError);
  assert.equal(result.error.errors.length, 1); assert.equal(result.error.errors[0].message, 'Injected console fixture build failure');
  for (const call of result.calls) assertSafeBrowserEnvironment(call.env);
  for (const [file, original] of result.originals) assert.equal(result.files.get(file), original);
  assert.equal(result.writes.filter(write => typeof write === 'string').length, 2);
  assert.equal(result.identityImportCalls, 0); assert.equal(result.bundleCalls.length, 0);
});

test('actual four launch statements give only browser services production environments while API and expiry retain their isolated TSX environment', async () => {
  const supervisor = section(runner, 'async function supervise() {', '\ntry {\n  if (command', 'actual supervisor');
  const environmentStatements = section(supervisor, 'const env = cleanChildEnvironment(', 'const { spawnOwnedService,', 'actual supervisor environment');
  const launchStatements = section(supervisor, 'const loader = pathToFileURL(', 'await confirmOwnedReadiness(', 'actual four launch statements');
  assert.equal((launchStatements.match(/await service\(/g) ?? []).length, 4);
  assert.equal((environmentStatements.match(/\bimport\s*\(/g) ?? []).length, 0);
  assert.equal((launchStatements.match(/\bimport\s*\(/g) ?? []).length, 0);
  const calls = [];
  const service = async (name, kind, argv, cwd, url, identity, env, execArgv = []) => {
    assert.ok(env && typeof env === 'object', 'All actual launch calls must pass an explicit guarded environment');
    calls.push({ name, kind, argv, cwd, url, identity, env: structuredClone(env), execArgv });
  };
  const dependencies = { path, pathToFileURL, repoRoot, process: mockProcess, config, runtime: { sourceDigest: source.digest },
    cleanChildEnvironment, apiTypeScriptEnvironment, SAMPLE_SCOPE, service };
  const run = new AsyncFunction(...Object.keys(dependencies), environmentStatements + '\n' + launchStatements + '\nreturn { env, browser };');
  const returned = await run(...Object.values(dependencies));
  assert.deepEqual(calls.map(call => call.name), ['sample-api', 'sample-expiry', 'sample-store', 'sample-console']);
  assert.deepEqual(calls[0].identity, {
    ok: true, app: 'zentra-api', paymentMode: 'test', databaseScope: SAMPLE_SCOPE,
    sampleEnvironmentId: config.environmentId, sampleBuildRunId: config.buildRunId, sourceDigest: source.digest,
  });
  for (const [call, app] of [[calls[1], 'zentra-sample-expiry'], [calls[2], 'zentra-store'], [calls[3], 'zentra-console']]) {
    assert.deepEqual(call.identity, {
      app, scope: SAMPLE_SCOPE, environmentId: config.environmentId, buildRunId: config.buildRunId,
      apiBase: config.apiUrl, sourceDigest: source.digest,
    });
  }
  assert.deepEqual(returned.env, cleanChildEnvironment(inherited, config, source.digest));
  assertSafeBrowserEnvironment(returned.browser);
  const loader = pathToFileURL(path.join(repoRoot, 'apps/api/node_modules/tsx/dist/loader.mjs')).href;
  for (const call of calls.slice(0, 2)) {
    assert.equal(call.env.NODE_ENV, 'development'); assert.equal(call.env.PAYMENT_MODE, 'test');
    assert.equal(call.env.DATABASE_URL, config.databaseUrl); assert.equal(call.env.SETUP_TOKEN_FILE, config.setupTokenFile);
    assert.equal(call.env.TSX_TSCONFIG_PATH, path.join(repoRoot, 'apps', 'api', 'tsconfig.json'));
    assert.equal(call.cwd, path.join(repoRoot, 'apps', 'api')); assert.deepEqual(call.execArgv, ['--import', loader]);
    assert.equal(call.env.TRENDYOL_WRITES_ENABLED, 'false'); assert.equal(call.env.TRENDYOL_ORDER_INGEST_ENABLED, 'false');
    assert.equal(call.env.TRENDYOL_API_KEY, ''); assert.equal(Object.hasOwn(call.env, 'REMOTE_API_KEY'), false);
  }
  for (const call of calls.slice(2)) { assertSafeBrowserEnvironment(call.env); assert.deepEqual(call.execArgv, []); }
  assert.equal(calls[2].kind, 'vite-preview'); assert.equal(calls[3].kind, 'next-start');
  assert.equal(calls[2].cwd, repoRoot); assert.equal(calls[3].cwd, path.join(repoRoot, 'apps', 'console'));
  assert.deepEqual(calls[2].argv, ['--host', '127.0.0.1', '--port', '4174', '--strictPort', '--outDir', path.join('.synthetic-preview', config.buildRunId, 'store')]);
  assert.deepEqual(calls[3].argv, ['--hostname', '127.0.0.1', '--port', '3002']);
});
