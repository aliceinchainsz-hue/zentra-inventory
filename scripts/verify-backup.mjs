import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { snapshotSources } from './source-snapshot.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), api = path.join(root, 'apps/api');
const local = path.join(root, '.local'), privateBase = path.join(local, 'backup-current-source');
const loader = pathToFileURL(path.join(api, 'node_modules/tsx/dist/loader.mjs')).href;
const { register } = await import(pathToFileURL(path.join(api, 'node_modules/tsx/dist/esm/api/index.mjs')).href);
const unregister = register({ namespace: 'zentra-backup-proof', tsconfig: path.join(api, 'tsconfig.json') });
const helper = await unregister.import(pathToFileURL(path.join(api, 'src/backup-proof.ts')).href, import.meta.url);
const { proof, sha256, canonicalJson, UUID, DIGEST, BACKUP_TABLES, TABLE_NAMES_SQL, SCHEMA_ROWS_SQL, assertSourcePins, databaseSnapshot, tableRowsSql, assertSnapshotEqual, requestProjection, capsuleProjection, restoreReceiptFromOutput, assertRestoreReceiptIdentity, childConfirmed, childOutcome } = helper;
const runId = process.env.ZENTRA_BACKUP_RUN_ID ?? '', expectedSource = process.env.ZENTRA_BACKUP_EXPECTED_SOURCE_DIGEST ?? '';
const evidence = path.join(root, 'evidence', 'backup-current-' + (UUID.test(runId) ? runId.toLowerCase() : 'invalid-' + randomUUID()));
const context = path.join(privateBase, runId), children = [];
const summary = { format: 2, runId: UUID.test(runId) ? runId : null, startedAt: new Date().toISOString(), status: 'running', sourceDigest: DIGEST.test(expectedSource) ? expectedSource : null, actualApplicationStarts: 0, forceSignals: 0, deletedDatabases: 0 };
let normalPool, request, sourceBefore, normalBefore, normalIdentity, leaseReady = false, capsuleHash, capsule, failed = false;
let leaseChain = Promise.resolve();

function childEnvironment(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) if (/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|APPDATA|LOCALAPPDATA|USERPROFILE|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(key)) env[key] = value;
  return { ...env, NODE_OPTIONS: '', NODE_ENV: 'development', PAYMENT_MODE: 'test', TRENDYOL_WRITES_ENABLED: 'false', TRENDYOL_ORDER_INGEST_ENABLED: 'false', TRENDYOL_PRODUCTION_WRITES_ENABLED: 'false', TRENDYOL_API_KEY: '', TRENDYOL_API_SECRET: '', TRENDYOL_SELLER_ID: '', TRENDYOL_PROVIDER_CONFIRMED: '', TRENDYOL_ENVIRONMENT: 'stage', ZENTRA_NO_LISTEN: 'true', ...extra };
}
async function unlinked(file) {
  const target = path.resolve(file), parsed = path.parse(target); let cursor = parsed.root;
  for (const part of target.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part); const stat = await fs.lstat(cursor);
    proof(!stat.isSymbolicLink() && path.resolve(await fs.realpath(cursor)).toLowerCase() === path.resolve(cursor).toLowerCase(), 'LINKED_PATH');
  }
}
async function lease(state) {
  if (!leaseReady) return;
  const value = JSON.stringify({ format: 1, runId, sourceDigest: expectedSource, pid: process.pid, state, children, updatedAt: new Date().toISOString() });
  leaseChain = leaseChain.then(async () => {
    const file = path.join(context, 'lease.json'); await unlinked(file);
    const current = JSON.parse(await fs.readFile(file, 'utf8'));
    proof(current.runId === runId && current.pid === process.pid && current.sourceDigest === expectedSource, 'LEASE_OWNER_CHANGED');
    await fs.writeFile(file, value, { mode: 0o600 });
  });
  await leaseChain;
}
// No signal/kill/AbortSignal fallback. A log failure is latched while the finite
// child is still observed until physical close; timeouts retain its own record.
async function run(label, exe, args, { cwd = root, env = childEnvironment(), allowFailure = false, privateLog = true, timeoutMs = 60000 } = {}) {
  const record = { label, pid: null, closed: false, code: null, signal: null, spawnError: false, logError: false };
  let log;
  if (privateLog) log = await fs.open(path.join(context, label + '.log'), 'wx', 0o600);
  const child = spawn(exe, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  record.pid = child.pid ?? null; children.push(record);
  let logBytes = 0, stdoutBytes = 0, logChain = Promise.resolve(), stdout = [], captureError = false;
  const append = chunk => {
    logBytes += chunk.length;
    if (logBytes > 64 * 1024 * 1024) { record.logError = true; return; }
    if (log) logChain = logChain.then(() => log.write(chunk)).catch(() => { record.logError = true; });
  };
  child.stdout.on('data', chunk => { append(chunk); stdoutBytes += chunk.length; if (stdoutBytes <= 1024 * 1024) stdout.push(chunk); else captureError = true; });
  child.stderr.on('data', append);
  child.on('error', () => { record.spawnError = true; });
  let timer;
  const closed = new Promise(resolve => child.once('close', (code, signal) => { record.closed = true; record.code = code; record.signal = signal; resolve(true); }));
  const bounded = new Promise(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); });
  try {
    await lease('running');
    const confirmed = await Promise.race([closed, bounded]);
    if (!confirmed) { failed = true; await lease('failed-unconfirmed'); proof(false, 'CHILD_CLOSE_UNCONFIRMED'); }
    clearTimeout(timer); await logChain;
    proof(!captureError, 'CHILD_OUTPUT_TOO_LARGE');
    proof(childOutcome(record, allowFailure) === 'passed', record.spawnError ? 'CHILD_SPAWN_FAILED' : record.logError ? 'CHILD_LOG_FAILED' : 'CHILD_EXIT_FAILED');
    return { code: record.code, output: Buffer.concat(stdout).toString('utf8'), child: record };
  } finally {
    clearTimeout(timer);
    // If unconfirmed, keep the stream and close listener alive. Do not abandon or
    // terminate the child. The failed lease remains even if it later closes.
    if (record.closed) { await logChain; if (log) await log.close().catch(() => { record.logError = true; }); }
    else void closed.then(async () => { await logChain; if (log) await log.close().catch(() => { record.logError = true; }); await lease('failed-unconfirmed').catch(() => {}); });
  }
}
async function privateDirectory(folder) {
  let created = false;
  try { await fs.mkdir(folder, { mode: 0o700 }); created = true; } catch (error) { if (error.code !== 'EEXIST') throw error; }
  await unlinked(folder);
  const script = created
    ? "$ErrorActionPreference='Stop'; $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User; $acl=[Security.AccessControl.DirectorySecurity]::new(); $acl.SetOwner($sid); $acl.SetAccessRuleProtection($true,$false); $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow')); Set-Acl -LiteralPath $env:ZENTRA_BACKUP_TARGET -AclObject $acl"
    : "$ErrorActionPreference='Stop'; $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; $acl=Get-Acl -LiteralPath $env:ZENTRA_BACKUP_TARGET; if($acl.Owner -ne [Security.Principal.WindowsIdentity]::GetCurrent().Name){throw 'owner'}; foreach($rule in $acl.Access){if($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -notin @($sid,'S-1-5-18','S-1-5-32-544')){throw 'access'}}";
  await run('private-directory-' + children.length, 'pwsh', ['-NoProfile', '-Command', script], { privateLog: false, env: childEnvironment({ ZENTRA_BACKUP_TARGET: folder }) });
}
async function privateFile(file) {
  await unlinked(file);
  await run('private-file-' + children.length, 'pwsh', ['-NoProfile', '-Command', "$ErrorActionPreference='Stop'; $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; $acl=Get-Acl -LiteralPath $env:ZENTRA_BACKUP_TARGET; if($acl.Owner -ne [Security.Principal.WindowsIdentity]::GetCurrent().Name){throw 'owner'}; foreach($rule in $acl.Access){if($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -notin @($sid,'S-1-5-18','S-1-5-32-544')){throw 'access'}}"], { env: childEnvironment({ ZENTRA_BACKUP_TARGET: file }) });
}
async function snapshot(pool, name) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); await c.query("SET LOCAL TIME ZONE 'UTC'");
    const identity = (await c.query('SELECT current_database() AS name,current_user AS owner,pg_get_userbyid((SELECT datdba FROM pg_database WHERE datname=current_database())) AS database_owner,pg_postmaster_start_time()::text AS started,host(inet_server_addr()) AS address,inet_server_port() AS port')).rows[0];
    proof(identity.name === name && identity.owner === 'zentra' && identity.database_owner === 'zentra' && identity.address === '127.0.0.1' && identity.port === 54329, 'DATABASE_IDENTITY_CHANGED');
    proof(canonicalJson((await c.query(TABLE_NAMES_SQL)).rows.map(row => row.name)) === canonicalJson(BACKUP_TABLES), 'TABLE_SET_CHANGED');
    const rows = {};
    for (const table of BACKUP_TABLES) rows[table] = (await c.query(tableRowsSql(table))).rows.map(row => row.row);
    const result = databaseSnapshot(name, rows, (await c.query(SCHEMA_ROWS_SQL)).rows.map(row => row.row));
    await c.query('COMMIT'); return { snapshot: result, identity };
  } catch (error) { await c.query('ROLLBACK').catch(() => {}); throw error; } finally { c.release(); }
}
async function sourceGuard() {
  const source = await snapshotSources(root); assertSourcePins(source, expectedSource); return source;
}
try {
  proof(process.platform === 'win32' && UUID.test(runId) && runId === runId.toLowerCase() && DIGEST.test(expectedSource), 'INVALID_RUN_INPUT');
  sourceBefore = await sourceGuard();
  await unlinked(root); await unlinked(local);
  await privateDirectory(privateBase);
  // The UUID run directory is a permanent exclusive claim, never reused/removed.
  await fs.mkdir(context, { mode: 0o700 }); await privateDirectory(context);
  await fs.writeFile(path.join(context, 'lease.json'), JSON.stringify({ format: 1, runId, sourceDigest: expectedSource, pid: process.pid, state: 'claimed' }), { flag: 'wx', mode: 0o600 }); leaseReady = true;
  const passwordFile = path.join(local, 'database-password'); await privateFile(passwordFile);
  const password = (await fs.readFile(passwordFile, 'utf8')).trim(); proof(password.length > 0, 'MISSING_LOCAL_CREDENTIAL');
  const normalUrl = new URL('postgresql://zentra@127.0.0.1:54329/zentra'); normalUrl.password = password;
  const { Pool } = createRequire(path.join(api, 'package.json'))('pg');
  normalPool = new Pool({ connectionString: normalUrl.toString(), max: 1, connectionTimeoutMillis: 5000, statement_timeout: 20000 });
  const initial = await snapshot(normalPool, 'zentra'); normalBefore = initial.snapshot; normalIdentity = initial.identity;
  const name = 'zentra_test_' + Date.now(); request = requestProjection({ format: 1, runId, sourceDigest: expectedSource, fixtureDatabase: name });
  proof((await normalPool.query('SELECT 1 FROM pg_database WHERE datname=$1', [name])).rowCount === 0, 'FIXTURE_ALREADY_EXISTS');
  await fs.writeFile(path.join(context, 'request.json'), JSON.stringify(request), { flag: 'wx', mode: 0o600 });
  await sourceGuard(); await normalPool.query(`CREATE DATABASE "${name}"`); summary.fixtureDatabase = name;
  const fixtureUrl = new URL(normalUrl); fixtureUrl.pathname = '/' + name;
  const fixtureEnv = childEnvironment({ DATABASE_URL: fixtureUrl.toString(), ZENTRA_BACKUP_RUN_ID: runId, ZENTRA_BACKUP_CONTEXT: context, ZENTRA_BACKUP_EXPECTED_SOURCE_DIGEST: expectedSource });
  await run('official-migrator', process.execPath, ['--import', loader, 'src/migrate.ts'], { cwd: api, env: fixtureEnv });
  await sourceGuard();
  await run('fixture', process.execPath, ['--import', loader, 'src/prepare-restore-test.ts'], { cwd: api, env: fixtureEnv });
  const capsuleFile = path.join(context, 'capsule.json'); await privateFile(capsuleFile);
  const capsuleBytes = await fs.readFile(capsuleFile); proof(capsuleBytes.length <= 1024 * 1024, 'INVALID_CAPSULE'); capsuleHash = sha256(capsuleBytes);
  capsule = capsuleProjection(JSON.parse(capsuleBytes.toString('utf8')), request);
  const fixturePool = new Pool({ connectionString: fixtureUrl.toString(), max: 1, connectionTimeoutMillis: 5000, statement_timeout: 20000 });
  try { assertSnapshotEqual(capsule.original, (await snapshot(fixturePool, name)).snapshot); } finally { await fixturePool.end(); }
  const backupRoot = path.join(local, 'backups'); await privateDirectory(backupRoot);
  const backupArgs = ['-NoProfile', '-File', path.join(root, 'scripts/backup-local.ps1'), '-DatabaseName', name];
  const backups = await Promise.allSettled([run('backup-a', 'pwsh', backupArgs), run('backup-b', 'pwsh', backupArgs)]);
  proof(backups.every(item => item.status === 'fulfilled'), 'BACKUP_CHILD_FAILED');
  const names = (await fs.readdir(backupRoot)).filter(item => item.startsWith(name + '-') && item.endsWith('.dump.json')).sort(); assert.equal(names.length, 2);
  const hashes = new Map();
  for (const item of names) {
    const sidecar = path.join(backupRoot, item); await unlinked(sidecar);
    const manifest = JSON.parse((await fs.readFile(sidecar, 'utf8')).replace(/^\uFEFF/, ''));
    proof(manifest.format === 1 && manifest.database === name && typeof manifest.file === 'string' && path.basename(manifest.file) === manifest.file && manifest.file.startsWith(name + '-') && manifest.file.endsWith('.dump') && item === manifest.file + '.json' && DIGEST.test(manifest.sha256.toLowerCase()), 'INVALID_BACKUP_RECEIPT');
    const dump = path.join(backupRoot, manifest.file); await unlinked(dump); const digest = sha256(await fs.readFile(dump)); assert.equal(digest, manifest.sha256.toLowerCase()); hashes.set(manifest.file, digest);
  }
  proof(hashes.size === 2, 'DUPLICATE_BACKUP_RECEIPT');
  const missing = 'zentra_test_999' + Date.now();
  proof((await normalPool.query('SELECT 1 FROM pg_database WHERE datname=$1', [missing])).rowCount === 0, 'NEGATIVE_DATABASE_EXISTS');
  const rejected = await run('failed-backup', 'pwsh', ['-NoProfile', '-File', path.join(root, 'scripts/backup-local.ps1'), '-DatabaseName', missing], { allowFailure: true });
  assert.notEqual(rejected.code, 0); assert.equal((await fs.readdir(backupRoot)).filter(item => item.startsWith(missing + '-') && (item.endsWith('.dump') || item.endsWith('.dump.json'))).length, 0);
  for (const [file, digest] of hashes) assert.equal(sha256(await fs.readFile(path.join(backupRoot, file))), digest);
  await sourceGuard();
  const beforeDatabases = new Set((await normalPool.query('SELECT datname FROM pg_database')).rows.map(row => row.datname));
  const [restoreFile, restoreDigest] = [...hashes][0];
  const restored = await run('restore', 'pwsh', ['-NoProfile', '-Command', "$ErrorActionPreference='Stop'; $previousConsoleEncoding=[Console]::OutputEncoding; $previousOutputEncoding=$OutputEncoding; try { [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $OutputEncoding=[Console]::OutputEncoding; & $env:ZENTRA_BACKUP_FILE_SCRIPT -BackupFile $env:ZENTRA_BACKUP_FILE_ARG -ProofRunId $env:ZENTRA_BACKUP_RUN_ID -ProofSourceDigest $env:ZENTRA_BACKUP_EXPECTED_SOURCE_DIGEST } finally { [Console]::OutputEncoding=$previousConsoleEncoding; $OutputEncoding=$previousOutputEncoding }"], { env: childEnvironment({ ZENTRA_BACKUP_FILE_SCRIPT: path.join(root, 'scripts/restore-isolated.ps1'), ZENTRA_BACKUP_FILE_ARG: path.join(backupRoot, restoreFile), ZENTRA_BACKUP_RUN_ID: runId, ZENTRA_BACKUP_EXPECTED_SOURCE_DIGEST: expectedSource }) });
  const restoreReceipt = restoreReceiptFromOutput(restored.output, request, restoreDigest, restored.child);
  const restoredName = restoreReceipt.restoredDatabase;
  proof(!beforeDatabases.has(restoredName) && (await normalPool.query('SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname=$1', [restoredName])).rows[0]?.owner === 'zentra', 'RESTORE_IDENTITY_CHANGED');
  await unlinked(context);
  await fs.writeFile(path.join(context, 'restore-receipt.json'), canonicalJson(restoreReceipt), { flag: 'wx', mode: 0o600 });
  summary.restoredDatabase = restoredName;
  const restoredUrl = new URL(normalUrl); restoredUrl.pathname = '/' + restoredName;
  const verified = await run('verify-restored', process.execPath, ['--import', loader, 'src/verify-restored.ts'], { cwd: api, env: childEnvironment({ DATABASE_URL: restoredUrl.toString(), ZENTRA_BACKUP_RUN_ID: runId, ZENTRA_BACKUP_CONTEXT: context, ZENTRA_BACKUP_EXPECTED_SOURCE_DIGEST: expectedSource, ZENTRA_BACKUP_CAPSULE_SHA256: capsuleHash, ZENTRA_BACKUP_RESTORED_DATABASE: restoredName }) });
  const result = JSON.parse(verified.output.trim());
  assertRestoreReceiptIdentity(restoreReceipt, result.databaseIdentity, normalIdentity, beforeDatabases.has(restoredName));
  proof(result.runId === runId && result.sourceDigest === expectedSource && result.restoredSha256 === capsule.restoredExpected.sha256 && result.schemaSha256 === capsule.original.schemaSha256 && result.migrationsSha256 === capsule.original.migrationsSha256 && result.tableCount === BACKUP_TABLES.length && canonicalJson(result.ledger) === canonicalJson({ balance: 17, reserved: 2, allocated: 8 }) && result.safety?.quantity === 2 && result.safety.separateAudit === true && result.sessions === 0 && result.recoveryMode === true && result.newCheckoutBlocked === true && result.readOnlyServiceReads === 4 && ['originalReceipt','originalPrice','originalMetadataAfterLaterEdit','originalCheckout','readsUnchanged','rejectedFreshCheckoutUnchanged'].every(key => result[key] === true), 'INVALID_RESTORE_PROOF');
  summary.restore = { ledger: { balance: 17, reserved: 2, allocated: 8 }, safety: { quantity: 2, separateAudit: true }, sessions: 0, recoveryMode: true, newCheckoutBlocked: true, tableCount: BACKUP_TABLES.length, restoredSha256: result.restoredSha256, schemaSha256: result.schemaSha256, migrationsSha256: result.migrationsSha256, originalReceipt: true, originalPrice: true, originalMetadataAfterLaterEdit: true, originalCheckout: true, readOnlyServiceReads: 4, readsUnchanged: true, rejectedFreshCheckoutUnchanged: true };
  summary.parallelBackups = 2; summary.restoredCopies = 1; summary.failedBackupPreservedExisting = true;
  summary.restoreReceipt = { format: restoreReceipt.format, runId, sourceDigest: expectedSource, backupSha256: restoreDigest, restoredDatabase: restoredName, independentIdentityMatched: true };
  summary.dumps = [...hashes.values()]; summary.capsuleSha256 = capsuleHash;
  // Also ensure the source fixture was not changed by dump/restore/readback.
  const finalFixturePool = new Pool({ connectionString: fixtureUrl.toString(), max: 1, connectionTimeoutMillis: 5000, statement_timeout: 20000 });
  try { assertSnapshotEqual(capsule.original, (await snapshot(finalFixturePool, name)).snapshot); } finally { await finalFixturePool.end(); }
  summary.fixtureUnchanged = true;
} catch (error) { failed = true; summary.status = 'failed'; summary.failureCode = error?.name === 'BackupProofError' ? error.code : 'OPERATION_FAILED'; process.exitCode = 1; }
finally {
  try {
    if (normalPool && normalBefore) { const finalNormal = await snapshot(normalPool, 'zentra'); assertSnapshotEqual(normalBefore, finalNormal.snapshot); proof(canonicalJson(normalIdentity) === canonicalJson(finalNormal.identity), 'NORMAL_IDENTITY_CHANGED'); summary.normalUnchanged = true; summary.normalSha256 = normalBefore.sha256; summary.normalIdentitySha256 = sha256(canonicalJson(normalIdentity)); }
    const sourceAfter = await sourceGuard(); summary.sourceUnchanged = !!sourceBefore && sourceBefore.digest === sourceAfter.digest; summary.inputFiles = sourceAfter.fileCount;
    proof(children.every(child => child.closed), 'CHILD_CLOSE_UNCONFIRMED');
    proof(children.every(childConfirmed), 'CHILD_PROOF_FAILED');
    if (!failed) { proof(summary.normalUnchanged === true && summary.sourceUnchanged === true && summary.fixtureUnchanged === true, 'INCOMPLETE_PROOF'); summary.status = 'passed'; }
  } catch (error) { failed = true; summary.status = 'failed'; summary.finalGuardCode = error?.name === 'BackupProofError' ? error.code : 'FINAL_GUARD_FAILED'; process.exitCode = 1; }
  if (normalPool) await normalPool.end().catch(() => { failed = true; summary.status = 'failed'; summary.finalGuardCode = 'DATABASE_CLOSE_FAILED'; process.exitCode = 1; });
  summary.children = children.map(({ label, pid, closed, code, signal, spawnError, logError }) => ({ label, pid, closed, code, signal, spawnError, logError }));
  summary.unconfirmedChildCount = children.filter(child => !child.closed).length;
  summary.privateClaimRetained = leaseReady; summary.completedAt = new Date().toISOString();
  try { await lease(summary.unconfirmedChildCount ? 'failed-unconfirmed' : failed ? 'failed-closed' : 'completed-closed'); } catch { summary.status = 'failed'; summary.finalGuardCode = 'LEASE_WRITE_FAILED'; process.exitCode = 1; }
  await unregister(); await unlinked(path.dirname(evidence)); await fs.mkdir(evidence, { recursive: false });
  await fs.writeFile(path.join(evidence, 'summary.json'), JSON.stringify(summary, null, 2), { flag: 'wx' });
  console.log('Backup verification ' + summary.status + ': ' + evidence);
}
