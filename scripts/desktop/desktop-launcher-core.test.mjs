import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { decideStart, assertLoopbackListeners, validateDatabaseUrl, assertDatabaseIdentity, assertPostgresProcessIdentity, parseWindowsArguments, validateManifest, relativeFile, sha256, scanArtifactTree, validateRuntimeCachePolicy, runtimeCachePolicyFormat, cacheExtensions, assertNoWindowsReparsePaths, normalized } from './desktop-launcher-core.mjs';

const digest = 'a'.repeat(64), root = path.resolve('test-normal-profile'), runId = '11111111-1111-4111-8111-111111111111';
const profile = { kind: 'normal-local', databaseName: 'zentra', databaseHost: '127.0.0.1', databasePort: 54329, dataDirectory: '.local/pgdata', systemIdentifier: '7510000000000000001' };
const cold = { listeners: [], udpCount: 0, verifiedHealthy: false, postmasterPidPresent: false, acceptanceLockPresent: false, pgStatus: 3, clusterIdentityVerified: true };
const identity = { name: 'zentra', host: '127.0.0.1', port: 54329, datadir: path.join(root, '.local/pgdata'), systemIdentifier: profile.systemIdentifier };
const manifest = {
  format: 'zentra-desktop-release-v1', releaseId: runId, repoPath: root, source: { digest, fileCount: 305 }, profile,
  pg: { version: '18', binDirectory: '.local/pgsql/bin', postgresSha256: digest, pgCtlSha256: digest, controlDataSha256: digest }, nodeExecutablePath: process.execPath, nodeExecutableSha256: digest,
  console: { runId, distDirectory: `apps/console/.next-acceptance/${runId}`, buildId: 'verifiedBuild', identity: { app: 'zentra-console', runId, apiBase: 'http://127.0.0.1:4100/api', sourceDigest: digest } },
  store: { runId, distDirectory: `.acceptance/${runId}/store`, identity: { app: 'zentra-store', runId, apiBase: 'http://127.0.0.1:4100/api', sourceDigest: digest } },
  artifacts: [`apps/console/.next-acceptance/${runId}/BUILD_ID`, `apps/console/.next-acceptance/${runId}/server/app-paths-manifest.json`, `apps/console/.next-acceptance/${runId}/server/app/api/e2e-identity.body`, `.acceptance/${runId}/store/index.html`, `.acceptance/${runId}/store/__zentra_e2e.json`].map(path => ({ path, sha256: digest })),
  artifactTrees: [`apps/console/.next-acceptance/${runId}/server`, `apps/console/.next-acceptance/${runId}/static`, `.acceptance/${runId}/store`],
  runtimeCache: { format: runtimeCachePolicyFormat, directory: `apps/console/.next-acceptance/${runId}/server/route-cache`, allowedExtensions: [...cacheExtensions], maximumFiles: 512, maximumBytes: 67108864 },
  paymentMode: 'test', externalWrites: { trendyol: false, production: false, orderIngest: false }, normalEnvironment: { path: 'apps/api/.env', sha256: digest }, migrations: [{ name: '001_core.sql', checksum: digest }],
};

// Synthetic command-line fixture with a neutral example path and the diagnosis's
// PID/epoch/creation window. No active process lookup, PG start or SQL occurs.
const pgData = 'C:\\Users\\Example\\Zentra\\zentra-inventory\\.local\\pgdata';
const pgExecutable = 'C:\\Users\\Example\\Zentra\\zentra-inventory\\.local\\pgsql\\bin\\postgres.exe';
const pgExpected = { pid: 6900, epoch: 1791168950, dataDirectory: pgData, executable: pgExecutable, startWindow: { startedAt: '2026-10-05T02:55:50.241Z', finishedAt: '2026-10-05T02:55:50.539Z' } };
const pgActual = { pid: 6900, exe: pgExecutable, created: '2026-10-05T02:55:50.3306300Z', commandLine: `"${pgExecutable.replaceAll('\\', '/')}" -D "${pgData.replaceAll('\\', '/')}" -h 127.0.0.1 -p 54329` };
// Windows-only cases (absolute drive-letter Node path, native reparse-point child): skipped elsewhere, run in the CI Windows job.
const windowsOnly = { skip: process.platform !== 'win32' && 'Windows-only (runs in the CI windows-latest job)' };
test('PostgreSQL exact -D identity accepts proven forward-slash and equivalent Windows paths', () => {
  assert.doesNotThrow(() => assertPostgresProcessIdentity(pgActual, pgExpected));
  assert.doesNotThrow(() => assertPostgresProcessIdentity({ ...pgActual, commandLine: `"${pgExecutable}" "-D" "${pgData.toUpperCase()}"` }, pgExpected));
  const spacedData = 'C:\\Users\\Synthetic User\\Zentra\\.local\\pgdata';
  assert.doesNotThrow(() => assertPostgresProcessIdentity({ ...pgActual, commandLine: `"${pgExecutable}" -D "${spacedData.replaceAll('\\', '/')}"` }, { ...pgExpected, dataDirectory: spacedData }));
});
test('PostgreSQL exact -D identity rejects lookalike or incidental paths', () => {
  for (const commandLine of [`"${pgExecutable}" -D "${pgData}-other"`, `"${pgExecutable}" -D C:/other -c "example=${pgData}"`, `"${pgExecutable}" -D "${pgData}/foreign"`]) assert.throws(() => assertPostgresProcessIdentity({ ...pgActual, commandLine }, pgExpected));
});
test('PostgreSQL data argument rejects missing, duplicate, attached, alternate and malformed operands', () => {
  for (const tail of ['', '-D', '-D relative', '-D C:relative', '-D \\rooted', `-D "${pgData}" -D "${pgData}"`, `-D${pgData}`, `--pgdata="${pgData}"`, `-D "${pgData}" --pgdata "${pgData}"`, `-D "${pgData}" --pgdata=${pgData}`, `-D "${pgData}`]) assert.throws(() => assertPostgresProcessIdentity({ ...pgActual, commandLine: `"${pgExecutable}" ${tail}` }, pgExpected));
});
test('PostgreSQL PID, executable and exact owned creation window remain mandatory', () => {
  for (const change of [{ pid: 6901 }, { exe: pgExecutable + '.other' }, { commandLine: `"${pgExecutable}.other" -D "${pgData}"` }, { created: '2026-10-05T02:55:48.900Z' }, { created: '2026-10-05T02:55:51.600Z' }, { created: 'invalid' }]) assert.throws(() => assertPostgresProcessIdentity({ ...pgActual, ...change }, pgExpected));
  assert.throws(() => assertPostgresProcessIdentity(pgActual, { ...pgExpected, epoch: pgExpected.epoch - 10 }));
  assert.throws(() => assertPostgresProcessIdentity(pgActual, { ...pgExpected, startWindow: { startedAt: 'invalid', finishedAt: 'invalid' } }));
});
test('Windows argument quoting preserves backslashes and rejects ambiguous unclosed input', () => {
  assert.deepEqual(parseWindowsArguments('"C:/program path/postgres.exe" -D "C:/data path" -c "key=a b"'), ['C:/program path/postgres.exe', '-D', 'C:/data path', '-c', 'key=a b']);
  assert.deepEqual(parseWindowsArguments(String.raw`a "b\\c" "d\"e" "f""g"`), ['a', String.raw`b\\c`, 'd"e', 'f"g']);
  for (const commandLine of ['', '   ', 'a "unclosed', 'a\nb', 'a\0b']) assert.throws(() => parseWindowsArguments(commandLine));
});

test('clean stopped normal cluster starts only new owned children', () => {
  assert.deepEqual(decideStart(cold), { action: 'start-owned', processControl: 'new-child-ipc-only', nativeRecovery: false, manualPidUnlink: false });
});
test('stale lock with status3 and verified cluster delegates validation to native PostgreSQL', () => {
  assert.deepEqual(decideStart({ ...cold, postmasterPidPresent: true }), { action: 'start-owned', processControl: 'new-child-ipc-only', nativeRecovery: true, manualPidUnlink: false });
});
test('status0 or ambiguous status blocks without any existing process control', () => {
  for (const pgStatus of [0, undefined, 1, 4]) assert.deepEqual(decideStart({ ...cold, pgStatus }), { action: 'blocked', code: 'PG_STATUS_NOT_STOPPED', processControl: false });
});
test('unknown cluster, acceptance run, any partial TCP listener and UDP occupancy preserve services', () => {
  assert.equal(decideStart({ ...cold, clusterIdentityVerified: false }).code, 'CLUSTER_IDENTITY_UNVERIFIED');
  assert.equal(decideStart({ ...cold, acceptanceLockPresent: true }).code, 'ACCEPTANCE_RUNNING');
  for (const port of [3000, 4100, 4173, 54329]) assert.deepEqual(decideStart({ ...cold, listeners: [{ address: '127.0.0.1', port, pid: 50 }] }), { action: 'blocked', code: 'PARTIAL_OR_FOREIGN_LISTENER', processControl: false });
  assert.equal(decideStart({ ...cold, udpCount: 1 }).code, 'PARTIAL_OR_FOREIGN_LISTENER');
});
test('verified active instance and sequential clicks reuse without adopting ownership', () => {
  let starts = 0, opens = 0, ready = false;
  for (let click = 0; click < 3; click++) {
    const listeners = ready ? [3000,4100,4173,54329].map((port,index) => ({ address:'127.0.0.1',port,pid:50+index })) : [];
    const next = decideStart({ ...cold, listeners, verifiedHealthy: ready });
    if (next.action === 'start-owned') { starts++; ready = true; }
    else assert.equal(next.processControl, false);
    opens++;
  }
  assert.equal(starts, 1); assert.equal(opens, 3);
});
test('complete service identity rejects extra/broad/nonmatching listeners', () => {
  const pids = { console: 10, api: 11, store: 12, postgres: 13 };
  const listeners = [{ address: '127.0.0.1', port: 3000, pid: 10 }, { address: '127.0.0.1', port: 4100, pid: 11 }, { address: '127.0.0.1', port: 4173, pid: 12 }, { address: '127.0.0.1', port: 54329, pid: 13 }];
  assert.doesNotThrow(() => assertLoopbackListeners(listeners, pids));
  for (const address of ['0.0.0.0', '::1']) assert.throws(() => assertLoopbackListeners([{ ...listeners[0], address }, ...listeners.slice(1)], pids));
  assert.throws(() => assertLoopbackListeners([{ ...listeners[0], pid: 999 }, ...listeners.slice(1)], pids));
  assert.throws(() => assertLoopbackListeners([...listeners, listeners[0]], pids));
});
test('normal database URL rejects test, remote, alternate port and query overrides', () => {
  assert.doesNotThrow(() => validateDatabaseUrl('postgresql://example:synthetic@127.0.0.1:54329/zentra'));
  for (const url of ['postgresql://example:synthetic@127.0.0.1:54329/zentra_test', 'postgresql://example:synthetic@remote:54329/zentra', 'postgresql://example:synthetic@127.0.0.1:54800/zentra', 'postgresql://example:synthetic@127.0.0.1:54329/zentra?options=override']) assert.throws(() => validateDatabaseUrl(url));
});
test('data directory and immutable PostgreSQL cluster identity must both match', () => {
  assert.doesNotThrow(() => assertDatabaseIdentity(identity, manifest));
  assert.throws(() => assertDatabaseIdentity({ ...identity, datadir: path.resolve('other-profile/.local/pgdata') }, manifest));
  assert.throws(() => assertDatabaseIdentity({ ...identity, systemIdentifier: '7510000000000000002' }, manifest));
  assert.throws(() => assertDatabaseIdentity({ ...identity, name: 'zentra_test' }, manifest));
});
test('release coherence rejects mismatched build/source/API/profile and live external writes', windowsOnly, () => {
  assert.doesNotThrow(() => validateManifest(manifest));
  for (const mutate of [value => { value.console.identity.sourceDigest = 'b'.repeat(64); }, value => { value.store.identity.sourceDigest = 'b'.repeat(64); }, value => { value.console.identity.apiBase = 'http://127.0.0.1:54801/api'; }, value => { value.console.distDirectory = 'apps/console/.next'; }, value => { value.profile.databaseName = 'zentra_test'; }, value => { value.paymentMode = 'live'; }, value => { value.externalWrites.trendyol = true; }]) { const value = structuredClone(manifest); mutate(value); assert.throws(() => validateManifest(value)); }
});
test('manifest file paths cannot escape the project or traverse linked-looking separators', () => {
  assert.doesNotThrow(() => relativeFile(root, 'scripts/desktop/test.mjs'));
  for (const file of ['../private', '/outside', 'scripts/../private', 'scripts\\desktop\\test.mjs', 'scripts//test']) assert.throws(() => relativeFile(root, file));
});

test('release requires a pinned absolute local Node executable and immutable owner manifest', () => {
  for (const value of [undefined, '', 'node.exe', '../node.exe', '\\\\remote\\node.exe', 'file:///C:/node.exe']) { const candidate = structuredClone(manifest); candidate.nodeExecutablePath = value; assert.throws(() => validateManifest(candidate)); }
  const missing = structuredClone(manifest); missing.artifacts = missing.artifacts.filter(item => !item.path.endsWith('/app-paths-manifest.json')); assert.throws(() => validateManifest(missing));
  const cachePin = structuredClone(manifest); cachePin.artifacts.push({ path: cachePin.runtimeCache.directory + '/APP_PAGE/test.js', sha256: digest }); assert.throws(() => validateManifest(cachePin));
});
test('cache policy rejects arbitrary roots, exclusions, extensions, limits and extra keys', () => {
  const expected = manifest.runtimeCache.directory;
  for (const mutate of [value => { value.directory += '.evil'; }, value => { value.allowedExtensions.push('.js'); }, value => { value.maximumFiles++; }, value => { value.maximumBytes++; }, value => { value.excludedRelativeRoots = ['*']; }, value => { value.format += '.other'; }]) { const candidate = structuredClone(manifest.runtimeCache); mutate(candidate); assert.throws(() => validateRuntimeCachePolicy(candidate, expected)); }
});

// Windows runners expose TEMP as an 8.3 short path (RUNNER~1); the scanner compares realpath() with the
// path itself, so fixtures start from the canonical temporary directory when it can be resolved.
const fixtureParent = path.join(await fs.realpath(os.tmpdir()).catch(() => os.tmpdir()), 'zentra-desktop-launcher-fixtures');
const ownerRoutes = { '/page': 'app/page.js', '/api/e2e-identity/route': 'app/api/e2e-identity/route.js' }, pageOwner = sha256(Buffer.from('/page')), routeOwner = sha256(Buffer.from('/api/e2e-identity/route'));
const fakeAttributeGate = async paths => ({ method: 'test-attribute-gate', pathsValidated: paths.length, reparsePoints: 0 });
async function fixture() {
  await fs.mkdir(fixtureParent, { recursive: true });
  const parent = await fs.mkdtemp(path.join(fixtureParent, 'cache-')), directory = path.join(parent, 'apps/console/.next-acceptance', runId, 'server');
  await fs.mkdir(path.join(directory, 'app'), { recursive: true }); await fs.writeFile(path.join(directory, 'app-paths-manifest.json'), JSON.stringify(ownerRoutes)); await fs.writeFile(path.join(directory, 'app/page.js'), 'synthetic compiled page');
  const policy = { ...structuredClone(manifest.runtimeCache), directory: path.join(directory, 'route-cache') };
  const options = { excludedRelativeRoots: ['route-cache'], runtimeCachePolicy: policy, cacheOwnerManifestSha256: sha256(Buffer.from(JSON.stringify(ownerRoutes))) };
  // Managed test execution denies realpath on C:\Users\<user>. Only ancestors
  // OUTSIDE each synthetic fixture use a labelled identity adapter. Production
  // retains native fail-closed checks; all fixture descendants use real FS.
  const fixtureFs = { ...fs, realpath: async file => normalized(file) === normalized(parent) || normalized(file).startsWith(normalized(parent) + path.sep) ? fs.realpath(file) : path.resolve(file) };
  return { parent, directory, options, fixtureFs, async cache(relative, content = 'synthetic cache response') { const file = path.join(policy.directory, ...relative.split('/')); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, content); return file; }, scan(adapters = {}) { return scanArtifactTree(directory, options, { attributeGate: fakeAttributeGate, ...adapters, fileSystem: { ...fixtureFs, ...adapters.fileSystem } }); } };
}

test('cold missing cache is allowed and every path is gated before owner or compiled reads', async () => {
  const current = await fixture(); let gated = false, reads = 0;
  const scan = await current.scan({ attributeGate: async paths => { assert.ok(paths.includes(path.parse(current.directory).root)); assert.ok(paths.includes(path.join(current.directory, 'app/page.js'))); gated = true; return fakeAttributeGate(paths); }, fileSystem: { ...current.fixtureFs, readFile: async (...args) => { assert.equal(gated, true); reads++; return fs.readFile(...args); } } });
  assert.equal(reads, 2); assert.equal(scan.runtimeCache.exists, false); assert.equal(scan.runtimeCache.fileCount, 0); assert.equal(scan.runtimeCache.totalBytes, 0); assert.deepEqual(scan.files, { 'app-paths-manifest.json': current.options.cacheOwnerManifestSha256, 'app/page.js': sha256(Buffer.from('synthetic compiled page')) });
});
test('valid Next page, segment and route cache changes have a separate mutable ledger', async () => {
  const current = await fixture(), first = await current.scan();
  const files = [`APP_PAGE/${pageOwner}/$/index.html`, `APP_PAGE/${pageOwner}/$/index.meta`, `APP_PAGE/${pageOwner}/$/index.rsc`, `APP_PAGE/${pageOwner}/$/index.segments/__PAGE__.segment.rsc`, `APP_ROUTE/${routeOwner}/$/api/e2e-identity.body`, `APP_ROUTE/${routeOwner}/$/api/e2e-identity.meta`];
  for (const file of files) await current.cache(file);
  const second = await current.scan(); assert.deepEqual(second.files, first.files); assert.equal(second.runtimeCache.fileCount, 6); assert.equal(second.runtimeCache.immutableEqualityClaimed, false); assert.equal(second.runtimeCache.mutable, true);
  await current.cache(files[0], 'updated response'); const third = await current.scan(); assert.deepEqual(third.files, first.files); assert.notDeepEqual(third.runtimeCache.files, second.runtimeCache.files); assert.equal(third.runtimeCache.totalBytes, Object.values(third.runtimeCache.files).reduce((sum, item) => sum + item.bytes, 0));
});
test('mutable exclusions are limited to the selected console server route-cache', async () => {
  const current = await fixture();
  for (const excludedRelativeRoots of [['*'], ['route-cache/APP_PAGE'], ['route-cache', 'app'], ['route-cache.evil']]) await assert.rejects(scanArtifactTree(current.directory, { ...current.options, excludedRelativeRoots }, { attributeGate: fakeAttributeGate }));
  await assert.rejects(scanArtifactTree(path.join(current.parent, 'store'), current.options, { attributeGate: fakeAttributeGate }));
});

test('wrong cache root and caller-supplied owners cannot replace the pinned owner manifest', async () => {
  const current = await fixture();
  await assert.rejects(scanArtifactTree(current.directory, { ...current.options, runtimeCachePolicy: { ...current.options.runtimeCachePolicy, directory: current.options.runtimeCachePolicy.directory + '.evil' } }, { attributeGate: fakeAttributeGate }));
  await assert.rejects(scanArtifactTree(current.directory, { ...current.options, cacheSourceRoutes: ownerRoutes }, { attributeGate: fakeAttributeGate, fileSystem: current.fixtureFs }));
  await fs.writeFile(path.join(current.directory, 'app-paths-manifest.json'), JSON.stringify({ '/other/page': 'app/other.js' })); await assert.rejects(current.scan());
});
test('route-cache.evil remains in the immutable exact file map', async () => {
  const current = await fixture(), before = await current.scan(); await fs.mkdir(path.join(current.directory, 'route-cache.evil')); await fs.writeFile(path.join(current.directory, 'route-cache.evil/payload.js'), 'unexpected executable'); const after = await current.scan();
  assert.ok(after.files['route-cache.evil/payload.js']); assert.notDeepEqual(after.files, before.files); assert.equal(after.runtimeCache.fileCount, 0);
});
test('a file at the cache directory name fails closed', async () => {
  const current = await fixture(); await fs.writeFile(current.options.runtimeCachePolicy.directory, 'not a directory'); await assert.rejects(current.scan());
});
test('empty malformed cache directories and unknown source hashes fail closed', async () => {
  for (const relative of ['OTHER', `APP_PAGE/${digest}/$`, `APP_ROUTE/${pageOwner}/$`, `APP_PAGE/${pageOwner}/wrong`, `APP_PAGE/${pageOwner}/$/unsafe space`]) { const current = await fixture(); await fs.mkdir(path.join(current.options.runtimeCachePolicy.directory, ...relative.split('/')), { recursive: true }); await assert.rejects(current.scan()); }
});
test('cache executable extensions, unknown owners, kind mismatches and unsafe names fail closed', async () => {
  for (const relative of [`APP_PAGE/${pageOwner}/$/index.js`, `APP_PAGE/${pageOwner}/$/index.exe`, `APP_PAGE/${digest}/$/index.html`, `APP_ROUTE/${pageOwner}/$/index.body`, `APP_PAGE/${pageOwner}/$/unsafe space.html`]) { const current = await fixture(); await current.cache(relative); await assert.rejects(current.scan()); }
});
test('linked cache entries and linked ancestors fail before any content reads', async () => {
  const current = await fixture(), file = await current.cache(`APP_PAGE/${pageOwner}/$/index.html`); let reads = 0;
  const countReads = async (...args) => { reads++; return fs.readFile(...args); };
  await assert.rejects(current.scan({ fileSystem: { ...current.fixtureFs, lstat: async item => { const stat = await fs.lstat(item); if (item === file) stat.isSymbolicLink = () => true; return stat; }, readFile: countReads } })); assert.equal(reads, 0);
  await assert.rejects(current.scan({ fileSystem: { realpath: async item => item === current.parent ? path.join(current.parent, 'other') : current.fixtureFs.realpath(item), readFile: countReads } })); assert.equal(reads, 0);
});
test('Windows reparse attribute rejection precedes owner and compiled hashing', async () => {
  const current = await fixture(); let reads = 0;
  await assert.rejects(current.scan({ attributeGate: async () => { throw new Error('Synthetic Windows reparse point'); }, fileSystem: { ...current.fixtureFs, readFile: async (...args) => { reads++; return fs.readFile(...args); } } })); assert.equal(reads, 0);
});
test('cache byte cap rejects oversized metadata before reading cache contents', async () => {
  const current = await fixture(), file = await current.cache(`APP_PAGE/${pageOwner}/$/index.html`); let cacheReads = 0;
  await assert.rejects(current.scan({ fileSystem: { ...current.fixtureFs, lstat: async item => { const stat = await fs.lstat(item); if (item === file) stat.size = 67108865; return stat; }, readFile: async (...args) => { if (args[0] === file) cacheReads++; return fs.readFile(...args); } } })); assert.equal(cacheReads, 0);
});
test('cache file-count cap rejects more than 512 responses before cache reads', async () => {
  const current = await fixture(); for (let index = 0; index < 513; index++) await current.cache(`APP_PAGE/${pageOwner}/$/file-${index}.html`, 'x'); let cacheReads = 0;
  await assert.rejects(current.scan({ fileSystem: { ...current.fixtureFs, readFile: async (...args) => { if (args[0].includes(`${path.sep}route-cache${path.sep}`)) cacheReads++; return fs.readFile(...args); } } })); assert.equal(cacheReads, 0);
});
test('a cache file growing between metadata and read is rejected without an inaccurate ledger', async () => {
  const current = await fixture(), file = await current.cache(`APP_PAGE/${pageOwner}/$/index.html`, 'x');
  await assert.rejects(current.scan({ fileSystem: { ...current.fixtureFs, readFile: async (...args) => args[0] === file ? Buffer.from('grew') : fs.readFile(...args) } }), { message: /Runtime cache changed/ });
});
test('missing or altered compiled assets change the exact immutable map', async () => {
  const current = await fixture(), before = await current.scan(), compiled = path.join(current.directory, 'app/page.js'); await fs.writeFile(compiled, 'changed synthetic compiled page'); const changed = await current.scan(); assert.notDeepEqual(changed.files, before.files); await fs.unlink(compiled); const missing = await current.scan(); assert.notDeepEqual(missing.files, before.files); assert.equal(Object.hasOwn(missing.files, 'app/page.js'), false);
});
test('native Windows attribute child accepts ordinary workspace-only fixture paths', windowsOnly, async () => {
  const current = await fixture(), proof = await assertNoWindowsReparsePaths([current.directory, path.join(current.directory, 'app-paths-manifest.json'), path.join(current.directory, 'app/page.js')]); assert.equal(proof.reparsePoints, 0); assert.deepEqual(proof.native, { code: 0, signal: null }); assert.equal(proof.pathsValidated, 3);
});
