import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';

export const manifestFormat = 'zentra-desktop-release-v1';
export const runtimeFormat = 'zentra-desktop-runtime-v1';
export const runtimeCachePolicyFormat = 'zentra-next-route-cache-policy-v1';
export const cacheExtensions = Object.freeze(['.body', '.html', '.meta', '.rsc']);
export const normalPorts = Object.freeze({ console: 3000, api: 4100, store: 4173, postgres: 54329 });
export const normalUrls = Object.freeze({ console: 'http://127.0.0.1:3000', api: 'http://127.0.0.1:4100/api', store: 'http://127.0.0.1:4173/magaza' });
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const digest = /^[a-f0-9]{64}$/;
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const normalized = file => path.resolve(file).replace(/[\\/]+$/, '').toLowerCase();

// Parse the Windows CRT argument quoting used by PostgreSQL's native launcher.
// Unlike the CRT, reject unclosed quotes instead of accepting ambiguous input.
// https://learn.microsoft.com/en-us/cpp/c-language/parsing-c-command-line-arguments
export function parseWindowsArguments(commandLine) {
  assert.equal(typeof commandLine, 'string'); assert.ok(commandLine.length > 0 && commandLine.length <= 32767 && !/[\0\r\n]/.test(commandLine));
  const argumentsList = []; let index = 0;
  while (index < commandLine.length) {
    while (/[ \t]/.test(commandLine[index] ?? '') && index < commandLine.length) index++;
    if (index === commandLine.length) break;
    let argument = '', quoted = false;
    while (index < commandLine.length && (quoted || !/[ \t]/.test(commandLine[index]))) {
      let slashes = 0;
      while (commandLine[index] === '\\') { slashes++; index++; }
      if (commandLine[index] === '"') {
        argument += '\\'.repeat(Math.floor(slashes / 2));
        if (slashes % 2) { argument += '"'; index++; }
        else if (quoted && commandLine[index + 1] === '"') { argument += '"'; index += 2; }
        else { quoted = !quoted; index++; }
      } else {
        argument += '\\'.repeat(slashes);
        if (index < commandLine.length && (quoted || !/[ \t]/.test(commandLine[index]))) argument += commandLine[index++];
      }
    }
    assert.equal(quoted, false); argumentsList.push(argument);
  }
  assert.ok(argumentsList.length > 0); return argumentsList;
}

function canonicalWindowsLocalPath(file) {
  assert.equal(typeof file, 'string'); assert.match(file, /^[A-Za-z]:[\\/]/);
  assert.ok(!/[\0\r\n"<>|?*]/.test(file) && !file.slice(2).includes(':'));
  return path.win32.resolve(file).replace(/[\\/]+$/, '').toLowerCase();
}

export function assertPostgresProcessIdentity(actual, expected) {
  assert.ok(actual && Number.isSafeInteger(expected.pid) && expected.pid > 0 && Number.isSafeInteger(expected.epoch) && expected.epoch > 0);
  assert.equal(actual.pid, expected.pid);
  const executable = canonicalWindowsLocalPath(expected.executable), data = canonicalWindowsLocalPath(expected.dataDirectory);
  assert.equal(canonicalWindowsLocalPath(actual.exe), executable);
  const args = parseWindowsArguments(actual.commandLine);
  assert.equal(canonicalWindowsLocalPath(args[0]), executable);
  const dataOptions = args.map((argument, index) => ({ argument, index })).filter(item => item.argument === '-D');
  assert.equal(dataOptions.length, 1);
  assert.ok(!args.slice(1).some(argument => (argument.startsWith('-D') && argument !== '-D') || argument === '--pgdata' || argument.startsWith('--pgdata=')));
  assert.equal(canonicalWindowsLocalPath(args[dataOptions[0].index + 1]), data);
  const created = Date.parse(actual.created); assert.ok(Number.isFinite(created) && Math.abs(created - expected.epoch * 1000) < 5000);
  if (expected.startWindow) {
    const lower = Date.parse(expected.startWindow.startedAt), upper = Date.parse(expected.startWindow.finishedAt);
    assert.ok(Number.isFinite(lower) && Number.isFinite(upper) && lower <= upper && created >= lower - 1000 && created <= upper + 1000);
  }
}

export function relativeFile(root, relative) {
  assert.equal(typeof relative, 'string');
  assert.ok(relative && !path.isAbsolute(relative) && !relative.includes('\\') && !relative.split('/').some(part => !part || part === '.' || part === '..'));
  const file = path.resolve(root, ...relative.split('/'));
  assert.ok(normalized(file).startsWith(normalized(root) + path.sep));
  return file;
}

export function validateManifest(value) {
  assert.equal(value?.format, manifestFormat);
  assert.match(value.releaseId, uuid);
  assert.equal(value.profile?.kind, 'normal-local');
  assert.equal(value.profile.databaseName, 'zentra');
  assert.equal(value.profile.databaseHost, '127.0.0.1');
  assert.equal(value.profile.databasePort, normalPorts.postgres);
  assert.equal(value.profile.dataDirectory, '.local/pgdata');
  assert.match(value.profile.systemIdentifier, /^[0-9]{10,25}$/);
  assert.equal(value.pg.version, '18');
  assert.equal(value.pg.binDirectory, '.local/pgsql/bin');
  for (const key of ['postgresSha256', 'pgCtlSha256', 'controlDataSha256']) assert.match(value.pg[key], digest);
  assert.match(value.nodeExecutableSha256, digest);
  assert.equal(typeof value.nodeExecutablePath, 'string'); assert.match(value.nodeExecutablePath, /^[A-Za-z]:[\\/]/); assert.ok(path.isAbsolute(value.nodeExecutablePath));
  assert.match(value.source.digest, digest);
  assert.ok(Number.isSafeInteger(value.source.fileCount) && value.source.fileCount > 0);
  assert.equal(typeof value.repoPath, 'string');
  assert.ok(path.isAbsolute(value.repoPath));
  assert.match(value.console.runId, uuid);
  assert.equal(value.console.distDirectory, `apps/console/.next-acceptance/${value.console.runId}`);
  assert.ok(typeof value.console.buildId === 'string' && value.console.buildId.length > 0);
  assert.deepEqual(value.console.identity, { app: 'zentra-console', runId: value.console.runId, apiBase: normalUrls.api, sourceDigest: value.source.digest });
  assert.match(value.store.runId, uuid);
  assert.equal(value.store.distDirectory, `.acceptance/${value.store.runId}/store`);
  assert.deepEqual(value.store.identity, { app: 'zentra-store', runId: value.store.runId, apiBase: normalUrls.api, sourceDigest: value.source.digest });
  assert.ok(Array.isArray(value.artifacts) && value.artifacts.length >= 4);
  const files = new Set();
  for (const item of value.artifacts) {
    relativeFile(value.repoPath, item.path); assert.match(item.sha256, digest);
    assert.ok(!files.has(item.path)); files.add(item.path);
  }
  for (const item of [`${value.console.distDirectory}/BUILD_ID`, `${value.console.distDirectory}/server/app-paths-manifest.json`, `${value.console.distDirectory}/server/app/api/e2e-identity.body`, `${value.store.distDirectory}/index.html`, `${value.store.distDirectory}/__zentra_e2e.json`]) assert.ok(files.has(item));
  assert.deepEqual(value.artifactTrees, [`${value.console.distDirectory}/server`, `${value.console.distDirectory}/static`, value.store.distDirectory]);
  validateRuntimeCachePolicy(value.runtimeCache, `${value.console.distDirectory}/server/route-cache`);
  assert.ok(!value.artifacts.some(item => item.path.startsWith(value.runtimeCache.directory + '/')));
  assert.equal(value.paymentMode, 'test');
  assert.deepEqual(value.externalWrites, { trendyol: false, production: false, orderIngest: false });
  assert.equal(value.normalEnvironment.path, 'apps/api/.env');
  assert.match(value.normalEnvironment.sha256, digest);
  if (value.reuseReceipt) {
    assert.ok(path.isAbsolute(value.reuseReceipt.path)); assert.match(value.reuseReceipt.sha256, digest);
    assert.ok(path.isAbsolute(value.reuseReceipt.supervisorScript));
  }
  assert.ok(Array.isArray(value.migrations) && value.migrations.length > 0);
  for (const migration of value.migrations) { assert.match(migration.name, /^[0-9]+_[a-z0-9_-]+\.sql$/); assert.match(migration.checksum, digest); }
  return value;
}

export function validateDatabaseUrl(raw) {
  const target = new URL(raw);
  assert.ok(['postgres:', 'postgresql:'].includes(target.protocol));
  assert.equal(target.hostname, '127.0.0.1'); assert.equal(target.port, String(normalPorts.postgres));
  assert.equal(target.pathname, '/zentra'); assert.equal(target.search, ''); assert.equal(target.hash, '');
  assert.ok(target.username && target.password);
  return target;
}

// A complete, already verified instance can be used for browser navigation.
// Its PID/port receipt never confers lifecycle ownership on this launcher.
export function decideStart({ listeners, udpCount, verifiedHealthy, postmasterPidPresent, acceptanceLockPresent, pgStatus, clusterIdentityVerified }) {
  assert.ok(Array.isArray(listeners) && Number.isSafeInteger(udpCount) && udpCount >= 0);
  for (const item of listeners) assert.ok(Number.isSafeInteger(item.port) && Number.isSafeInteger(item.pid));
  if (verifiedHealthy) { assert.equal(listeners.length, 4); assert.equal(udpCount, 0); return { action: 'reuse', processControl: false }; }
  if (listeners.length || udpCount) return { action: 'blocked', code: 'PARTIAL_OR_FOREIGN_LISTENER', processControl: false };
  if (acceptanceLockPresent) return { action: 'blocked', code: 'ACCEPTANCE_RUNNING', processControl: false };
  if (!clusterIdentityVerified) return { action: 'blocked', code: 'CLUSTER_IDENTITY_UNVERIFIED', processControl: false };
  if (pgStatus !== 3) return { action: 'blocked', code: 'PG_STATUS_NOT_STOPPED', processControl: false };
  return { action: 'start-owned', processControl: 'new-child-ipc-only', nativeRecovery: !!postmasterPidPresent, manualPidUnlink: false };
}

export function assertLoopbackListeners(listeners, servicePids) {
  const expected = Object.entries(normalPorts).map(([name, port]) => ({ address: '127.0.0.1', port, pid: servicePids[name] })).sort((a, b) => a.port - b.port);
  assert.ok(expected.every(item => Number.isSafeInteger(item.pid) && item.pid > 0));
  assert.deepEqual([...listeners].sort((a, b) => a.port - b.port), expected);
}

export function assertDatabaseIdentity(identity, manifest) {
  assert.equal(identity.name, manifest.profile.databaseName);
  assert.equal(identity.host, manifest.profile.databaseHost);
  assert.equal(identity.port, manifest.profile.databasePort);
  assert.equal(normalized(identity.datadir), normalized(relativeFile(manifest.repoPath, manifest.profile.dataDirectory)));
  assert.equal(identity.systemIdentifier, manifest.profile.systemIdentifier);
}

export function safeError(error) {
  const allowed = new Set(['EADDRINUSE', 'EACCES', 'EPERM', 'ENOENT', 'ECONNREFUSED', 'ETIMEDOUT', 'ASSERTION']);
  return { name: ['Error', 'AssertionError', 'TypeError', 'SyntaxError'].includes(error?.name) ? error.name : 'Error', code: allowed.has(error?.code) ? error.code : 'VALIDATION_FAILED' };
}

export function validateRuntimeCachePolicy(policy, expectedDirectory) {
  assert.deepEqual(Object.keys(policy ?? {}).sort(), ['allowedExtensions', 'directory', 'format', 'maximumBytes', 'maximumFiles']);
  assert.equal(policy.format, runtimeCachePolicyFormat); assert.equal(policy.directory, expectedDirectory);
  assert.deepEqual(policy.allowedExtensions, [...cacheExtensions]); assert.equal(policy.maximumFiles, 512); assert.equal(policy.maximumBytes, 67108864);
  return policy;
}

export function cacheSourceOwners(appPaths) {
  assert.ok(appPaths && typeof appPaths === 'object' && !Array.isArray(appPaths));
  const owners = new Map();
  for (const [route, module] of Object.entries(appPaths)) {
    assert.ok(route.startsWith('/') && typeof module === 'string' && module.endsWith('.js'));
    const kind = route.endsWith('/page') ? 'APP_PAGE' : route.endsWith('/route') ? 'APP_ROUTE' : null;
    assert.ok(kind); owners.set(sha256(Buffer.from(route)), kind);
  }
  return owners;
}

export function validateCacheFile(relative, owners) {
  const match = relative.match(/^(APP_PAGE|APP_ROUTE)\/([a-f0-9]{64})\/\$\/([A-Za-z0-9_.-]+\/)*([A-Za-z0-9_.-]+)\.(body|html|meta|rsc)$/);
  assert.ok(match && owners.get(match[2]) === match[1]);
  assert.ok(!relative.split('/').some(part => part === '.' || part === '..'));
  return relative;
}

export function validateCacheDirectory(relative, owners) {
  if (!relative) return relative;
  const parts = relative.split('/'); assert.ok(['APP_PAGE', 'APP_ROUTE'].includes(parts[0]));
  if (parts.length > 1) { assert.match(parts[1], /^[a-f0-9]{64}$/); assert.equal(owners.get(parts[1]), parts[0]); }
  if (parts.length > 2) assert.equal(parts[2], '$');
  for (const part of parts.slice(3)) assert.ok(/^[A-Za-z0-9_.-]+$/.test(part) && !['.', '..'].includes(part));
  return relative;
}

// Windows reparse attributes are checked independently of lstat/realpath.
// A single owned, read-only PowerShell child receives paths through stdin:
// command length and path text can never become executable shell content.
export async function assertNoWindowsReparsePaths(paths) {
  if (process.platform !== 'win32') return { method: 'lstat-realpath', windowsApplicable: false, pathsValidated: paths.length };
  const script = "$ErrorActionPreference='Stop';$paths=[Console]::In.ReadToEnd()|ConvertFrom-Json;foreach($file in $paths){$item=Get-Item -LiteralPath $file -Force -ErrorAction Stop;if(($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0){throw 'Release path contains a reparse point.'}};[pscustomobject]@{pathsValidated=@($paths).Count;reparsePoints=0}|ConvertTo-Json -Compress";
  const child = spawn(path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = ''; child.stdout.on('data', data => { output += data; }); child.stderr.resume(); child.stdin.on('error', () => {}); child.stdin.end(JSON.stringify(paths));
  const native = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (code, signal) => resolve({ code, signal })); });
  assert.deepEqual(native, { code: 0, signal: null }); const proof = JSON.parse(output); assert.equal(proof.pathsValidated, paths.length); assert.equal(proof.reparsePoints, 0);
  return { method: 'windows-attributes-lstat-realpath', ...proof, native };
}

export async function scanArtifactTree(root, options = {}, adapters = {}) {
  const io = adapters.fileSystem ?? fs, attributeGate = adapters.attributeGate ?? assertNoWindowsReparsePaths;
  const excluded = options.excludedRelativeRoots ?? []; assert.ok(Array.isArray(excluded));
  const acceptanceRoot = path.dirname(path.dirname(root)), consoleRoot = path.dirname(acceptanceRoot);
  const isServer = path.basename(root) === 'server' && uuid.test(path.basename(path.dirname(root))) && path.basename(acceptanceRoot) === '.next-acceptance' && path.basename(consoleRoot) === 'console' && path.basename(path.dirname(consoleRoot)) === 'apps';
  if (excluded.length) { assert.ok(isServer); assert.deepEqual(excluded, ['route-cache']); validateRuntimeCachePolicy(options.runtimeCachePolicy, path.join(root, 'route-cache')); }
  else assert.ok(!options.runtimeCachePolicy);
  const checked = new Set(), entries = [], directories = [];
  async function checkedStat(file) {
    const stat = await io.lstat(file); assert.ok(!stat.isSymbolicLink()); assert.equal(normalized(await io.realpath(file)), normalized(file)); checked.add(file); return stat;
  }
  const ancestors = []; for (let file = path.resolve(root); ; file = path.dirname(file)) { ancestors.push(file); if (path.dirname(file) === file) break; }
  for (const file of ancestors.reverse()) assert.ok((await checkedStat(file)).isDirectory());
  async function visit(directory, relative = '') {
    assert.ok((await checkedStat(directory)).isDirectory());
    for (const entry of await io.readdir(directory, { withFileTypes: true })) {
      assert.ok(!entry.isSymbolicLink()); const file = path.join(directory, entry.name), name = relative ? `${relative}/${entry.name}` : entry.name, stat = await checkedStat(file);
      const mutable = excluded.length && (name === 'route-cache' || name.startsWith('route-cache/'));
      if (stat.isDirectory()) { directories.push({ name, mutable }); await visit(file, name); }
      else { assert.ok(stat.isFile() && name !== 'route-cache'); entries.push({ file, name, mutable, bytes: stat.size }); }
    }
  }
  await visit(root);
  // Attributes of excluded directories/files are validated BEFORE omission or
  // any content hashing. Missing cold cache is allowed; file/link cache is not.
  const pathValidation = await attributeGate([...checked]);
  const immutableFiles = {}, cacheFiles = {}; let totalCacheBytes = 0;
  const cachedReads = new Map(); let owners = null;
  if (excluded.length) {
    assert.ok(!options.cacheSourceRoutes, 'Owners must come from the gated immutable manifest.');
    const ownerFile = path.join(root, 'app-paths-manifest.json'); assert.ok(entries.some(item => item.file === ownerFile && !item.mutable));
    const raw = await io.readFile(ownerFile); cachedReads.set(ownerFile, raw);
    if (options.cacheOwnerManifestSha256 !== undefined) { assert.match(options.cacheOwnerManifestSha256, digest); assert.equal(sha256(raw), options.cacheOwnerManifestSha256); }
    owners = cacheSourceOwners(JSON.parse(raw.toString('utf8')));
  } else assert.ok(!options.cacheOwnerManifestSha256 && !options.cacheSourceRoutes);
  const mutableEntries = entries.filter(item => item.mutable);
  if (excluded.length) for (const item of directories.filter(item => item.mutable)) validateCacheDirectory(item.name === 'route-cache' ? '' : item.name.slice('route-cache/'.length), owners);
  if (excluded.length) { assert.ok(mutableEntries.length <= options.runtimeCachePolicy.maximumFiles); for (const item of mutableEntries) { validateCacheFile(item.name.slice('route-cache/'.length), owners); assert.ok(Number.isSafeInteger(item.bytes) && item.bytes >= 0); totalCacheBytes += item.bytes; } assert.ok(totalCacheBytes <= options.runtimeCachePolicy.maximumBytes); }
  let actualCacheBytes = 0;
  for (const item of entries) {
    const raw = cachedReads.get(item.file) ?? await io.readFile(item.file), hash = sha256(raw);
    if (item.mutable) { assert.equal(raw.length, item.bytes, 'Runtime cache changed during its snapshot; retry after reads settle.'); actualCacheBytes += raw.length; assert.ok(actualCacheBytes <= options.runtimeCachePolicy.maximumBytes); cacheFiles[item.name.slice('route-cache/'.length)] = { bytes: raw.length, sha256: hash }; }
    else immutableFiles[item.name] = hash;
  }
  const sorted = object => Object.fromEntries(Object.entries(object).sort(([a], [b]) => a.localeCompare(b)));
  return { files: sorted(immutableFiles), pathValidation, ...(excluded.length ? { runtimeCache: { format: runtimeCachePolicyFormat, root: path.join(root, 'route-cache'), exists: directories.some(item => item.name === 'route-cache'), fileCount: mutableEntries.length, totalBytes: actualCacheBytes, files: sorted(cacheFiles), mutable: true, immutableEqualityClaimed: false } } : {}) };
}
