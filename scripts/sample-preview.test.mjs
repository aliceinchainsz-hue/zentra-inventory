import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer, createConnection } from 'node:net';
import { once } from 'node:events';
import path from 'node:path';
import {
  SAMPLE_DATABASE, SAMPLE_FORMAT, validateDatabaseTarget, validateConfig,
  assertMarker, assertEmptySeedTarget, verifyDigest, cleanChildEnvironment,
  assertServiceIdentity, acquirePorts, generatedSampleConfigCanRestore, shutdownOwnedSupervisor, supervisorPipePath, serializeControlMessage,
} from './sample-preview-guard.mjs';
import { assertSampleDatabase, migrationDigest, fingerprint, assertFingerprint } from './sample-preview-database.mjs';

test('Windows failure cleanup requests authenticated shutdown and waits for voluntary supervisor exit', async () => {
  const calls = [], supervisor = { pid: 123, exitCode: null, kill() { throw new Error('Forced termination is forbidden.'); } };
  const result = await shutdownOwnedSupervisor(supervisor, async () => { calls.push('authenticated-child-stop'); return { status: 'stopped' }; }, async () => { calls.push('wait-for-supervisor-exit'); supervisor.exitCode = 0; });
  assert.deepEqual(calls, ['authenticated-child-stop', 'wait-for-supervisor-exit']);
  assert.deepEqual(result, { cleanupConfirmed: true, preserved: false });
});

test('confirmed service cleanup with a live supervisor preserves ownership instead of forcing exit', async () => {
  const supervisor = { pid: 123, exitCode: null, kill() { throw new Error('Forced termination is forbidden.'); } };
  assert.deepEqual(await shutdownOwnedSupervisor(supervisor, async () => ({ status: 'stopped' }), async () => {}), { cleanupConfirmed: true, preserved: true });
});

test('unconfirmed or denied supervisor shutdown preserves the live owner and never kills it', async () => {
  for (const response of [{ status: 'failed' }, { status: 'denied' }, null]) {
    let killed = false, waited = false;
    const supervisor = { pid: 123, exitCode: null, kill() { killed = true; } };
    const result = await shutdownOwnedSupervisor(supervisor, async () => response, async () => { waited = true; });
    assert.deepEqual(result, { cleanupConfirmed: false, preserved: true }); assert.equal(killed, false); assert.equal(waited, false);
  }
});

test('an unreachable supervisor keeps ownership while an already exited owner requires no kill', async () => {
  let killed = false;
  const supervisor = { pid: 123, exitCode: null, kill() { killed = true; } };
  assert.deepEqual(await shutdownOwnedSupervisor(supervisor, async () => { throw new Error('Pipe unavailable'); }, async () => {}), { cleanupConfirmed: false, preserved: true });
  supervisor.exitCode = 0;
  assert.deepEqual(await shutdownOwnedSupervisor(supervisor, async () => { throw new Error('Must not call an exited owner'); }, async () => {}), { cleanupConfirmed: true, preserved: false });
  assert.equal(killed, false);
});

const repoRoot = path.resolve('synthetic-preview-guard-fixture');
const sourceDigest = 'a1'.repeat(32);

test('the actual local control pipe path and newline protocol complete a unique round trip', { timeout: 5000 }, async () => {
  const config = { environmentId: randomUUID(), sampleRoot: tmpdir() }, pipe = supervisorPipePath(config);
  if (process.platform === 'win32') {
    const slash = String.fromCharCode(92), expected = slash + slash + '.' + slash + 'pipe' + slash + 'zentra-synthetic-preview-' + config.environmentId;
    assert.equal(pipe, expected); assert.equal([...pipe].filter(character => character === slash).length, 4);
  }
  const message = serializeControlMessage({ action: 'status', token: randomBytes(32).toString('hex') });
  assert.equal(message.charCodeAt(message.length - 1), 10); assert.equal(JSON.parse(message).action, 'status');
  const server = createServer({ allowHalfOpen: true }, socket => {
    let body = '', handled = false; socket.setEncoding('utf8'); socket.on('error', () => {});
    socket.on('data', chunk => {
      body += chunk; if (handled || !body.includes('\n')) return; handled = true;
      const parsed = JSON.parse(body); socket.end(JSON.stringify({ status: parsed.action === 'status' && parsed.token.length === 64 ? 'ready' : 'denied', environmentId: config.environmentId }));
    });
  });
  server.listen(pipe); await once(server, 'listening');
  const socket = createConnection(pipe); let response = ''; socket.setEncoding('utf8'); socket.on('data', chunk => { response += chunk; });
  try {
    await once(socket, 'connect'); socket.write(message.slice(0, 18)); socket.write(message.slice(18)); await once(socket, 'end');
    assert.deepEqual(JSON.parse(response), { status: 'ready', environmentId: config.environmentId });
  } finally { socket.destroy(); await new Promise(resolve => server.close(resolve)); }
});

function fixture(taskRepoRoot = repoRoot) {
  const database = new URL(`postgresql://127.0.0.1:54329/${SAMPLE_DATABASE}`);
  database.username = 'synthetic_guard_fixture';
  database.password = randomBytes(24).toString('hex');
  const sampleRoot = path.join(taskRepoRoot, '.local', 'synthetic-preview');
  return {
    format: SAMPLE_FORMAT, scope: 'isolated-synthetic',
    environmentId: randomUUID(), buildRunId: randomUUID(),
    databaseName: SAMPLE_DATABASE, databaseUrl: database.toString(), sampleRoot,
    setupTokenFile: path.join(sampleRoot, 'setup-token'),
    controlTokenFile: path.join(sampleRoot, 'control-token'),
    accountFile: path.join(sampleRoot, 'accounts.json'),
    apiUrl: 'http://localhost:4102/api', storeUrl: 'http://localhost:4174',
    consoleUrl: 'http://localhost:3002',
  };
}
const marker = config => ({
  format: SAMPLE_FORMAT, scope: 'isolated-synthetic', databaseName: SAMPLE_DATABASE,
  environmentId: config.environmentId, seedStatus: 'ready',
});
function databaseMutation(config, change) {
  const url = new URL(config.databaseUrl); change(url); return url.toString();
}

test('the only accepted database target has local credentials and the dedicated persistent name', () => {
  const config = fixture();
  assert.equal(SAMPLE_DATABASE, 'zentra_synthetic_preview_v1');
  assert.equal(SAMPLE_FORMAT, 1);
  assert.doesNotThrow(() => validateDatabaseTarget(config.databaseUrl));
  const badTargets = [
    ['', 'missing URL'],
    [databaseMutation(config, url => { url.pathname = '/zentra'; }), 'ordinary database'],
    [databaseMutation(config, url => { url.pathname = '/zentra_test_123'; }), 'acceptance database'],
    [databaseMutation(config, url => { url.hostname = 'example.invalid'; }), 'remote host'],
    [databaseMutation(config, url => { url.hostname = '0.0.0.0'; }), 'wildcard host'],
    [databaseMutation(config, url => { url.port = '5432'; }), 'ordinary PostgreSQL port'],
    [databaseMutation(config, url => { url.username = ''; }), 'missing username'],
    [databaseMutation(config, url => { url.password = ''; }), 'missing password'],
    [databaseMutation(config, url => { url.search = '?sslmode=require'; }), 'URL parameters'],
    [databaseMutation(config, url => { url.hash = '#other'; }), 'URL fragment'],
    [config.databaseUrl.replace(/^postgresql:/, 'https:'), 'wrong protocol'],
  ];
  for (const [raw, label] of badTargets) assert.throws(() => validateDatabaseTarget(raw), undefined, label);
  assert.throws(() => validateDatabaseTarget(config.databaseUrl, 'zentra'), undefined, 'caller cannot approve the ordinary database');
});

test('configuration cannot redirect sample services, identifiers, or private files outside their scope', () => {
  const config = fixture();
  assert.doesNotThrow(() => validateConfig(config, repoRoot));
  const badConfigs = [
    ['format', 2], ['scope', 'normal'], ['environmentId', 'not-a-uuid'], ['buildRunId', 'not-a-uuid'],
    ['databaseName', 'zentra'], ['sampleRoot', path.join(repoRoot, '.local')],
    ['apiUrl', 'http://127.0.0.1:4102/api'], ['apiUrl', 'http://localhost:4100/api'],
    ['apiUrl', 'http://localhost:4102/api?target=normal'], ['apiUrl', 'http://localhost:4102/api#other'],
    ['apiUrl', 'https://localhost:4102/api'], ['storeUrl', 'http://localhost:4173'],
    ['storeUrl', 'http://example.invalid:4174'], ['consoleUrl', 'http://localhost:3000'],
    ['consoleUrl', 'http://localhost:3002/unexpected'],
    ['setupTokenFile', path.join(repoRoot, 'setup-token')],
    ['accountFile', path.join(config.sampleRoot, '..', 'accounts.json')],
    ['controlTokenFile', path.join(repoRoot, 'control-token')],
  ];
  for (const [field, value] of badConfigs) {
    assert.throws(() => validateConfig({ ...config, [field]: value }, repoRoot), undefined, field);
  }
  for (const field of ['environmentId', 'buildRunId', 'setupTokenFile', 'accountFile', 'controlTokenFile']) {
    const incomplete = { ...config }; delete incomplete[field];
    assert.throws(() => validateConfig(incomplete, repoRoot), undefined, `missing ${field}`);
  }
});

test('resume requires the owned database marker and completed seed state', () => {
  const config = fixture(), ready = marker(config);
  assert.doesNotThrow(() => assertMarker(ready, config));
  for (const value of [undefined, null, {}, { ...ready, format: 2 }, { ...ready, scope: 'normal' },
    { ...ready, databaseName: 'zentra' }, { ...ready, environmentId: randomUUID() },
    { ...ready, seedStatus: 'seeding' }, { ...ready, seedStatus: 'failed' }]) {
    assert.throws(() => assertMarker(value, config));
  }
  const missingSeed = { ...ready }; delete missingSeed.seedStatus;
  assert.throws(() => assertMarker(missingSeed, config));
  assert.throws(() => assertMarker({ ...ready, seedStatus: 'seeding' }, config, { allowUnseeded: false }));
  assert.doesNotThrow(() => assertMarker({ ...ready, seedStatus: 'unseeded' }, config, { allowUnseeded: true }));
  assert.throws(() => assertMarker({ ...ready, seedStatus: 'failed' }, config, { allowUnseeded: true }));
});

test('provision refuses existing business records in every supplied table', () => {
  const tables = ['users', 'sessions', 'products', 'variants', 'inventory_balances', 'inventory_movements',
    'sales', 'sale_lines', 'inventory_reservations', 'external_orders', 'external_packages', 'external_order_lines',
    'idempotency_records', 'sync_jobs', 'sync_attempts', 'integration_inbox', 'sync_checkpoints',
    'channel_listings', 'channel_taxonomy_cache', 'stock_issues', 'audit_logs'];
  const empty = Object.fromEntries(tables.map(table => [table, 0]));
  assert.doesNotThrow(() => assertEmptySeedTarget(empty));
  for (const table of tables) assert.throws(() => assertEmptySeedTarget({ ...empty, [table]: 1 }), undefined, table);
  for (const counts of [undefined, {}, { users: -1 }, { users: '0' }, { users: 0.5 }]) {
    assert.throws(() => assertEmptySeedTarget(counts));
  }
});

test('digest verification is case independent but rejects malformed or different hashes', () => {
  assert.doesNotThrow(() => verifyDigest(sourceDigest, sourceDigest.toUpperCase()));
  assert.doesNotThrow(() => verifyDigest(sourceDigest.toUpperCase(), sourceDigest));
  assert.throws(() => verifyDigest('b2'.repeat(32), sourceDigest));
  for (const malformed of ['', 'a'.repeat(63), 'z'.repeat(64), undefined]) {
    assert.throws(() => verifyDigest(malformed, sourceDigest));
    assert.throws(() => verifyDigest(sourceDigest, malformed));
  }
});

test('child processes inherit only needed system settings and explicit isolated runtime values', () => {
  const config = fixture();
  const sentinel = 'outside-runtime-must-not-survive';
  const base = {
    PATH: 'guard-fixture-path', SystemRoot: 'guard-fixture-system-root', TEMP: 'guard-fixture-temp',
    DATABASE_URL: sentinel, SETUP_TOKEN_FILE: sentinel, NODE_ENV: 'production', HOST: '0.0.0.0', PORT: '4100',
    ALLOWED_ORIGINS: 'https://example.invalid', NODE_OPTIONS: '--require outside-module',
    TRENDYOL_API_KEY: sentinel, TRENDYOL_API_SECRET: sentinel, TRENDYOL_SELLER_ID: sentinel,
    TRENDYOL_PROVIDER_CONFIRMED: 'true', TRENDYOL_WRITES_ENABLED: 'true',
    TRENDYOL_PRODUCTION_WRITES_ENABLED: 'true', TRENDYOL_ORDER_INGEST_ENABLED: 'true',
    OPENAI_API_KEY: sentinel, AWS_ACCESS_KEY_ID: sentinel, AWS_SECRET_ACCESS_KEY: sentinel,
    HTTP_PROXY: sentinel, HTTPS_PROXY: sentinel, ZENTRA_ACCEPTANCE_RUN_ID: randomUUID(),
    ZENTRA_ACCEPTANCE_MANAGED: 'true', ZENTRA_E2E_BUILD_RUN_ID: randomUUID(),
    NEXT_PUBLIC_API_URL: 'https://example.invalid/api', VITE_API_URL: 'https://example.invalid/api',
    UNRELATED_SETTING: sentinel,
  };
  const original = structuredClone(base);
  const env = cleanChildEnvironment(base, config, sourceDigest);
  assert.deepEqual(base, original, 'scrubbing must leave the parent environment intact');
  assert.equal(env.PATH, base.PATH); assert.equal(env.SystemRoot, base.SystemRoot);
  assert.equal(env.DATABASE_URL, config.databaseUrl); assert.equal(env.SETUP_TOKEN_FILE, config.setupTokenFile);
  assert.equal(env.HOST, '127.0.0.1'); assert.equal(String(env.PORT), '4102');
  assert.equal(env.PAYMENT_MODE, 'test'); assert.notEqual(env.NODE_ENV, 'production');
  assert.equal(env.NODE_OPTIONS, '');
  assert.deepEqual(new Set(env.ALLOWED_ORIGINS.split(',')), new Set(['http://localhost:4174', 'http://localhost:3002']));
  for (const name of ['TRENDYOL_API_KEY', 'TRENDYOL_API_SECRET', 'TRENDYOL_SELLER_ID', 'TRENDYOL_PROVIDER_CONFIRMED']) {
    assert.equal(env[name], '', name);
  }
  for (const name of ['TRENDYOL_WRITES_ENABLED', 'TRENDYOL_PRODUCTION_WRITES_ENABLED', 'TRENDYOL_ORDER_INGEST_ENABLED']) {
    assert.equal(env[name], 'false', name);
  }
  for (const name of ['OPENAI_API_KEY', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'HTTP_PROXY', 'HTTPS_PROXY',
    'ZENTRA_ACCEPTANCE_RUN_ID', 'ZENTRA_ACCEPTANCE_MANAGED', 'ZENTRA_E2E_BUILD_RUN_ID', 'UNRELATED_SETTING']) {
    assert.equal(env[name], undefined, name);
  }
  assert.ok(!Object.values(env).includes(sentinel));
});

test('HTTP readiness must prove the owned API and frontend build identities', () => {
  const config = fixture();
  const identities = [
    { ok: true, app: 'zentra-api', sampleEnvironmentId: config.environmentId, sampleBuildRunId: config.buildRunId,
      databaseScope: 'isolated-synthetic', paymentMode: 'test', sourceDigest },
    ...['zentra-store', 'zentra-console'].map(app => ({ app, scope: 'isolated-synthetic',
      environmentId: config.environmentId, buildRunId: config.buildRunId, apiBase: config.apiUrl, sourceDigest })),
  ];
  for (const expected of identities) {
    assert.doesNotThrow(() => assertServiceIdentity({ ...expected }, expected));
    assert.throws(() => assertServiceIdentity({ ok: true }, expected));
    assert.throws(() => assertServiceIdentity(null, expected));
    for (const field of Object.keys(expected)) {
      const missing = { ...expected }; delete missing[field];
      assert.throws(() => assertServiceIdentity(missing, expected), undefined, `${expected.app} missing ${field}`);
      assert.throws(() => assertServiceIdentity({ ...expected, [field]: 'foreign-or-stale' }, expected), undefined, `${expected.app} ${field}`);
    }
  }
});

test('port acquisition refuses an occupied loopback port without stopping its owner', async () => {
  const owner = createServer(); owner.listen({ host: '127.0.0.1', port: 0, exclusive: true });
  await once(owner, 'listening');
  const port = owner.address().port;
  try {
    await assert.rejects(() => acquirePorts([port]));
    assert.equal(owner.listening, true);
  } finally { await new Promise((resolve, reject) => owner.close(error => error ? reject(error) : resolve())); }
});

test('a failed multi-port acquisition releases its earlier holds', async () => {
  const owner = createServer(), candidate = createServer();
  owner.listen({ host: '127.0.0.1', port: 0, exclusive: true });
  candidate.listen({ host: '127.0.0.1', port: 0, exclusive: true });
  await Promise.all([once(owner, 'listening'), once(candidate, 'listening')]);
  const occupiedPort = owner.address().port, freePort = candidate.address().port;
  await new Promise((resolve, reject) => candidate.close(error => error ? reject(error) : resolve()));
  try {
    await assert.rejects(() => acquirePorts([freePort, occupiedPort]));
    assert.equal(owner.listening, true);
    const release = await acquirePorts([freePort]);
    await release();
    const releaseAgain = await acquirePorts([freePort]);
    await releaseAgain();
  } finally { await new Promise((resolve, reject) => owner.close(error => error ? reject(error) : resolve())); }
});

test('generated Next imports can restore only the exact owned UUID paths, including CRLF files', () => {
  const runId = randomUUID();
  const original = '/// <reference types="next" />\nimport "./.next/types/routes.d.ts";\nimport "./.next/types/root-params.d.ts";\n';
  const generated = original.replaceAll('./.next/types/', `./.next-synthetic/${runId}/types/`);
  assert.equal(generatedSampleConfigCanRestore('next-env.d.ts', original, generated, runId), true);
  assert.equal(generatedSampleConfigCanRestore('next-env.d.ts', original.replaceAll('\n', '\r\n'), generated, runId), true);
  assert.equal(generatedSampleConfigCanRestore('next-env.d.ts', original, generated.replaceAll('\n', '\r\n'), runId), true);
  const foreignRun = generated.replaceAll(runId, randomUUID());
  for (const current of [foreignRun, generated + 'import "./outside/types/routes.d.ts";\n',
    generated.replace('/types/routes.d.ts', '/types/arbitrary.d.ts'),
    generated.replace('reference types="next"', 'reference types="outside"')]) {
    assert.equal(generatedSampleConfigCanRestore('next-env.d.ts', original, current, runId), false);
  }
  assert.equal(generatedSampleConfigCanRestore('next-env.d.ts', original, original, runId), false);
  assert.equal(generatedSampleConfigCanRestore('next-env.d.ts', original, generated, 'not-a-uuid'), false);
  assert.equal(generatedSampleConfigCanRestore('other.d.ts', original, generated, runId), false);
});

test('generated tsconfig includes can restore without overwriting unrelated concurrent settings or paths', () => {
  const runId = randomUUID();
  const before = { compilerOptions: { strict: true, paths: { '@/*': ['./*'] } }, include: ['next-env.d.ts', '**/*.ts', '**/*.tsx', '.next/types/**/*.ts'], exclude: ['node_modules'] };
  const generatedIncludes = [`.next-synthetic/${runId}/types/**/*.ts`, `.next-synthetic/${runId}/dev/types/**/*.ts`];
  const after = { ...before, include: [...before.include, ...generatedIncludes] };
  const original = JSON.stringify(before, null, 2), generated = JSON.stringify(after, null, 2);
  assert.equal(generatedSampleConfigCanRestore('tsconfig.json', original, generated, runId), true);
  assert.equal(generatedSampleConfigCanRestore('tsconfig.json', original.replaceAll('\n', '\r\n'), generated.replaceAll('\n', '\r\n'), runId), true);
  const concurrentSettings = { ...after, compilerOptions: { ...before.compilerOptions, strict: false } };
  const concurrentAlias = { ...after, compilerOptions: { ...before.compilerOptions, paths: { '@/*': ['./new/*'] } } };
  const arbitraryPath = { ...after, include: [...after.include, 'outside/**/*.ts'] };
  const foreignRun = { ...after, include: [...before.include, `.next-synthetic/${randomUUID()}/types/**/*.ts`] };
  const unexpectedRoute = { ...after, include: [...after.include, `.next-synthetic/${runId}/routes/**/*.ts`] };
  for (const current of [concurrentSettings, concurrentAlias, arbitraryPath, foreignRun, unexpectedRoute]) {
    assert.equal(generatedSampleConfigCanRestore('tsconfig.json', original, JSON.stringify(current), runId), false);
  }
  for (const current of [original, 'not JSON', JSON.stringify({ ...after, include: null })]) {
    assert.equal(generatedSampleConfigCanRestore('tsconfig.json', original, current, runId), false);
  }
});

function mockClient(handler) {
  const queries = [];
  return { queries, async query(sql, values) { queries.push({ sql, values }); return handler(sql, values); } };
}
const activeSample = { name: SAMPLE_DATABASE, host: '127.0.0.1', port: 54329 };

function postgresInetClient(inetAddress, { name = SAMPLE_DATABASE, port = 54329 } = {}) {
  return mockClient(sql => {
    if (sql.includes('current_database()')) {
      // PostgreSQL inet::text retains the mask; host(inet) returns only its address.
      const address = /host\s*\(\s*inet_server_addr\s*\(\s*\)\s*\)/i.test(sql)
        ? inetAddress.split('/')[0] : inetAddress;
      return { rows: [{ name, host: address, port }] };
    }
    if (sql.includes('to_regclass')) return { rows: [{ marker: null }] };
    assert.fail('no SQL may follow a missing ownership marker');
  });
}

test('PostgreSQL host extraction accepts the observed IPv4 inet mask and advances to ownership validation', async () => {
  const config = fixture();
  const cast = postgresInetClient('127.0.0.1/32');
  const legacy = await cast.query('SELECT current_database() AS name,inet_server_addr()::text AS host,inet_server_port() AS port');
  assert.equal(legacy.rows[0].host, '127.0.0.1/32', 'the mock preserves the observed PostgreSQL inet cast behavior');
  const client = postgresInetClient('127.0.0.1/32');
  await assert.rejects(() => assertSampleDatabase(client, config, repoRoot), /ownership marker/);
  assert.equal(client.queries.length, 2, 'valid host extraction must reach the marker check');
  assert.match(client.queries[0].sql, /host\s*\(\s*inet_server_addr\s*\(\s*\)\s*\)\s+AS\s+host/i);
  assert.match(client.queries[1].sql, /to_regclass/);
});

test('host extraction preserves exact database, address, and port refusal before subsequent SQL', async () => {
  const config = fixture();
  const rejected = [
    ['127.0.0.2/32', {}, 'another IPv4 loopback address'],
    ['::1/128', {}, 'IPv6 loopback'],
    ['192.0.2.10/32', {}, 'remote address'],
    ['127.0.0.1/32', { port: 5432 }, 'another PostgreSQL port'],
    ['127.0.0.1/32', { name: 'zentra' }, 'ordinary database'],
  ];
  for (const [address, identity, label] of rejected) {
    const client = postgresInetClient(address, identity);
    await assert.rejects(() => assertSampleDatabase(client, config, repoRoot), /Active PostgreSQL connection/, label);
    assert.equal(client.queries.length, 1, `${label}: no marker, migration, catalog, or ledger query may follow`);
    assert.match(client.queries[0].sql, /host\s*\(\s*inet_server_addr\s*\(\s*\)\s*\)\s+AS\s+host/i);
  }
});

test('all runner and database identity SQL extracts host addresses instead of casting masked inet values', async () => {
  for (const name of ['sample-preview.mjs', 'sample-preview-database.mjs']) {
    const source = await fs.readFile(new URL(name, import.meta.url), 'utf8');
    const identityQueries = [...source.matchAll(/\bSELECT\s+current_database\s*\(\s*\)[^'"\r\n]*/gi)].map(match => match[0]);
    assert.ok(identityQueries.length > 0, `${name}: active database identity checks must remain present`);
    for (const sql of identityQueries) {
      assert.match(sql, /host\s*\(\s*inet_server_addr\s*\(\s*\)\s*\)\s+AS\s+host/i, name);
      assert.match(sql, /inet_server_port\s*\(\s*\)\s+AS\s+port/i, name);
    }
    assert.doesNotMatch(source, /inet_server_addr\s*\(\s*\)\s*::\s*text\b/i, name);
  }
});

test('a good configured URL cannot authorize a connection to the ordinary database', async () => {
  const config = fixture();
  const client = mockClient(() => ({ rows: [{ ...activeSample, name: 'zentra' }] }));
  await assert.rejects(() => assertSampleDatabase(client, config, repoRoot), /Active PostgreSQL connection/);
  assert.equal(client.queries.length, 1, 'no marker, migration, catalog, or ledger query may follow the failed connection check');
  assert.match(client.queries[0].sql, /SELECT current_database\(\)/);
});

test('an active sample connection without an ownership marker stops before migration or business queries', async () => {
  const config = fixture();
  const client = mockClient(sql => {
    if (sql.includes('current_database()')) return { rows: [activeSample] };
    if (sql.includes('to_regclass')) return { rows: [{ marker: null }] };
    assert.fail('unexpected SQL after missing ownership marker');
  });
  await assert.rejects(() => assertSampleDatabase(client, config, repoRoot), /ownership marker/);
  assert.equal(client.queries.length, 2);
});

test('an incomplete persisted seed stops before migration verification or any business query', async () => {
  const config = fixture();
  const client = mockClient(sql => {
    if (sql.includes('current_database()')) return { rows: [activeSample] };
    if (sql.includes('to_regclass')) return { rows: [{ marker: 'zentra_synthetic_environment' }] };
    if (sql.includes('FROM zentra_synthetic_environment')) return { rows: [{ ...marker(config), seedStatus: 'failed' }] };
    assert.fail('unexpected SQL after incomplete seed marker');
  });
  await assert.rejects(() => assertSampleDatabase(client, config, repoRoot), /dataset is incomplete/);
  assert.equal(client.queries.length, 3);
});

test('a changed migration checksum stops database resume before catalog and ledger access', async () => {
  const temporaryRoot = await fs.mkdtemp(path.join(tmpdir(), 'zentra-sample-migration-test-'));
  try {
    const directory = path.join(temporaryRoot, 'apps', 'api', 'migrations');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, '001_fixture.sql'), 'SELECT 1;\n', 'utf8');
    const config = fixture(temporaryRoot), migration = await migrationDigest(temporaryRoot);
    const client = mockClient(sql => {
      if (sql.includes('current_database()')) return { rows: [activeSample] };
      if (sql.includes('to_regclass')) return { rows: [{ marker: 'zentra_synthetic_environment' }] };
      if (sql.includes('FROM zentra_synthetic_environment')) return { rows: [{ ...marker(config), migrationDigest: migration.digest }] };
      if (sql.includes('FROM schema_migrations')) return { rows: [{ name: '001_fixture.sql', checksum: '00'.repeat(32) }] };
      assert.fail('unexpected SQL after failed migration hash');
    });
    await assert.rejects(() => assertSampleDatabase(client, config, temporaryRoot), /SHA256 integrity/);
    assert.equal(client.queries.length, 4);
    assert.match(client.queries.at(-1).sql, /FROM schema_migrations/);
  } finally {
    assert.equal(path.dirname(path.resolve(temporaryRoot)), path.resolve(tmpdir()));
    assert.ok(path.basename(temporaryRoot).startsWith('zentra-sample-migration-test-'));
    await fs.rm(temporaryRoot, { recursive: true, force: true });
  }
});

const normalBusinessTables = ['users', 'sessions', 'products', 'variants', 'inventory_balances', 'inventory_movements',
  'sales', 'sale_lines', 'inventory_reservations', 'idempotency_records', 'sync_jobs', 'sync_attempts',
  'integration_inbox', 'sync_checkpoints', 'channel_listings', 'channel_taxonomy_cache', 'stock_issues',
  'audit_logs', 'external_orders', 'external_packages', 'external_order_lines'];
function normalRows() {
  return {
    ...Object.fromEntries(normalBusinessTables.map(table => [table, [{ id: `${table}-fixture`, value: 'unchanged' }]])),
    schema_migrations: [{ name: 'fixture.sql', checksum: 'fixture-checksum' }],
    system_state: [{ key: 'worker_heartbeat', value: 'earlier' }, { key: 'recovery_mode', value: false }, { key: 'worker_heartbeat_extra', value: 'business-value' }],
  };
}
function fingerprintClient(data) {
  return mockClient(sql => {
    if (sql.includes('FROM pg_tables')) return { rows: Object.keys(data).sort().map(tablename => ({ tablename })) };
    const table = sql.match(/FROM "([a-z_]+)" t\b/)?.[1];
    assert.ok(table && data[table], 'fingerprint must inspect a known public table');
    const filtered = sql.includes("WHERE t.key <> 'worker_heartbeat'");
    if (table === 'system_state') assert.equal(filtered, true, 'only the expected normal worker heartbeat is excluded');
    else assert.equal(sql.includes(' WHERE '), false, `${table} business rows cannot be filtered`);
    const rows = filtered ? data[table].filter(row => row.key !== 'worker_heartbeat') : data[table];
    const digest = createHash('md5').update(rows.map(row => JSON.stringify(row)).sort().join('')).digest('hex');
    return { rows: [{ count: rows.length, digest }] };
  });
}

test('normal fingerprints allow heartbeat liveness while comparing all other table counts and digests', async () => {
  const rows = normalRows(), before = await fingerprint(fingerprintClient(rows));
  assert.deepEqual(Object.keys(before).sort(), [...normalBusinessTables, 'schema_migrations', 'system_state'].sort());
  assert.equal(before.system_state.count, 2);
  const heartbeatOnly = structuredClone(rows); heartbeatOnly.system_state[0].value = 'later';
  const unchanged = await fingerprint(fingerprintClient(heartbeatOnly));
  assert.deepEqual(unchanged, before); assert.doesNotThrow(() => assertFingerprint(before, unchanged));
  for (const table of [...normalBusinessTables, 'schema_migrations']) {
    const changedValue = structuredClone(rows); changedValue[table][0].value = 'changed';
    const changedDigest = await fingerprint(fingerprintClient(changedValue));
    assert.equal(changedDigest[table].count, before[table].count);
    assert.notEqual(changedDigest[table].digest, before[table].digest);
    assert.throws(() => assertFingerprint(before, changedDigest), undefined, `${table} changed content`);
    const addedRow = structuredClone(rows); addedRow[table].push({ id: 'extra-fixture', value: 'new' });
    const changedCount = await fingerprint(fingerprintClient(addedRow));
    assert.equal(changedCount[table].count, before[table].count + 1);
    assert.throws(() => assertFingerprint(before, changedCount), undefined, `${table} changed count`);
  }
  for (const index of [1, 2]) {
    const changedState = structuredClone(rows); changedState.system_state[index].value = 'changed';
    const changed = await fingerprint(fingerprintClient(changedState));
    assert.throws(() => assertFingerprint(before, changed));
  }
});

test('synthetic runtime sources contain no SQL database/table drop or truncation statements', async () => {
  const directory = new URL('./', import.meta.url);
  const files = (await fs.readdir(directory)).filter(name => name.startsWith('sample-preview') && !name.endsWith('.test.mjs') && /\.(mjs|sql)$/.test(name));
  assert.ok(files.includes('sample-preview.mjs') && files.includes('sample-preview-database.mjs') && files.includes('sample-preview-seed.mjs'));
  const destructiveSql = /\b(?:DROP\s+(?:DATABASE|TABLE|SCHEMA)\b|TRUNCATE\s+(?:(?:TABLE|ONLY)\s+)?[A-Za-z"'])/i;
  for (const name of files) {
    assert.doesNotMatch(await fs.readFile(new URL(name, directory), 'utf8'), destructiveSql, name);
  }
});

test('sample lifecycle uses owned graceful channels and has no forced termination option', async () => {
  const directory = new URL('./', import.meta.url);
  const files = (await fs.readdir(directory)).filter(name => name.startsWith('sample-preview') && !name.endsWith('.test.mjs') && name.endsWith('.mjs'));
  for (const name of files) {
    const text = await fs.readFile(new URL(name, directory), 'utf8');
    assert.doesNotMatch(text, /\.kill\s*\(|\bprocess\.abort\s*\(|\bSIGKILL\b|\bkillSignal\s*:/, name);
    assert.doesNotMatch(text, /spawn\([\s\S]{0,600}\btimeout\s*:/, `${name} must not let spawn terminate on timeout`);
  }
  const runner = await fs.readFile(new URL('sample-preview.mjs', directory), 'utf8');
  assert.match(runner, /spawnOwnedService\(\{ root: repoRoot, runId: config\.buildRunId/);
  assert.match(runner, /stopOwnedService\(record/);
  assert.match(runner, /shutdownOwnedLifecycle\(services/);
  assert.match(runner, /confirmOwnedReadiness\(services, ownedServiceIsClosed/);
  assert.match(runner, /'sample-expiry', 'module', \['scripts\/sample-preview-expiry\.mjs', repoRoot\]/);
  assert.match(runner, /handedOff = true; ending = true/);
  const worker = await fs.readFile(new URL('sample-preview-expiry.mjs', directory), 'utf8');
  assert.match(worker, /export async function shutdownOwnedService\(\)/);
  assert.match(worker, /await loop\.shutdown\(\)/);
  assert.match(worker, /await db\.onModuleDestroy\(\)/);
  assert.match(worker, /await client\.end\(\)/);
});
