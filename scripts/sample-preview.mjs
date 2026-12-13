import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { createServer, createConnection } from 'node:net';
import { SAMPLE_DATABASE, SAMPLE_FORMAT, SAMPLE_SCOPE, validateConfig, cleanChildEnvironment, acquirePorts, assertServiceIdentity, verifyDigest, generatedSampleConfigCanRestore, shutdownOwnedSupervisor, supervisorPipePath as pipePath, serializeControlMessage, apiTypeScriptEnvironment } from './sample-preview-guard.mjs';
import { readConfig, connectedClient, businessCounts, fingerprint, assertFingerprint, migrationDigest, assertSampleDatabase, assertFailedEmptyRecovery } from './sample-preview-database.mjs';
import { readRecoveryInputs, claimFailedEmptyRecovery } from './sample-preview-recovery.mjs';
import { assertOwnedRecordsLive, confirmOwnedReadiness, shutdownOwnedLifecycle } from './sample-preview-lifecycle.mjs';
import { assertRecoveryStartAllowed, markRecoveryFinalized, readConfigurationDigests } from './sample-preview-finalization.mjs';

const scriptsRoot = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2), command = args[0];
const option = name => { const index = args.indexOf(name); return index < 0 ? undefined : args[index + 1]; };
const repoRoot = path.resolve(option('--repo') ?? path.join(scriptsRoot, '..'));
const sampleRoot = path.join(repoRoot, '.local/synthetic-preview'), configPath = path.join(sampleRoot, 'config.json'), leasePath = path.join(sampleRoot, 'runner.lock.json');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let lease, handedOff = false;

async function privateDirectory() {
  await fs.mkdir(sampleRoot, { recursive: true, mode: 0o700 });
  const actual = await fs.realpath(sampleRoot);
  if (actual !== path.join(await fs.realpath(repoRoot), '.local/synthetic-preview') || (await fs.lstat(sampleRoot)).isSymbolicLink()) throw new Error('Private directory must not redirect to another location.');
  if (process.platform === 'win32') {
    const identity = await execute('private-owner', 'pwsh', ['-NoProfile', '-Command', '[Security.Principal.WindowsIdentity]::GetCurrent().Name'], process.env, { capture: true });
    await execute('private-acl', 'icacls', [sampleRoot, '/inheritance:r', '/grant:r', `${identity.trim()}:(OI)(CI)F`], process.env);
  } else await fs.chmod(sampleRoot, 0o700);
}
async function privateWrite(file, value, { exclusive = false } = {}) {
  await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2), { mode: 0o600, flag: exclusive ? 'wx' : 'w' });
}
async function takeLease(buildRunId, state) {
  const handle = await fs.open(leasePath, 'wx', 0o600);
  lease = { buildRunId, state, pid: process.pid, acquiredAt: new Date().toISOString() };
  try { await handle.writeFile(JSON.stringify(lease)); } finally { await handle.close(); }
}
async function releaseLease() {
  if (!lease || handedOff) return;
  const current = JSON.parse(await fs.readFile(leasePath, 'utf8'));
  if (current.buildRunId === lease.buildRunId && current.pid === process.pid) await fs.unlink(leasePath);
  lease = undefined;
}
async function execute(label, executable, commandArgs, env, { cwd = repoRoot, capture = false } = {}) {
  const child = spawn(executable, commandArgs, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { output += bytes; });
  child.on('error', () => {});
  const [code] = await once(child, 'close');
  await privateWrite(path.join(sampleRoot, `${label}.log`), output);
  if (code !== 0) throw new Error(`${label} failed; inspect its private local log.`);
  return capture ? output : undefined;
}
async function sourceSnapshot() {
  const { snapshotSources } = await import(pathToFileURL(path.join(repoRoot, 'scripts/source-snapshot.mjs')).href);
  return snapshotSources(repoRoot);
}
async function existingTools() {
  for (const file of ['apps/api/node_modules/tsx/dist/loader.mjs', 'apps/api/node_modules/pg/package.json', 'apps/console/node_modules/next/dist/bin/next', 'node_modules/vite/bin/vite.js', 'scripts/source-snapshot.mjs', '.local/pgsql/bin/pg_dump.exe', '.local/pgsql/bin/pg_restore.exe']) await fs.access(path.join(repoRoot, file));
  // Never invoke setup-local, download PostgreSQL, npm install, or the normal start/stop scripts.
}
async function normalConnection() {
  const passwordFile = path.join(repoRoot, '.local/database-password');
  if ((await fs.lstat(passwordFile)).isSymbolicLink()) throw new Error('Normal database password file must be local.');
  const password = (await fs.readFile(passwordFile, 'utf8')).trim();
  if (!password) throw new Error('Existing local PostgreSQL credentials are missing.');
  const url = new URL('postgresql://zentra@127.0.0.1:54329/zentra'); url.password = password;
  const client = await connectedClient(repoRoot, url.href);
  try {
    const current = (await client.query('SELECT current_database() AS name,host(inet_server_addr()) AS host,inet_server_port() AS port')).rows[0];
    if (current.name !== 'zentra' || current.host !== '127.0.0.1' || current.port !== 54329) throw new Error('Normal database read-only guard connection identity is invalid.');
    return { url, password, client };
  } catch (error) { await client.end(); throw error; }
}
async function verifyExistingNormalBackup(env) {
  const backups = path.join(repoRoot, '.local/backups');
  const supplied = option('--normal-backup-manifest');
  const candidates = supplied ? [path.resolve(supplied)] : (await fs.readdir(backups)).filter(name => /^zentra-.*\.dump\.json$/.test(name)).sort().reverse().map(name => path.join(backups, name));
  if (!candidates.length) throw new Error('A verified existing normal database backup receipt is required.');
  const receiptPath = candidates[0];
  if (path.dirname(await fs.realpath(receiptPath)) !== await fs.realpath(backups) || (await fs.lstat(receiptPath)).isSymbolicLink()) throw new Error('Normal backup receipt must be inside the existing private backup directory.');
  const receipt = JSON.parse((await fs.readFile(receiptPath, 'utf8')).replace(/^\uFEFF/, ''));
  if (receipt.format !== 1 || receipt.database !== 'zentra' || typeof receipt.file !== 'string' || path.basename(receipt.file) !== receipt.file || !receipt.file.startsWith('zentra-') || !receipt.file.endsWith('.dump')) throw new Error('Normal backup receipt identity is invalid.');
  const backup = path.join(backups, receipt.file);
  if ((await fs.lstat(backup)).isSymbolicLink() || path.dirname(await fs.realpath(backup)) !== await fs.realpath(backups)) throw new Error('Normal backup file path is invalid.');
  verifyDigest(createHash('sha256').update(await fs.readFile(backup)).digest('hex'), receipt.sha256);
  await execute('existing-backup-archive', path.join(repoRoot, '.local/pgsql/bin/pg_restore.exe'), ['--list', backup], env);
  return { database: 'zentra', file: receipt.file, sha256: receipt.sha256.toLowerCase() };
}
async function freshNormalBackup(config, normal, sourceDigest) {
  const env = { ...cleanChildEnvironment(process.env, config, sourceDigest), PGPASSWORD: normal.password };
  const existing = await verifyExistingNormalBackup(env);
  const backup = path.join(sampleRoot, `normal-guard-${Date.now()}-${randomUUID()}.dump`), partial = backup + '.partial';
  await execute('normal-backup', path.join(repoRoot, '.local/pgsql/bin/pg_dump.exe'), ['-h', '127.0.0.1', '-p', '54329', '-U', 'zentra', '-d', 'zentra', '-Fc', '-f', partial], env);
  const sha256 = createHash('sha256').update(await fs.readFile(partial)).digest('hex');
  await execute('normal-backup-archive', path.join(repoRoot, '.local/pgsql/bin/pg_restore.exe'), ['--list', partial], env);
  await fs.rename(partial, backup);
  const receipt = { format: 1, database: 'zentra', createdAt: new Date().toISOString(), file: path.basename(backup), sha256, previousVerifiedReceipt: existing };
  await privateWrite(backup + '.json', receipt, { exclusive: true });
  verifyDigest(createHash('sha256').update(await fs.readFile(backup)).digest('hex'), receipt.sha256);
  return receipt;
}

async function provisionOwned() {
  await existingTools(); await privateDirectory();
  if (await fs.access(configPath).then(() => true, () => false)) throw new Error('Synthetic configuration already exists. Use start to resume; reseeding is forbidden.');
  const releasePorts = await acquirePorts(); await releasePorts();
  const normal = await normalConnection();
  let admin, sample, created = false, config, initial;
  try {
    initial = await fingerprint(normal.client);
    const url = new URL(normal.url); url.pathname = '/' + SAMPLE_DATABASE;
    config = validateConfig({ format: SAMPLE_FORMAT, scope: SAMPLE_SCOPE, environmentId: randomUUID(), buildRunId: randomUUID(), databaseName: SAMPLE_DATABASE, databaseUrl: url.href, sampleRoot, setupTokenFile: path.join(sampleRoot, 'setup-token'), accountFile: path.join(sampleRoot, 'accounts.json'), controlTokenFile: path.join(sampleRoot, 'control-token'), apiUrl: 'http://localhost:4102/api', storeUrl: 'http://localhost:4174', consoleUrl: 'http://localhost:3002' }, repoRoot);
    await takeLease(config.buildRunId, 'provisioning');
    const source = await sourceSnapshot(), backup = await freshNormalBackup(config, normal, source.digest);
    assertFingerprint(initial, await fingerprint(normal.client));
    const adminUrl = new URL(normal.url); adminUrl.pathname = '/postgres'; admin = await connectedClient(repoRoot, adminUrl.href);
    const adminIdentity = (await admin.query('SELECT current_database() AS name,host(inet_server_addr()) AS host,inet_server_port() AS port')).rows[0];
    if (adminIdentity.name !== 'postgres' || adminIdentity.host !== '127.0.0.1' || adminIdentity.port !== 54329) throw new Error('Local PostgreSQL administrator connection identity is invalid.');
    if (!(await admin.query("SELECT pg_try_advisory_lock(hashtextextended('zentra-synthetic-preview-v1',0)) AS locked")).rows[0].locked) throw new Error('Another synthetic environment operation is running.');
    if ((await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [SAMPLE_DATABASE])).rowCount) throw new Error('Dedicated database already exists. Ownership must be validated by start; it will never be reseeded.');
    await privateWrite(config.setupTokenFile, randomBytes(32).toString('hex'), { exclusive: true });
    await privateWrite(config.controlTokenFile, randomBytes(32).toString('hex'), { exclusive: true });
    await privateWrite(config.accountFile, { admin: { email: 'synthetic-admin@zentra.local', name: 'TEST/SENTETİK Yönetici', password: randomBytes(32).toString('hex') }, operator: { email: 'synthetic-operator@zentra.local', name: 'TEST/SENTETİK Operatör', password: randomBytes(32).toString('hex') } }, { exclusive: true });
    await privateWrite(configPath, config, { exclusive: true });
    await admin.query(`CREATE DATABASE "${SAMPLE_DATABASE}"`); created = true;
    sample = await connectedClient(repoRoot, config.databaseUrl);
    const sampleIdentity = (await sample.query('SELECT current_database() AS name,host(inet_server_addr()) AS host,inet_server_port() AS port')).rows[0];
    if (sampleIdentity.name !== SAMPLE_DATABASE || sampleIdentity.host !== '127.0.0.1' || sampleIdentity.port !== 54329) throw new Error('New database connection is not the isolated synthetic target; no schema was written.');
    const tables = (await sample.query("SELECT tablename FROM pg_tables WHERE schemaname='public'")).rows;
    if (tables.length) throw new Error('New synthetic database is not empty.');
    const migrations = await migrationDigest(repoRoot);
    await sample.query(await fs.readFile(path.join(scriptsRoot, 'sample-preview-marker.sql'), 'utf8'));
    await sample.query("INSERT INTO zentra_synthetic_environment(singleton,format,scope,database_name,environment_id,seed_status,migration_digest) VALUES(true,1,'isolated-synthetic',$1,$2,'unseeded',$3)", [SAMPLE_DATABASE, config.environmentId, migrations.digest]);
    const env = apiTypeScriptEnvironment(cleanChildEnvironment(process.env, config, source.digest), repoRoot), loader = pathToFileURL(path.join(repoRoot, 'apps/api/node_modules/tsx/dist/loader.mjs')).href;
    await execute('sample-migrations', process.execPath, ['--import', loader, path.join(repoRoot, 'apps/api/src/migrate.ts')], env, { cwd: path.join(repoRoot, 'apps/api') });
    await assertSampleDatabase(sample, config, repoRoot, { seed: true });
    assertFingerprint(initial, await fingerprint(normal.client));
    await execute('sample-seed', process.execPath, ['--import', loader, path.join(scriptsRoot, 'sample-preview-seed.mjs'), repoRoot], env, { cwd: path.join(repoRoot, 'apps/api') });
    const owned = await assertSampleDatabase(sample, config, repoRoot);
    assertFingerprint(initial, await fingerprint(normal.client));
    verifyDigest((await sourceSnapshot()).digest, source.digest);
    await privateWrite(path.join(sampleRoot, 'provision-evidence.json'), { status: 'passed', environmentId: config.environmentId, databaseName: SAMPLE_DATABASE, sourceDigest: source.digest, normalBefore: initial, normalAfter: await fingerprint(normal.client), verifiedNormalBackup: backup, counts: await businessCounts(sample), sampleManifest: owned.seedManifest, completedAt: new Date().toISOString() }, { exclusive: true });
    console.log('Persistent synthetic environment provisioned. 4 TEST/SENTETİK products / 24 variants. Normal database content is unchanged.');
    console.log('Private sign-in credentials: .local/synthetic-preview/accounts.json (never paste or share). Run start to open the preview.');
  } catch (error) {
    await privateWrite(path.join(sampleRoot, 'provision-failure.json'), { status: 'failed', databaseCreated: created, environmentId: config?.environmentId, failure: error.message?.includes('failed; inspect') ? error.message : error.name, completedAt: new Date().toISOString() });
    throw error;
  } finally {
    try { if (initial) assertFingerprint(initial, await fingerprint(normal.client)); } finally { if (sample) await sample.end(); if (admin) await admin.end(); await normal.client.end(); await releaseLease(); }
  }
}

async function build(config, source) {
  const apiMain = await fs.readFile(path.join(repoRoot, 'apps/api/src/main.ts'), 'utf8'), nextConfig = await fs.readFile(path.join(repoRoot, 'apps/console/next.config.ts'), 'utf8');
  if (!apiMain.includes('sampleServiceIdentity') || !nextConfig.includes('ZENTRA_SAMPLE_BUILD_ID')) throw new Error('Coordinated sample identity/build-directory patches are not installed.');
  const env = cleanChildEnvironment(process.env, config, source.digest), browser = { ...env, NODE_ENV: 'production' };
  delete browser.DATABASE_URL; delete browser.SETUP_TOKEN_FILE;
  const consoleDir = path.join(repoRoot, 'apps/console'), original = new Map();
  for (const name of ['next-env.d.ts', 'tsconfig.json']) original.set(name, await fs.readFile(path.join(consoleDir, name), 'utf8'));
  let buildError; const restorationErrors = [];
  try {
    await execute('sample-store-build', process.execPath, [path.join(repoRoot, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', path.join('.synthetic-preview', config.buildRunId, 'store')], browser);
    await execute('sample-console-build', process.execPath, [path.join(consoleDir, 'node_modules/next/dist/bin/next'), 'build'], browser, { cwd: consoleDir });
  } catch (error) { buildError = error; }
  finally {
    for (const [name, content] of original) {
      try {
        const file = path.join(consoleDir, name), current = await fs.readFile(file, 'utf8');
        // Generated path substitution is the only tolerated build-time config change.
        if (current !== content) {
          if (generatedSampleConfigCanRestore(name, content, current, config.buildRunId)) await fs.writeFile(file, content);
          else restorationErrors.push(new Error('Concurrent or unrecognized console configuration changes were preserved; synthetic start refused.'));
        }
      } catch (error) { restorationErrors.push(error); }
    }
  }
  const errors = [...(buildError ? [buildError] : []), ...restorationErrors];
  if (errors.length) throw new AggregateError(errors, 'Synthetic build or console configuration restoration failed; inspect preserved local evidence.');
  const { assertBundleApiTarget } = await import(pathToFileURL(path.join(repoRoot, 'scripts/service-identity.mjs')).href);
  await assertBundleApiTarget(path.join(repoRoot, '.synthetic-preview', config.buildRunId, 'store/assets'), config.apiUrl);
  await assertBundleApiTarget(path.join(consoleDir, '.next-synthetic', config.buildRunId, 'static/chunks'), config.apiUrl);
  const identity = { app: 'zentra-store', scope: SAMPLE_SCOPE, environmentId: config.environmentId, buildRunId: config.buildRunId, apiBase: config.apiUrl, sourceDigest: source.digest };
  await privateWrite(path.join(repoRoot, '.synthetic-preview', config.buildRunId, 'store/__zentra_sample.json'), identity);
  verifyDigest((await sourceSnapshot()).digest, source.digest);
  return env;
}

async function recoverFailedEmpty() {
  await existingTools(); const config = await readConfig(repoRoot);
  if (option('--environment-id') !== config.environmentId) throw new Error('Explicit matching --environment-id is required for one-time failed-empty recovery.');
  const attemptId = randomUUID(), recoveryRoot = path.join(sampleRoot, 'recovery-evidence', attemptId);
  await takeLease(attemptId, 'recovering-failed-empty');
  let normal, sample, initial, normalAfterOnExit, result, operationError, claimed = false; const cleanupErrors = [];
  try {
    const inputs = await readRecoveryInputs(config, repoRoot);
    sample = await connectedClient(repoRoot, config.databaseUrl);
    await assertFailedEmptyRecovery(sample, config, repoRoot);
    normal = await normalConnection(); initial = await fingerprint(normal.client);
    const source = await sourceSnapshot(), backup = await freshNormalBackup(config, normal, source.digest);
    assertFingerprint(initial, await fingerprint(normal.client));
    const verified = await readRecoveryInputs(config, repoRoot); verifyDigest(verified.configDigest, inputs.configDigest);
    verifyDigest(verified.hashes.failure, inputs.hashes.failure); verifyDigest(verified.hashes.seedLog, inputs.hashes.seedLog);
    await fs.mkdir(recoveryRoot, { recursive: true, mode: 0o700 });
    // Copy immutable failure evidence; original logs, receipt, config, account files and tokens remain untouched.
    for (const name of ['provision-failure.json', 'sample-seed.log']) await fs.copyFile(path.join(sampleRoot, name), path.join(recoveryRoot, name), fs.constants.COPYFILE_EXCL);
    verifyDigest((await sourceSnapshot()).digest, source.digest);
    const claim = await claimFailedEmptyRecovery(sample, config, repoRoot, attemptId, inputs, source.digest, backup); claimed = true;
    await privateWrite(path.join(recoveryRoot, 'claim.json'), claim, { exclusive: true });
    const env = apiTypeScriptEnvironment(cleanChildEnvironment(process.env, config, source.digest), repoRoot), loader = pathToFileURL(path.join(repoRoot, 'apps/api/node_modules/tsx/dist/loader.mjs')).href;
    await execute(`sample-recovery-seed-${attemptId}`, process.execPath, ['--import', loader, path.join(scriptsRoot, 'sample-preview-seed.mjs'), repoRoot, '--recovery-attempt', attemptId], env, { cwd: path.join(repoRoot, 'apps/api') });
    const owned = await assertSampleDatabase(sample, config, repoRoot);
    const afterInputs = await readConfigurationDigests(config, repoRoot); verifyDigest(afterInputs.configDigest, inputs.configDigest); verifyDigest(afterInputs.resumeConfigDigest, inputs.resumeConfigDigest);
    assertFingerprint(initial, await fingerprint(normal.client)); verifyDigest((await sourceSnapshot()).digest, source.digest);
    const normalAfter = await fingerprint(normal.client); assertFingerprint(initial, normalAfter);
    result = { status: 'passed', attemptId, environmentId: config.environmentId, configDigest: inputs.configDigest, resumeConfigDigest: inputs.resumeConfigDigest, sourceDigest: source.digest, originalFailureHashes: { failure: inputs.hashes.failure, seedLog: inputs.hashes.seedLog }, normalBefore: initial, normalAfter, verifiedNormalBackup: backup, counts: await businessCounts(sample), sampleManifest: owned.seedManifest, completedAt: new Date().toISOString() };
    await markRecoveryFinalized(sample, config, repoRoot, attemptId, result);
  } catch (error) { operationError = error; }
  finally {
    if (normal && initial) try { normalAfterOnExit = await fingerprint(normal.client); assertFingerprint(initial, normalAfterOnExit); } catch (error) { cleanupErrors.push(error); }
    for (const client of [sample, normal?.client]) if (client) try { await client.end(); } catch (error) { cleanupErrors.push(error); }
    try { await releaseLease(); } catch (error) { cleanupErrors.push(error); }
  }
  if (operationError || cleanupErrors.length) {
    await fs.mkdir(recoveryRoot, { recursive: true, mode: 0o700 });
    await privateWrite(path.join(recoveryRoot, 'result.json'), { status: 'failed', attemptId, environmentId: config.environmentId, onceClaimed: claimed, failureType: operationError?.name ?? 'CleanupFailure', normalBefore: initial, normalAfter: normalAfterOnExit, completedAt: new Date().toISOString() }, { exclusive: true }).catch(() => {});
    throw new AggregateError([...(operationError ? [operationError] : []), ...cleanupErrors], 'The single recovery failed; its claim and original failure evidence remain preserved. Sample start is blocked.');
  }
  // A successful receipt is written only after post-seed verification, once-claim finalization and connection cleanup.
  await privateWrite(path.join(recoveryRoot, 'result.json'), result, { exclusive: true });
  console.log('The single owned failed-before-business recovery completed. Existing credentials and original failure evidence were preserved. No service was started.');
}

async function start() {
  await existingTools(); const config = await readConfig(repoRoot);
  // Service startup is gated on the reviewed shared owner-channel lifecycle support.
  await fs.access(path.join(repoRoot, 'scripts/owned-service.mjs')); await fs.access(path.join(repoRoot, 'scripts/owned-service-entry.mjs'));
  const live = await control(config, 'status').catch(() => null);
  if (live?.status === 'ready') {
    const sample = await connectedClient(repoRoot, config.databaseUrl);
    try { await assertSampleDatabase(sample, config, repoRoot); await assertRecoveryStartAllowed(sample, config, repoRoot); } finally { await sample.end(); }
    verifyDigest((await sourceSnapshot()).digest, live.sourceDigest);
    const shared = { scope: SAMPLE_SCOPE, environmentId: config.environmentId, buildRunId: config.buildRunId, apiBase: config.apiUrl, sourceDigest: live.sourceDigest };
    for (const [url, expected] of [
      ['http://127.0.0.1:4102/api/health', { ok: true, app: 'zentra-api', paymentMode: 'test', databaseScope: SAMPLE_SCOPE, sampleEnvironmentId: config.environmentId, sampleBuildRunId: config.buildRunId, sourceDigest: live.sourceDigest }],
      ['http://127.0.0.1:4174/__zentra_sample.json', { app: 'zentra-store', ...shared }],
      ['http://127.0.0.1:3002/api/sample-identity', { app: 'zentra-console', ...shared }],
    ]) {
      const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (!response.ok) throw new Error('Owned synthetic service is not healthy.');
      assertServiceIdentity(await response.json(), expected);
    }
    console.log(`Synthetic preview already ready: ${config.storeUrl}/magaza | ${config.consoleUrl}`); return;
  }
  const nextBuildRunId = randomUUID(); await takeLease(nextBuildRunId, 'building');
  let supervisor;
  try {
    const releasePorts = await acquirePorts(); await releasePorts();
    const sample = await connectedClient(repoRoot, config.databaseUrl);
    try { await assertSampleDatabase(sample, config, repoRoot); await assertRecoveryStartAllowed(sample, config, repoRoot); } finally { await sample.end(); }
    const source = await sourceSnapshot();
    config.buildRunId = nextBuildRunId;
    await privateWrite(configPath, config);
    const env = await build(config, source);
    await privateWrite(path.join(sampleRoot, 'runtime-input.json'), { buildRunId: config.buildRunId, sourceDigest: source.digest });
    const output = await fs.open(path.join(sampleRoot, 'supervisor.log'), 'a', 0o600);
    try { supervisor = spawn(process.execPath, [fileURLToPath(import.meta.url), 'supervise', '--repo', repoRoot], { cwd: repoRoot, env, detached: true, windowsHide: true, stdio: ['ignore', output.fd, output.fd] }); } finally { await output.close(); }
    supervisor.on('error', () => {});
    for (let attempt = 0; attempt < 180; attempt++) {
      if (supervisor.exitCode !== null) throw new Error('Synthetic supervisor exited; inspect private supervisor.log.');
      const state = await control(config, 'status').catch(() => null);
      if (state?.buildRunId === config.buildRunId && state.status === 'ready') { handedOff = true; supervisor.unref(); console.log(`Synthetic preview ready: ${config.storeUrl}/magaza | Console: ${config.consoleUrl} | API: ${config.apiUrl}`); console.log('Use localhost for this sample; normal previews use 127.0.0.1. Sign in manually with private accounts.json.'); return; }
      if (state?.buildRunId === config.buildRunId && state.status === 'failed') throw new Error('Synthetic services failed; inspect private runtime evidence.');
      await sleep(500);
    }
    throw new Error('Synthetic supervisor readiness timed out.');
  } finally {
    if (!handedOff && supervisor?.pid && supervisor.exitCode === null) {
      // Request supported child cleanup and voluntary supervisor exit; never force termination.
      const cleanup = await shutdownOwnedSupervisor(supervisor, () => control(config, 'stop'), () => Promise.race([once(supervisor, 'close'), sleep(5000)]));
      if (cleanup.preserved) {
        handedOff = true; supervisor.unref();
        console.error('Synthetic cleanup could not be confirmed. The supervisor lease was preserved; use the authenticated stop command and inspect private services.json.');
      }
    }
    // The supervisor owns the lease after handoff. A failed start cleans only its own lease.
    if (!handedOff && lease) { const current = JSON.parse(await fs.readFile(leasePath, 'utf8').catch(() => '{}')); if (current.buildRunId === lease.buildRunId) await fs.unlink(leasePath).catch(() => {}); lease = undefined; }
  }
}

async function control(config, action) {
  const token = (await fs.readFile(config.controlTokenFile, 'utf8')).trim();
  return new Promise((resolve, reject) => {
    const socket = createConnection(pipePath(config)), timeout = setTimeout(() => { socket.destroy(); reject(new Error('Synthetic supervisor did not respond; owned processes were preserved.')); }, action === 'stop' ? 100000 : 12000);
    let output = ''; socket.setEncoding('utf8'); socket.on('error', reject); socket.on('data', bytes => { output += bytes; });
    // Windows named pipes do not support TCP-style half-close. Keep the client open for its reply.
    socket.on('connect', () => socket.write(serializeControlMessage({ action, token })));
    socket.on('end', () => { clearTimeout(timeout); try { resolve(JSON.parse(output)); } catch { reject(new Error('Synthetic supervisor response is invalid.')); } });
    socket.on('close', () => clearTimeout(timeout));
  });
}

async function supervise() {
  const config = await readConfig(repoRoot), runtime = JSON.parse(await fs.readFile(path.join(sampleRoot, 'runtime-input.json'), 'utf8'));
  if (runtime.buildRunId !== config.buildRunId) throw new Error('Runtime build identity is stale.');
  const existingLease = JSON.parse(await fs.readFile(leasePath, 'utf8'));
  if (existingLease.buildRunId !== config.buildRunId || existingLease.state !== 'building') throw new Error('Synthetic supervisor lease is not owned by this build.');
  lease = { ...existingLease, pid: process.pid, state: 'supervising' }; await privateWrite(leasePath, lease);
  verifyDigest((await sourceSnapshot()).digest, runtime.sourceDigest);
  const env = cleanChildEnvironment(process.env, config, runtime.sourceDigest), browser = { ...env, NODE_ENV: 'production' }, services = [], state = { status: 'starting', scope: SAMPLE_SCOPE, environmentId: config.environmentId, buildRunId: config.buildRunId, sourceDigest: runtime.sourceDigest, supervisorPid: process.pid, services: [] };
  delete browser.DATABASE_URL; delete browser.SETUP_TOKEN_FILE;
  const { spawnOwnedService, stopOwnedService, ownedServiceIsClosed } = await import(pathToFileURL(path.join(repoRoot, 'scripts/owned-service.mjs')).href);
  let server, resolveEnd, ending = false;
  const ended = new Promise(resolve => { resolveEnd = resolve; });
  async function shutdown(status = 'stopped') {
    if (ending) return ended;
    try {
      await shutdownOwnedLifecycle(services, {
        retain: () => { handedOff = true; ending = true; state.status = status; },
        stopOwned: record => stopOwnedService(record, { timeoutMs: 20000 }), isClosed: ownedServiceIsClosed,
        writeLog: service => privateWrite(path.join(sampleRoot, `${service.name}.log`), service.output),
        publish: async outcome => {
          const cleanupFailed = outcome.errors.length > 0 || outcome.unclosed.length > 0;
          if (cleanupFailed) { state.status = 'failed'; process.exitCode = 1; }
          await privateWrite(path.join(sampleRoot, 'services.json'), { ...state, cleanupFailed, leasePreserved: outcome.unclosed.length > 0, ...(outcome.unclosed.length ? {} : { stoppedAt: new Date().toISOString() }) });
        },
        release: async () => { handedOff = false; await releaseLease(); if (server) server.close(); resolveEnd(); },
      });
    } catch (error) { state.status = 'failed'; process.exitCode = 1; ending = false; throw error; }
  }
  const tokenDigest = createHash('sha256').update((await fs.readFile(config.controlTokenFile, 'utf8')).trim()).digest();
  server = createServer({ allowHalfOpen: true }, socket => {
    socket.setEncoding('utf8'); socket.setTimeout(15000, () => socket.destroy()); socket.on('error', () => {}); let input = '', handled = false;
    socket.on('data', async bytes => {
      if (handled) return;
      input += bytes; if (input.length > 2048) { socket.destroy(); return; }
      if (!input.includes('\n')) return;
      handled = true;
      try {
        const request = JSON.parse(input), actual = createHash('sha256').update(typeof request.token === 'string' ? request.token : '').digest();
        if (!timingSafeEqual(actual, tokenDigest)) throw new Error('Invalid local control token.');
        if (request.action === 'stop') { socket.setTimeout(100000); await shutdown().catch(() => {}); } else if (request.action !== 'status') throw new Error('Unknown control action.');
        if (state.status === 'ready') try { assertOwnedRecordsLive(services, ownedServiceIsClosed, { complete: true }); } catch { await shutdown('failed').catch(() => {}); }
        socket.end(JSON.stringify(state));
      } catch { socket.end(JSON.stringify({ status: 'denied' })); }
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(pipePath(config), resolve); });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { void shutdown().catch(() => { process.exitCode = 1; }); });
  async function service(name, kind, argv, cwd, url, identity, serviceEnv = env, execArgv = []) {
    if (ending || state.status === 'stopped') throw new Error('Synthetic startup was stopped.');
    const owned = spawnOwnedService({ root: repoRoot, runId: config.buildRunId, name, kind, args: argv, cwd, env: serviceEnv, execArgv }), child = owned.child, record = { name, child, owned, output: '', url, identityExpected: identity, controlReady: false, identityReady: false }; services.push(record);
    child.stdout.on('data', bytes => { record.output += bytes; }); child.stderr.on('data', bytes => { record.output += bytes; });
    child.on('error', () => { record.failed = true; }); child.on('close', () => { record.failed = true; if (!ending && ['starting', 'ready'].includes(state.status)) void shutdown('failed').catch(() => { process.exitCode = 1; }); });
    let readyTimer;
    try { await Promise.race([owned.ready, new Promise((_, reject) => { readyTimer = setTimeout(() => reject(new Error(`${name} owned startup timed out; cleanup must be confirmed without forced termination.`)), 20000); })]); }
    finally { clearTimeout(readyTimer); }
    record.controlReady = true; assertOwnedRecordsLive(services, ownedServiceIsClosed);
    for (let attempt = 0; attempt < 100; attempt++) {
      if (ending || state.status !== 'starting') throw new Error('Synthetic startup was interrupted.');
      if (record.failed || child.exitCode !== null || child.signalCode !== null) throw new Error(`${name} failed to start.`);
      try {
        let actual;
        if (url) { const response = await fetch(url, { signal: AbortSignal.timeout(1500) }); if (!response.ok) throw new Error('Service is not ready.'); actual = await response.json(); }
        else actual = JSON.parse(await fs.readFile(path.join(sampleRoot, 'expiry-identity.json'), 'utf8'));
        assertServiceIdentity(actual, identity);
        if (child.exitCode !== null || child.signalCode !== null) throw new Error('Owned service ended during readiness.');
        if (ending || state.status !== 'starting') throw new Error('Synthetic startup lost ownership or was stopped.');
        assertOwnedRecordsLive(services, ownedServiceIsClosed);
        record.identityReady = true; state.services.push({ name, pid: child.pid, identity: actual }); return;
      } catch { /* A different service or stale build cannot establish readiness. */ }
      await sleep(300);
    }
    throw new Error(`${name} identity readiness timed out.`);
  }
  try {
    const releasePorts = await acquirePorts(); await releasePorts();
    const sample = await connectedClient(repoRoot, config.databaseUrl); try { await assertSampleDatabase(sample, config, repoRoot); await assertRecoveryStartAllowed(sample, config, repoRoot); } finally { await sample.end(); }
    const loader = pathToFileURL(path.join(repoRoot, 'apps/api/node_modules/tsx/dist/loader.mjs')).href, commonIdentity = { scope: SAMPLE_SCOPE, environmentId: config.environmentId, buildRunId: config.buildRunId, apiBase: config.apiUrl, sourceDigest: runtime.sourceDigest }, apiEnv = apiTypeScriptEnvironment(env, repoRoot);
    await service('sample-api', 'api', [], path.join(repoRoot, 'apps/api'), 'http://127.0.0.1:4102/api/health', { ok: true, app: 'zentra-api', paymentMode: 'test', databaseScope: SAMPLE_SCOPE, sampleEnvironmentId: config.environmentId, sampleBuildRunId: config.buildRunId, sourceDigest: runtime.sourceDigest }, apiEnv, ['--import', loader]);
    await service('sample-expiry', 'module', ['scripts/sample-preview-expiry.mjs', repoRoot], path.join(repoRoot, 'apps/api'), null, { app: 'zentra-sample-expiry', ...commonIdentity }, apiEnv, ['--import', loader]);
    await service('sample-store', 'vite-preview', ['--host', '127.0.0.1', '--port', '4174', '--strictPort', '--outDir', path.join('.synthetic-preview', config.buildRunId, 'store')], repoRoot, 'http://127.0.0.1:4174/__zentra_sample.json', { app: 'zentra-store', ...commonIdentity }, browser);
    await service('sample-console', 'next-start', ['--hostname', '127.0.0.1', '--port', '3002'], path.join(repoRoot, 'apps/console'), 'http://127.0.0.1:3002/api/sample-identity', { app: 'zentra-console', ...commonIdentity }, browser);
    await confirmOwnedReadiness(services, ownedServiceIsClosed, async record => {
      if (!record.url) return JSON.parse(await fs.readFile(path.join(sampleRoot, 'expiry-identity.json'), 'utf8'));
      const response = await fetch(record.url, { signal: AbortSignal.timeout(1500) });
      if (!response.ok) throw new Error('Owned synthetic service lost HTTP readiness.');
      return response.json();
    });
    verifyDigest((await sourceSnapshot()).digest, runtime.sourceDigest);
    assertOwnedRecordsLive(services, ownedServiceIsClosed, { complete: true });
    const readyState = { ...state, status: 'ready', startedAt: new Date().toISOString() };
    await privateWrite(path.join(sampleRoot, 'services.json'), readyState);
    if (ending || state.status !== 'starting') throw new Error('Synthetic startup was interrupted before ready handoff.');
    assertOwnedRecordsLive(services, ownedServiceIsClosed, { complete: true }); Object.assign(state, readyState);
    await ended;
  } catch {
    await shutdown('failed').catch(() => {}); process.exitCode = 1;
  }
}

try {
  if (command === 'provision') await provisionOwned();
  else if (command === 'recover-failed-empty') await recoverFailedEmpty();
  else if (command === 'start') await start();
  else if (command === 'supervise') await supervise();
  else if (command === 'status' || command === 'stop') {
    const config = await readConfig(repoRoot), state = await control(config, command);
    if (!['ready', 'starting', 'stopped'].includes(state.status)) throw new Error('Synthetic supervisor is not healthy.');
    console.log(JSON.stringify({ status: state.status, environmentId: state.environmentId, buildRunId: state.buildRunId, store: config.storeUrl + '/magaza', console: config.consoleUrl }, null, 2));
  } else throw new Error('Use provision, recover-failed-empty, start, status, or stop with --repo <existing repository>.');
} catch (error) {
  console.error(error instanceof Error && !/postgres(?:ql)?:|password|token=/i.test(error.message) ? error.message : 'Synthetic preview operation failed. Inspect private local evidence.'); process.exitCode = 1;
} finally { await releaseLease(); }
