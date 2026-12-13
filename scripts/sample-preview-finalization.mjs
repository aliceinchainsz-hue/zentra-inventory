import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { SAMPLE_DATABASE, validateConfig, verifyDigest } from './sample-preview-guard.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function configurationDigests(config, hashes) {
  const stableConfig = Object.fromEntries(Object.keys(config).filter(key => key !== 'buildRunId').sort().map(key => [key, config[key]]));
  return {
    configDigest: sha(JSON.stringify({ config: hashes.config, accounts: hashes.accounts, setup: hashes.setup, control: hashes.control })),
    resumeConfigDigest: sha(JSON.stringify({ config: sha(JSON.stringify(stableConfig)), accounts: hashes.accounts, setup: hashes.setup, control: hashes.control })),
  };
}

export async function readConfigurationDigests(config, repoRoot) {
  validateConfig(config, repoRoot); const directory = await fs.realpath(config.sampleRoot), hashes = {};
  for (const [key, file] of Object.entries({ config: path.join(config.sampleRoot, 'config.json'), accounts: config.accountFile, setup: config.setupTokenFile, control: config.controlTokenFile })) {
    if ((await fs.lstat(file)).isSymbolicLink() || path.dirname(await fs.realpath(file)) !== directory) throw new Error('Private sample configuration path is invalid.');
    const bytes = await fs.readFile(file); hashes[key] = sha(bytes);
    if (key === 'config') {
      const saved = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); validateConfig(saved, repoRoot);
      if (JSON.stringify(saved) !== JSON.stringify(config)) throw new Error('Private sample configuration changed during start validation.');
    }
  }
  return configurationDigests(config, hashes);
}

export function assertFinalRecoveryResult(claim, result, config) {
  if (!claim || claim.scope !== 'isolated-synthetic' || claim.environmentId !== config.environmentId || !uuid.test(claim.attemptId ?? '') || !result || result.status !== 'passed' || result.attemptId !== claim.attemptId || result.environmentId !== config.environmentId) throw new Error('Sample start requires the exact successful recovery receipt.');
  for (const key of ['configDigest', 'resumeConfigDigest', 'sourceDigest']) verifyDigest(result[key], claim[key]);
  for (const key of ['failure', 'seedLog']) verifyDigest(result.originalFailureHashes?.[key], claim.previousFailureHashes?.[key]);
  if (JSON.stringify(result.normalBefore) !== JSON.stringify(result.normalAfter) || !result.normalBefore || !result.normalAfter || result.verifiedNormalBackup?.file !== claim.normalBackup?.file) throw new Error('Recovery normal-database verification receipt is incomplete or mismatched.');
  verifyDigest(result.verifiedNormalBackup?.sha256, claim.normalBackup?.sha256);
}

export async function markRecoveryFinalized(client, config, repoRoot, attemptId, result) {
  validateConfig(config, repoRoot);
  if (!uuid.test(attemptId ?? '')) throw new Error('Recovery finalization attempt is invalid.');
  const active = (await client.query('SELECT current_database() AS name,host(inet_server_addr()) AS host,inet_server_port() AS port')).rows[0];
  if (active?.name !== SAMPLE_DATABASE || active.host !== '127.0.0.1' || active.port !== 54329) throw new Error('Recovery finalization connection is not the exact synthetic target.');
  await client.query('BEGIN');
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('zentra-synthetic-preview-recovery-v1',0))");
    const marker = (await client.query('SELECT environment_id AS "environmentId",seed_status AS "seedStatus",seed_manifest AS "seedManifest" FROM zentra_synthetic_environment WHERE singleton=true FOR UPDATE')).rows;
    const claims = (await client.query("SELECT value FROM system_state WHERE key='synthetic_recovery_v1' FOR UPDATE")).rows;
    const claim = claims[0]?.value;
    if (marker.length !== 1 || marker[0].environmentId !== config.environmentId || marker[0].seedStatus !== 'ready' || !marker[0].seedManifest || claims.length !== 1 || claim.phase !== 'seeding' || claim.attemptId !== attemptId) throw new Error('Recovery finalization requires the matching completed seed and pending single attempt.');
    assertFinalRecoveryResult(claim, result, config);
    const updated = await client.query("UPDATE system_state SET value=value||$1::jsonb WHERE key='synthetic_recovery_v1' AND value->>'attemptId'=$2 AND value->>'phase'='seeding' RETURNING key", [JSON.stringify({ phase: 'ready', finalizedAt: new Date().toISOString() }), attemptId]);
    if (updated.rowCount !== 1) throw new Error('Single recovery finalization could not commit.');
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
}

export async function assertRecoveryStartAllowed(client, config, repoRoot) {
  validateConfig(config, repoRoot);
  const active = (await client.query('SELECT current_database() AS name,host(inet_server_addr()) AS host,inet_server_port() AS port')).rows[0];
  if (active?.name !== SAMPLE_DATABASE || active.host !== '127.0.0.1' || active.port !== 54329) throw new Error('Recovery start validation connection is not the exact synthetic target.');
  const claims = (await client.query("SELECT value FROM system_state WHERE key='synthetic_recovery_v1'")).rows;
  if (!claims.length) return; // A directly provisioned sample has no failed-empty recovery claim.
  const claim = claims[0]?.value;
  if (claims.length !== 1 || claim?.phase !== 'ready' || !uuid.test(claim?.attemptId ?? '') || claim.environmentId !== config.environmentId) throw new Error('Recovery remains incomplete or failed; sample start is blocked.');
  const directory = path.join(config.sampleRoot, 'recovery-evidence', claim.attemptId), file = path.join(directory, 'result.json');
  if ((await fs.lstat(directory)).isSymbolicLink() || path.dirname(await fs.realpath(directory)) !== path.join(await fs.realpath(config.sampleRoot), 'recovery-evidence') || (await fs.lstat(file)).isSymbolicLink() || path.dirname(await fs.realpath(file)) !== await fs.realpath(directory)) throw new Error('Recovery result must stay inside its exact private attempt directory.');
  const result = JSON.parse(await fs.readFile(file, 'utf8')); assertFinalRecoveryResult(claim, result, config);
  verifyDigest((await readConfigurationDigests(config, repoRoot)).resumeConfigDigest, claim.resumeConfigDigest);
  for (const [key, name] of Object.entries({ failure: 'provision-failure.json', seedLog: 'sample-seed.log' })) verifyDigest(sha(await fs.readFile(path.join(config.sampleRoot, name))), claim.previousFailureHashes[key]);
}
