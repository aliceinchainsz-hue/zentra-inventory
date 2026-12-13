import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { validateConfig, verifyDigest } from './sample-preview-guard.mjs';
import { assertFailedEmptyRecovery } from './sample-preview-database.mjs';
import { configurationDigests } from './sample-preview-finalization.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export async function readRecoveryInputs(config, repoRoot) {
  validateConfig(config, repoRoot);
  const expectedRoot = await fs.realpath(config.sampleRoot), buffers = {}, hashes = {};
  for (const [name, file] of Object.entries({ config: path.join(config.sampleRoot, 'config.json'), accounts: config.accountFile, setup: config.setupTokenFile, control: config.controlTokenFile, failure: path.join(config.sampleRoot, 'provision-failure.json'), seedLog: path.join(config.sampleRoot, 'sample-seed.log') })) {
    if ((await fs.lstat(file)).isSymbolicLink() || path.dirname(await fs.realpath(file)) !== expectedRoot) throw new Error('Recovery input files must remain inside the owned private directory.');
    buffers[name] = await fs.readFile(file); hashes[name] = sha(buffers[name]);
  }
  const current = JSON.parse(buffers.config.toString('utf8').replace(/^\uFEFF/, '')); validateConfig(current, repoRoot);
  if (JSON.stringify(current) !== JSON.stringify(config)) throw new Error('Private recovery configuration changed during validation.');
  const accounts = JSON.parse(buffers.accounts.toString('utf8'));
  if (JSON.stringify(Object.keys(accounts).sort()) !== JSON.stringify(['admin', 'operator'])) throw new Error('Recovery requires the original two synthetic account definitions.');
  for (const role of ['admin', 'operator']) {
    const account = accounts[role];
    if (!account || Object.keys(account).sort().join(',') !== 'email,name,password' || account.email !== `synthetic-${role}@zentra.local` || !account.name?.startsWith('TEST/SENTETİK') || !/^[0-9a-f]{64}$/i.test(account.password ?? '')) throw new Error('Recovery account definitions are invalid; no credentials were changed.');
  }
  for (const name of ['setup', 'control']) if (!/^[0-9a-f]{64}$/i.test(buffers[name].toString('utf8').trim())) throw new Error('Existing private recovery token is invalid.');
  const failure = JSON.parse(buffers.failure.toString('utf8').replace(/^\uFEFF/, ''));
  if (failure.status !== 'failed' || failure.databaseCreated !== true || failure.environmentId !== config.environmentId || !String(failure.failure).startsWith('sample-seed failed')) throw new Error('Recovery requires the matching failed seed receipt.');
  const log = buffers.seedLog.toString('utf8');
  if (!log.includes('TransformError') || !/auth\.ts/.test(log) || !/Parameter decorators only work when experimental decorators.*enabled/.test(log)) throw new Error('Recovery is limited to the recorded pre-business decorator transform failure.');
  if (await fs.access(path.join(config.sampleRoot, 'seed-manifest.json')).then(() => true, () => false)) throw new Error('A seed manifest file already exists; empty-failure recovery refused.');
  return { ...configurationDigests(config, hashes), hashes, failure };
}

export async function claimFailedEmptyRecovery(client, config, repoRoot, attemptId, inputs, sourceDigest, backupReceipt) {
  if (!uuid.test(attemptId)) throw new Error('Recovery attempt identity is invalid.');
  await client.query('BEGIN');
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('zentra-synthetic-preview-recovery-v1',0))");
    await client.query('SELECT singleton FROM zentra_synthetic_environment WHERE singleton=true FOR UPDATE');
    await assertFailedEmptyRecovery(client, config, repoRoot);
    const currentInputs = await readRecoveryInputs(config, repoRoot);
    verifyDigest(currentInputs.configDigest, inputs.configDigest);
    for (const name of ['failure', 'seedLog']) verifyDigest(currentInputs.hashes[name], inputs.hashes[name]);
    const claim = { scope: 'isolated-synthetic', environmentId: config.environmentId, attemptId, phase: 'claimed', configDigest: inputs.configDigest, resumeConfigDigest: inputs.resumeConfigDigest, sourceDigest, previousFailureHashes: { failure: inputs.hashes.failure, seedLog: inputs.hashes.seedLog }, normalBackup: { file: backupReceipt.file, sha256: backupReceipt.sha256 }, claimedAt: new Date().toISOString() };
    const inserted = await client.query("INSERT INTO system_state(key,value) VALUES('synthetic_recovery_v1',$1) ON CONFLICT(key) DO NOTHING RETURNING key", [JSON.stringify(claim)]);
    if (inserted.rowCount !== 1) throw new Error('The single permitted recovery has already been claimed.');
    await client.query('COMMIT'); return claim;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
}

export async function beginClaimedRecoverySeed(client, config, repoRoot, attemptId) {
  if (!uuid.test(attemptId)) throw new Error('Recovery attempt identity is invalid.');
  const inputs = await readRecoveryInputs(config, repoRoot);
  await client.query('BEGIN');
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('zentra-synthetic-preview-recovery-v1',0))");
    await client.query('SELECT singleton FROM zentra_synthetic_environment WHERE singleton=true FOR UPDATE');
    const owned = await assertFailedEmptyRecovery(client, config, repoRoot, { attemptId, configDigest: inputs.configDigest });
    verifyDigest(inputs.resumeConfigDigest, owned.recoveryClaim.resumeConfigDigest);
    for (const name of ['failure', 'seedLog']) verifyDigest(inputs.hashes[name], owned.recoveryClaim.previousFailureHashes?.[name]);
    const started = await client.query("UPDATE zentra_synthetic_environment SET seed_status='seeding',updated_at=now() WHERE singleton=true AND environment_id=$1 AND seed_status='failed' AND seed_manifest IS NULL RETURNING environment_id", [config.environmentId]);
    if (started.rowCount !== 1) throw new Error('Claimed recovery seed could not start.');
    await client.query("UPDATE system_state SET value=value||$1::jsonb WHERE key='synthetic_recovery_v1' AND value->>'attemptId'=$2", [JSON.stringify({ phase: 'seeding', startedAt: new Date().toISOString() }), attemptId]);
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
}
