import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { runtimeFormat, normalPorts, normalUrls, sha256, normalized, relativeFile, validateManifest, validateDatabaseUrl, decideStart, assertLoopbackListeners, assertDatabaseIdentity, assertPostgresProcessIdentity, safeError, scanArtifactTree } from './desktop-launcher-core.mjs';

// The desktop entry is browser navigation plus an optional owner of NEW local
// child processes. It does not turn an existing PID/receipt into ownership.
const options = new Map();
for (let index = 3; index < process.argv.length; index += 2) {
  assert.ok(['--manifest', '--result', '--run-id'].includes(process.argv[index]) && !options.has(process.argv[index]) && process.argv[index + 1]);
  options.set(process.argv[index], process.argv[index + 1]);
}
const action = process.argv[2]; assert.ok(['inspect', 'serve'].includes(action));
assert.equal(process.platform, 'win32');
const manifestPath = path.resolve(options.get('--manifest') ?? '');
assert.ok(options.has('--manifest') && path.isAbsolute(options.get('--manifest')));
const requestResult = options.has('--result') ? path.resolve(options.get('--result')) : null;
const runId = options.get('--run-id') ?? randomUUID(); assert.match(runId, /^[a-f0-9-]{36}$/);
let manifest, root, runtimeRoot, dbUrl, snapshotSources, lifecycle, ownedPg, ownPipe, pgStartAttempted = false, controlTimer, runDirectoryCreated = false;
const records = [], secrets = new Set(); let stopping = false;
const report = { format: runtimeFormat, runId, supervisorPid: process.pid, startedAt: new Date().toISOString(), status: 'preparing', services: [], commands: [], restrictions: { accountCreation: false, migrations: false, initialization: false, seed: false, build: false, worker: false, sqlWrites: false, existingProcessControl: false, forcedTermination: false, manualPidUnlink: false }, urls: normalUrls };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let receiptQueue = Promise.resolve();
const redact = value => { let text = String(value); for (const secret of secrets) if (secret) text = text.split(secret).join('[REDACTED]'); return text.replace(/postgres(?:ql)?:\/\/[^\s"'<>]+/gi, '[REDACTED_DATABASE_URL]'); };

async function bytes(file) {
  const stat = await fs.lstat(file); assert.ok(stat.isFile() && !stat.isSymbolicLink());
  assert.equal(normalized(await fs.realpath(file)), normalized(file)); return fs.readFile(file);
}
async function exists(file) { try { await fs.lstat(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } }
async function writeJson(file, value) {
  assert.ok(normalized(file).startsWith(normalized(runtimeRoot) + path.sep));
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`; await fs.writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); await fs.rename(temporary, file);
}
function receipt() { const value = JSON.parse(JSON.stringify(report)); receiptQueue = receiptQueue.then(async () => { await writeJson(path.join(runtimeRoot, 'runs', runId, 'receipt.json'), value); await writeJson(path.join(runtimeRoot, 'active.json'), value); }); return receiptQueue; }
function cleanEnv() {
  const keep = new Set(['systemroot', 'windir', 'comspec', 'path', 'pathext', 'temp', 'tmp', 'userprofile', 'homedrive', 'homepath', 'appdata', 'localappdata', 'programfiles', 'programfiles(x86)', 'programw6432', 'number_of_processors', 'processor_architecture']);
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => keep.has(key.toLowerCase())));
}
async function native(executable, args, label, accepted = [0]) {
  const startedAt = new Date().toISOString();
  // postgres can inherit pg_ctl stdout, so only the pg_ctl native child has
  // close ownership when a file descriptor is used instead of an open pipe.
  const inherited = label === 'own-pg-start' ? await fs.open(path.join(runtimeRoot, 'runs', runId, 'pg-start.log'), 'wx', 0o600) : null;
  const child = spawn(executable, args, { cwd: root, env: cleanEnv(), windowsHide: true, stdio: inherited ? ['ignore', inherited.fd, inherited.fd] : ['ignore', 'pipe', 'pipe'] });
  let output = '', errors = '';
  if (!inherited) { child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { errors += data; }); }
  const native = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (code, signal) => resolve({ code, signal })); });
  if (inherited) await inherited.close();
  report.commands.push({ label, startedAt, finishedAt: new Date().toISOString(), native });
  if (runDirectoryCreated && !inherited && errors) await fs.writeFile(path.join(runtimeRoot, 'runs', runId, `${label}.${randomUUID()}.err.log`), redact(errors), { flag: 'wx', mode: 0o600 });
  assert.equal(native.signal, null); assert.ok(accepted.includes(native.code)); return { native, output };
}
async function ps(script, label) {
  const executable = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const encoded = Buffer.from(`$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';${script}`, 'utf16le').toString('base64');
  return JSON.parse((await native(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], label)).output);
}
const quotePs = value => `'${String(value).replaceAll("'", "''")}'`;
async function listeners(label) {
  // Only the four declared Zentra Inventory ports are queried. No process enumeration,
  // process signals, priorities, foreground windows or user profiles are used.
  return ps("$ports=@(3000,4100,4173,54329);$nhTcpErrors=@();$nhUdpErrors=@();$t=@(Get-NetTCPConnection -LocalPort $ports -State Listen -ErrorAction SilentlyContinue -ErrorVariable nhTcpErrors|ForEach-Object{[pscustomobject]@{address=$_.LocalAddress;port=$_.LocalPort;pid=$_.OwningProcess}});$u=@(Get-NetUDPEndpoint -LocalPort $ports -ErrorAction SilentlyContinue -ErrorVariable nhUdpErrors);$unexpected=@(@($nhTcpErrors)+@($nhUdpErrors)|Where-Object{$_.FullyQualifiedErrorId -notlike '*CmdletizationQuery_NotFound*'});if($unexpected.Count){throw 'Selected Zentra Inventory port query failed; emptiness is unverified.'};[pscustomobject]@{tcp=$t;udpCount=$u.Count}|ConvertTo-Json -Depth 4 -Compress", label);
}
async function processIdentity(pid, expectedScript, lower, upper, label) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0 && path.isAbsolute(expectedScript));
  const actual = await ps(`$p=Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}';if($null -eq $p){'null'}else{[pscustomobject]@{pid=$p.ProcessId;exe=$p.ExecutablePath;scriptMatches=($p.CommandLine.IndexOf(${quotePs(expectedScript)},[System.StringComparison]::OrdinalIgnoreCase) -ge 0);created=$p.CreationDate.ToUniversalTime().ToString('o')}|ConvertTo-Json -Compress}`, label);
  assert.ok(actual && actual.scriptMatches); assert.equal(normalized(actual.exe), normalized(process.execPath));
  assert.ok(Date.parse(actual.created) >= Date.parse(lower) - 5000 && Date.parse(actual.created) <= Date.parse(upper) + 5000);
  return { pid, created: actual.created, executableSha256: manifest.nodeExecutableSha256, script: expectedScript };
}
async function pgIdentity(startWindow = null) {
  const data = relativeFile(root, manifest.profile.dataDirectory), file = path.join(data, 'postmaster.pid');
  const lines = (await bytes(file)).toString('utf8').trimEnd().split(/\r?\n/);
  const pid = Number(lines[0]), epoch = Number(lines[2]);
  assert.ok(Number.isSafeInteger(pid) && pid > 0 && Number.isSafeInteger(epoch));
  assert.equal(normalized(lines[1]), normalized(data)); assert.equal(Number(lines[3]), normalPorts.postgres);
  assert.equal(lines[5].trim(), '127.0.0.1'); assert.equal(lines[7].trim(), 'ready');
  // The selected PID's command line stays in memory; receipts never publish it.
  const actual = await ps(`$p=Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}';if($null -eq $p){'null'}else{[pscustomobject]@{pid=$p.ProcessId;exe=$p.ExecutablePath;commandLine=$p.CommandLine;created=$p.CreationDate.ToUniversalTime().ToString('o')}|ConvertTo-Json -Compress}`, 'selected-pg-identity');
  assertPostgresProcessIdentity(actual, { pid, epoch, dataDirectory: data, executable: relativeFile(root, `${manifest.pg.binDirectory}/postgres.exe`), startWindow });
  return { pid, created: actual.created, epoch, executableSha256: manifest.pg.postgresSha256, dataDirectory: data };
}
async function databaseSnapshot(withRows = false) {
  const require = createRequire(path.join(root, 'apps/api/package.json')); const { Client } = require('pg');
  const client = new Client({ connectionString: dbUrl, options: '-c default_transaction_read_only=on', connectionTimeoutMillis: 5000, query_timeout: 15000 });
  try {
    await client.connect(); await client.query('BEGIN READ ONLY');
    const identity = (await client.query("SELECT current_database() AS name,host(inet_server_addr()) AS host,inet_server_port() AS port,current_setting('data_directory') AS datadir,(SELECT system_identifier::text FROM pg_control_system()) AS \"systemIdentifier\"")).rows[0];
    assertDatabaseIdentity(identity, manifest);
    const migrations = (await client.query('SELECT name,checksum FROM public.schema_migrations ORDER BY name')).rows; assert.deepEqual(migrations, manifest.migrations);
    const fingerprints = [];
    if (withRows) for (const table of ['products', 'variants', 'inventory_balances', 'inventory_movements', 'sales', 'sale_lines', 'inventory_reservations', 'idempotency_records', 'sync_jobs', 'sync_attempts', 'integration_inbox', 'sync_checkpoints', 'channel_listings', 'channel_taxonomy_cache', 'stock_issues', 'audit_logs', 'system_state', 'sync_dispatches', 'integration_rate_events', 'external_orders', 'external_packages', 'external_order_lines', 'users', 'sessions']) fingerprints.push((await client.query(`SELECT '${table}' AS table_name,count(*)::text AS rows,md5(coalesce(string_agg(md5(row_to_json(t)::text),'' ORDER BY md5(row_to_json(t)::text)),'')) AS fingerprint FROM public.${table} t`)).rows[0]);
    await client.query('COMMIT'); return { identity, migrations, ...(withRows ? { fingerprints } : {}), readOnly: true };
  } finally { await client.end(); }
}
async function get(url, json = false) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000) }); assert.equal(response.status, 200);
  const raw = Buffer.from(await response.arrayBuffer()); return { url, status: 200, bytes: raw.length, sha256: sha256(raw), ...(json ? { body: JSON.parse(raw.toString('utf8')) } : {}) };
}
async function httpIdentity() {
  const consoleIdentity = await get(`${normalUrls.console}/api/e2e-identity`, true); assert.deepEqual(consoleIdentity.body, manifest.console.identity);
  const storeIdentity = await get('http://127.0.0.1:4173/__zentra_e2e.json', true); assert.deepEqual(storeIdentity.body, manifest.store.identity);
  const apiHealth = await get(`${normalUrls.api}/health`, true); assert.deepEqual(apiHealth.body, { ok: true, app: 'zentra-api', paymentMode: 'test' });
  const authStatus = await get(`${normalUrls.api}/auth/status`, true); assert.equal(typeof authStatus.body.setupRequired, 'boolean');
  return { consoleIdentity, storeIdentity, apiHealth, authStatus, console: await get(normalUrls.console), store: await get(normalUrls.store) };
}
async function existingReceipt() {
  const active = path.join(runtimeRoot, 'active.json');
  if (await exists(active)) {
    const value = JSON.parse((await bytes(active)).toString('utf8'));
    if (value.format === runtimeFormat && value.releaseId === manifest.releaseId && value.status === 'ready' && normalized(value.repoPath) === normalized(root)) return { value, script: fileURLToPath(import.meta.url), ours: true };
  }
  if (manifest.reuseReceipt) {
    const raw = await bytes(manifest.reuseReceipt.path); assert.equal(sha256(raw), manifest.reuseReceipt.sha256);
    const value = JSON.parse(raw); assert.equal(value.status, 'ready-current-source-preview');
    assert.deepEqual(value.consoleIdentity.body, manifest.console.identity); assert.deepEqual(value.storeIdentity.body, manifest.store.identity);
    return { value, script: manifest.reuseReceipt.supervisorScript, ours: false };
  }
  throw new Error('No known ready receipt for the active normal profile.');
}
async function verifiedReuse(portState) {
  assert.equal(portState.udpCount, 0); const bound = await existingReceipt(), old = bound.value;
  const pids = { postgres: old.postgres.pid };
  for (const [name, kind] of [['api', 'api'], ['console', 'next-start'], ['store', 'vite-preview']]) {
    const candidates = old.services.filter(item => item.kind === kind); assert.equal(candidates.length, 1); pids[name] = candidates[0].pid;
  }
  assertLoopbackListeners(portState.tcp, pids);
  const supervisor = await processIdentity(old.supervisorPid, bound.script, old.startedAt, old.readyAt, 'known-supervisor-readonly');
  const serviceIdentities = [];
  for (const name of ['api', 'console', 'store']) serviceIdentities.push({ name, ...await processIdentity(pids[name], path.join(root, 'scripts/owned-service-entry.mjs'), old.startedAt, old.readyAt, `known-${name}-readonly`) });
  const pg = await pgIdentity(); assert.deepEqual(pg, old.postgres);
  const database = await databaseSnapshot(); const http = await httpIdentity();
  await verifyRuntimeArtifactTrees('ready-after-http-reuse');
  return { readyReceiptRunId: old.runId, receiptKind: bound.ours ? runtimeFormat : old.format, supervisor, services: serviceIdentities, postgres: pg, database, http, processControl: false };
}
async function inspect() {
  const portState = await listeners('selected-listeners-inspect'); let validation = null;
  if (portState.tcp.length || portState.udpCount) {
    try { validation = await verifiedReuse(portState); } catch (error) { report.validationFailure = safeError(error); }
  }
  const postmasterPidPresent = await exists(relativeFile(root, '.local/pgdata/postmaster.pid'));
  const acceptanceLockPresent = await exists(relativeFile(root, '.local/acceptance.lock.json'));
  let pgStatus;
  if (!portState.tcp.length && !portState.udpCount && !acceptanceLockPresent) {
    if (postmasterPidPresent) {
      // Read profile fields only. Never look up/adopt/signal the stale PID.
      const lines = (await bytes(relativeFile(root, '.local/pgdata/postmaster.pid'))).toString('utf8').trimEnd().split(/\r?\n/);
      assert.equal(normalized(lines[1]), normalized(relativeFile(root, manifest.profile.dataDirectory)));
      assert.equal(Number(lines[3]), normalPorts.postgres);
    }
    const status = await native(relativeFile(root, `${manifest.pg.binDirectory}/pg_ctl.exe`), ['status', '-D', relativeFile(root, manifest.profile.dataDirectory)], 'supported-pg-status', [0, 3]);
    pgStatus = status.native.code;
  }
  const decision = decideStart({ listeners: portState.tcp, udpCount: portState.udpCount, verifiedHealthy: !!validation, postmasterPidPresent, acceptanceLockPresent, pgStatus, clusterIdentityVerified: true });
  return { format: 'zentra-desktop-inspection-v1', at: new Date().toISOString(), releaseId: manifest.releaseId, repoPath: root, sourceDigest: manifest.source.digest, normalProfile: manifest.profile, urls: normalUrls, decision, runtimeCacheSnapshots: report.runtimeCacheSnapshots, ...(validation ? { validation } : {}), ...(report.validationFailure ? { validationFailure: report.validationFailure } : {}) };
}
async function verifyRuntimeArtifactTrees(phase) {
  const ownerPin = manifest.artifacts.find(item => item.path === `${manifest.console.distDirectory}/server/app-paths-manifest.json`); assert.ok(ownerPin);
  report.runtimeCacheSnapshots ??= [];
  for (const tree of manifest.artifactTrees) {
    const server = tree === `${manifest.console.distDirectory}/server`, directory = relativeFile(root, tree);
    const scan = await scanArtifactTree(directory, server ? { excludedRelativeRoots: ['route-cache'], runtimeCachePolicy: { ...manifest.runtimeCache, directory: path.join(directory, 'route-cache') }, cacheOwnerManifestSha256: ownerPin.sha256 } : {});
    const expected = Object.fromEntries(manifest.artifacts.filter(item => item.path.startsWith(tree + '/')).map(item => [item.path.slice(tree.length + 1), item.sha256]).sort(([a], [b]) => a.localeCompare(b)));
    assert.deepEqual(scan.files, expected);
    if (scan.runtimeCache) report.runtimeCacheSnapshots.push({ at: new Date().toISOString(), phase, ...scan.runtimeCache, pathValidation: scan.pathValidation });
  }
}
async function load() {
  manifest = validateManifest(JSON.parse((await bytes(manifestPath)).toString('utf8'))); root = path.resolve(manifest.repoPath);
  assert.equal(normalized(await fs.realpath(root)), normalized(root));
  runtimeRoot = relativeFile(root, '.local/desktop-runtime');
  assert.equal(normalized(manifestPath), normalized(relativeFile(root, '.local/desktop-release.json')));
  if (requestResult) assert.ok(normalized(requestResult).startsWith(normalized(runtimeRoot) + path.sep));
  assert.equal(normalized(process.execPath), normalized(manifest.nodeExecutablePath));
  assert.equal(sha256(await bytes(manifest.nodeExecutablePath)), manifest.nodeExecutableSha256);
  await verifyRuntimeArtifactTrees('release-load-before-services');
  for (const item of manifest.artifacts.filter(item => !manifest.artifactTrees.some(tree => item.path.startsWith(tree + '/')))) assert.equal(sha256(await bytes(relativeFile(root, item.path))), item.sha256);
  // Pin critical imported code before it can read env or create any service.
  for (const file of ['scripts/source-snapshot.mjs', 'scripts/owned-service.mjs', 'scripts/owned-service-entry.mjs', 'scripts/owned-service-control.mjs']) assert.ok(manifest.artifacts.some(item => item.path === file));
  ({ snapshotSources } = await import(pathToFileURL(path.join(root, 'scripts/source-snapshot.mjs')).href));
  const snapshot = await snapshotSources(root); assert.equal(snapshot.digest, manifest.source.digest); assert.equal(snapshot.fileCount, manifest.source.fileCount);
  assert.equal((await bytes(relativeFile(root, `${manifest.console.distDirectory}/BUILD_ID`))).toString('utf8').trim(), manifest.console.buildId);
  assert.equal((await bytes(relativeFile(root, '.local/pgdata/PG_VERSION'))).toString('utf8').trim(), manifest.pg.version);
  assert.equal(sha256(await bytes(relativeFile(root, `${manifest.pg.binDirectory}/postgres.exe`))), manifest.pg.postgresSha256);
  assert.equal(sha256(await bytes(relativeFile(root, `${manifest.pg.binDirectory}/pg_ctl.exe`))), manifest.pg.pgCtlSha256);
  assert.equal(sha256(await bytes(relativeFile(root, `${manifest.pg.binDirectory}/pg_controldata.exe`))), manifest.pg.controlDataSha256);
  const control = await native(relativeFile(root, `${manifest.pg.binDirectory}/pg_controldata.exe`), ['-D', relativeFile(root, manifest.profile.dataDirectory)], 'profile-control-data');
  const clusterId = control.output.match(/^Database system identifier:\s*([0-9]+)\s*$/m);
  assert.ok(clusterId); assert.equal(clusterId[1], manifest.profile.systemIdentifier);
  const envBytes = await bytes(relativeFile(root, manifest.normalEnvironment.path)); assert.equal(sha256(envBytes), manifest.normalEnvironment.sha256);
  const require = createRequire(path.join(root, 'apps/api/package.json')), env = require('dotenv').parse(envBytes);
  dbUrl = env.DATABASE_URL; const target = validateDatabaseUrl(dbUrl); secrets.add(dbUrl); secrets.add(decodeURIComponent(target.password));
  report.releaseId = manifest.releaseId; report.repoPath = root; report.sourceDigest = manifest.source.digest; report.profile = manifest.profile; report.runtimeCachePolicy = manifest.runtimeCache;
}
async function ownPipeLock() {
  const name = `\\\\.\\pipe\\zentra-desktop-${sha256(Buffer.from(normalized(root))).slice(0, 24)}`;
  const server = net.createServer(socket => { socket.end(JSON.stringify({ format: runtimeFormat, runId, releaseId: manifest.releaseId, status: report.status }) + '\n'); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(name, resolve); });
  ownPipe = server; report.singleton = { kind: 'owned-named-pipe', name, noShutdownCommand: true };
}
async function waitHttp(url) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) { try { await get(url); return; } catch { /* Readiness can be retried until the bounded deadline. */ } await sleep(500); }
  throw new Error('Local readiness timed out.');
}
async function startService(name, kind, args, cwd, env, execArgv) {
  const record = lifecycle.spawnOwnedService({ root, runId, name, kind, args, cwd, env, execArgv }); records.push(record);
  const service = { name, kind, pid: record.child.pid, control: 'new-child-private-ipc', status: 'starting' }; report.services.push(service); await receipt();
  for (const [stream, suffix] of [[record.child.stdout, 'out'], [record.child.stderr, 'err']]) {
    let pending = ''; stream.on('data', chunk => { pending += chunk.toString('utf8'); const lines = pending.split(/\r?\n/); pending = lines.pop() ?? ''; if (lines.length) void fs.appendFile(path.join(runtimeRoot, 'runs', runId, `${name}.${suffix}.log`), redact(lines.join('\n')) + '\n', { mode: 0o600 }); });
    stream.on('end', () => { if (pending) void fs.appendFile(path.join(runtimeRoot, 'runs', runId, `${name}.${suffix}.log`), redact(pending), { mode: 0o600 }); });
  }
  let timeout; try { await Promise.race([record.ready, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Owned readiness timed out.')), 30000); })]); } finally { clearTimeout(timeout); }
  service.status = 'owned-ready'; await receipt();
  record.closed.then(result => { if (!stopping) { service.status = 'closed'; service.native = result; report.status = 'service-closed-unexpectedly'; void receipt(); } });
}
async function shutdownOwned(reason, isFailure) {
  stopping = true; clearInterval(controlTimer); const failures = [];
  report.status = 'stopping'; report.shutdownReason = reason; await receipt();
  for (const record of [...records].reverse()) try { await lifecycle.stopOwnedService(record, { timeoutMs: 20000 }); } catch { failures.push(`${record.name}: owned close unconfirmed; preserved`); }
  if (!failures.length && ownedPg) try {
    assert.deepEqual(await pgIdentity(), ownedPg);
    await native(relativeFile(root, `${manifest.pg.binDirectory}/pg_ctl.exe`), ['-D', relativeFile(root, manifest.profile.dataDirectory), '-m', 'smart', '-w', '-t', '30', 'stop'], 'own-pg-stop');
    assert.equal(await exists(relativeFile(root, '.local/pgdata/postmaster.pid')), false);
    const ports = await listeners('own-closure-selected-ports');
    assert.equal(ports.tcp.some(item => item.pid === ownedPg.pid || records.some(record => record.child.pid === item.pid)), false);
    report.ownedClosure = { pidFileAbsent: true, ownedListenersAbsent: true, childNativeCloses: await Promise.all(records.map(record => record.closed)) };
  } catch { failures.push('Own PostgreSQL smart close unconfirmed; preserved'); }
  report.shutdownFailures = failures; report.status = failures.length ? 'blocked-preserved' : isFailure ? 'startup-failed-closed' : 'stopped'; await receipt();
  if (!failures.length && ownPipe) await new Promise(resolve => ownPipe.close(resolve));
  process.exitCode = failures.length || isFailure ? 1 : 0;
}

try {
  await load();
  if (action === 'inspect') {
    const result = await inspect(); if (requestResult) await writeJson(requestResult, result);
    console.log(JSON.stringify({ status: result.decision.action, code: result.decision.code ?? null, releaseId: manifest.releaseId, result: requestResult }));
    process.exitCode = result.decision.action === 'reuse' ? 0 : result.decision.action === 'start-owned' ? 10 : 1;
  } else {
    await fs.mkdir(path.join(runtimeRoot, 'runs'), { recursive: true }); await fs.mkdir(path.join(runtimeRoot, 'runs', runId), { recursive: false }); runDirectoryCreated = true; await ownPipeLock(); await receipt();
    const preflight = await inspect(); assert.equal(preflight.decision.action, 'start-owned');
    report.preflight = preflight; await receipt();
    lifecycle = await import(pathToFileURL(path.join(root, 'scripts/owned-service.mjs')).href);
    const status = await native(relativeFile(root, `${manifest.pg.binDirectory}/pg_ctl.exe`), ['status', '-D', relativeFile(root, manifest.profile.dataDirectory)], 'pg-status-before', [3]); assert.equal(status.native.code, 3);
    report.postgresStartupPolicy = { supportedPgCtlStart: true, nativeStaleLockValidation: preflight.decision.nativeRecovery, manualPidUnlink: false, existingPidLookup: false, migrations: false, initialization: false }; pgStartAttempted = true;
    await native(relativeFile(root, `${manifest.pg.binDirectory}/pg_ctl.exe`), ['-D', relativeFile(root, manifest.profile.dataDirectory), '-l', path.join(runtimeRoot, 'runs', runId, 'postgres.log'), '-o', '-h 127.0.0.1 -p 54329', '-w', '-t', '30', 'start'], 'own-pg-start');
    ownedPg = await pgIdentity(report.commands.find(item => item.label === 'own-pg-start')); report.postgres = ownedPg;
    report.databaseBefore = await databaseSnapshot(true); await receipt();
    const common = { ...cleanEnv(), PAYMENT_MODE: 'test', TRENDYOL_SELLER_ID: '', TRENDYOL_API_KEY: '', TRENDYOL_API_SECRET: '', TRENDYOL_WRITES_ENABLED: 'false', TRENDYOL_PRODUCTION_WRITES_ENABLED: 'false', TRENDYOL_PROVIDER_CONFIRMED: 'false', TRENDYOL_ORDER_INGEST_ENABLED: 'false', NEXT_TELEMETRY_DISABLED: '1' };
    await startService('desktop-api', 'api', [], path.join(root, 'apps/api'), { ...common, DATABASE_URL: dbUrl, NODE_ENV: 'development', HOST: '127.0.0.1', PORT: '4100', ALLOWED_ORIGINS: 'http://127.0.0.1:3000,http://127.0.0.1:4173' }, ['--max-old-space-size=256', '--import', pathToFileURL(path.join(root, 'apps/api/node_modules/tsx/dist/loader.mjs')).href]);
    await startService('desktop-console', 'next-start', ['--hostname', '127.0.0.1', '--port', '3000'], path.join(root, 'apps/console'), { ...common, NODE_ENV: 'production', ZENTRA_E2E_BUILD_RUN_ID: manifest.console.runId }, ['--max-old-space-size=384']);
    await startService('desktop-store', 'vite-preview', ['--host', '127.0.0.1', '--port', '4173', '--strictPort', '--outDir', relativeFile(root, manifest.store.distDirectory)], root, { ...common, NODE_ENV: 'production' }, ['--max-old-space-size=256']);
    for (const url of [`${normalUrls.api}/health`, normalUrls.console, normalUrls.store]) await waitHttp(url);
    report.http = await httpIdentity(); await verifyRuntimeArtifactTrees('ready-after-services'); report.databaseAfter = await databaseSnapshot(true); assert.deepEqual(report.databaseAfter, report.databaseBefore);
    const snapshot = await snapshotSources(root); assert.equal(snapshot.digest, manifest.source.digest);
    const portState = await listeners('selected-listeners-ready'); assert.equal(portState.udpCount, 0);
    assertLoopbackListeners(portState.tcp, { postgres: ownedPg.pid, api: records[0].child.pid, console: records[1].child.pid, store: records[2].child.pid });
    assert.ok(records.every(record => !lifecycle.ownedServiceIsClosed(record) && record.child.connected));
    report.postgres = await pgIdentity(); assert.deepEqual(report.postgres, ownedPg); report.status = 'ready'; report.readyAt = new Date().toISOString(); report.normalDataPreserved = true; report.controlRequestPath = path.join(runtimeRoot, 'runs', runId, 'control-request.json'); await receipt();
    if (requestResult) await writeJson(requestResult, { format: 'zentra-desktop-start-result-v1', status: 'ready', runId, releaseId: manifest.releaseId, receipt: path.join(runtimeRoot, 'runs', runId, 'receipt.json'), urls: normalUrls });
    console.log(JSON.stringify({ status: 'ready', runId, releaseId: manifest.releaseId, receipt: path.join(runtimeRoot, 'runs', runId, 'receipt.json') }));
    let busy = false;
    controlTimer = setInterval(async () => {
      if (busy || stopping) return; busy = true;
      try {
        if (!await exists(report.controlRequestPath)) return;
        const raw = await bytes(report.controlRequestPath); assert.ok(raw.length < 1024); const request = JSON.parse(raw);
        assert.deepEqual(Object.keys(request).sort(), ['command', 'runId']); assert.equal(request.command, 'shutdown'); assert.equal(request.runId, runId);
        await shutdownOwned('explicit-own-run-request', false);
      } catch { report.controlRejected = true; await receipt(); } finally { busy = false; }
    }, 1000);
    // A browser close does not terminate the data services. Only this supervisor
    // holds their private child IPC records. No public shutdown endpoint exists.
  }
} catch (error) {
  const failure = safeError(error); report.failure = failure;
  console.error(JSON.stringify({ status: 'blocked', runId, failure, message: 'Yerel depo dogrulanamadi; servis/veri korunuyor. Launcher kaydini inceleyin.' }));
  if (runtimeRoot && action === 'serve' && ownPipe) {
    report.status = 'startup-blocked'; await receipt();
    if (pgStartAttempted && !ownedPg) {
      report.status = 'blocked-preserved-unproven-pg'; await receipt();
      // Release only this newly created singleton, preserving unproven PG.
      // Partial listeners / PG status still block every subsequent launch.
      await new Promise(resolve => ownPipe.close(resolve));
      report.singleton.releasedAfterBlockedStartup = true; report.unprovenPostgresPreserved = true; await receipt();
      process.exitCode = 1;
    }
    else if (records.length || ownedPg) await shutdownOwned('startup-failed', true);
    else { await new Promise(resolve => ownPipe.close(resolve)); process.exitCode = 1; }
  }
  else process.exitCode = 1;
}
