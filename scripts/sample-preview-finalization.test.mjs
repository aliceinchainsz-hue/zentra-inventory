import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { configurationDigests, assertRecoveryStartAllowed, markRecoveryFinalized } from './sample-preview-finalization.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const hex = () => randomBytes(32).toString('hex');
async function withFixture(run) {
  const repoRoot = await fs.mkdtemp(path.join(tmpdir(), 'zentra-finalization-fixture-'));
  try {
    const sampleRoot = path.join(repoRoot, '.local/synthetic-preview'), attemptId = randomUUID();
    const config = { format: 1, scope: 'isolated-synthetic', environmentId: randomUUID(), buildRunId: randomUUID(), databaseName: 'zentra_synthetic_preview_v1', databaseUrl: `postgresql://fixture:unused@127.0.0.1:54329/zentra_synthetic_preview_v1`, sampleRoot, accountFile: path.join(sampleRoot, 'accounts.json'), setupTokenFile: path.join(sampleRoot, 'setup-token'), controlTokenFile: path.join(sampleRoot, 'control-token'), storeUrl: 'http://localhost:4174', consoleUrl: 'http://localhost:3002', apiUrl: 'http://localhost:4102/api' };
    const directory = path.join(sampleRoot, 'recovery-evidence', attemptId); await fs.mkdir(directory, { recursive: true });
    const values = { config: JSON.stringify(config), accounts: JSON.stringify({ inertFixture: true }), setup: hex(), control: hex(), failure: JSON.stringify({ status: 'failed' }), seedLog: 'inert original failure log' };
    for (const [key, file] of Object.entries({ config: 'config.json', accounts: 'accounts.json', setup: 'setup-token', control: 'control-token', failure: 'provision-failure.json', seedLog: 'sample-seed.log' })) await fs.writeFile(path.join(sampleRoot, file), values[key]);
    const digests = configurationDigests(config, Object.fromEntries(Object.entries(values).map(([key, value]) => [key, sha(value)])));
    const claim = { scope: 'isolated-synthetic', environmentId: config.environmentId, attemptId, phase: 'seeding', ...digests, sourceDigest: hex(), previousFailureHashes: { failure: sha(values.failure), seedLog: sha(values.seedLog) }, normalBackup: { file: 'owned-normal-guard.dump', sha256: hex() } };
    const result = { status: 'passed', attemptId, environmentId: config.environmentId, ...digests, sourceDigest: claim.sourceDigest, originalFailureHashes: { ...claim.previousFailureHashes }, normalBefore: { users: { count: 0, digest: 'inert-normal-digest' } }, normalAfter: { users: { count: 0, digest: 'inert-normal-digest' } }, verifiedNormalBackup: { ...claim.normalBackup } };
    const fixture = { repoRoot, config, claim, result, file: path.join(directory, 'result.json'), trace: [], activeDatabase: config.databaseName };
    fixture.client = { async query(sql, args) {
      fixture.trace.push(sql);
      if (sql.startsWith('SELECT current_database()')) return { rows: [{ name: fixture.activeDatabase, host: '127.0.0.1', port: 54329 }] };
      if (sql.startsWith('SELECT environment_id')) return { rows: [{ environmentId: config.environmentId, seedStatus: 'ready', seedManifest: { completeFixture: true } }] };
      if (sql.startsWith('SELECT value FROM system_state')) return { rows: fixture.claim ? [{ value: fixture.claim }] : [] };
      if (sql.startsWith('UPDATE system_state')) { Object.assign(fixture.claim, JSON.parse(args[0])); return { rowCount: 1 }; }
      return { rows: [], rowCount: 0 };
    } };
    await run(fixture);
  } finally {
    assert.equal(path.dirname(repoRoot), path.resolve(tmpdir())); assert.ok(path.basename(repoRoot).startsWith('zentra-finalization-fixture-')); await fs.rm(repoRoot, { recursive: true, force: true });
  }
}

test('post-seed normal or configuration verification failure never finalizes ready or permits START', async () => {
  await withFixture(async fixture => {
    for (const changed of [{ ...fixture.result, normalAfter: { users: { count: 1, digest: 'changed' } } }, { ...fixture.result, configDigest: hex() }, { ...fixture.result, sourceDigest: hex() }]) {
      await assert.rejects(markRecoveryFinalized(fixture.client, fixture.config, fixture.repoRoot, fixture.claim.attemptId, changed), /verification receipt|SHA256/);
      assert.equal(fixture.claim.phase, 'seeding'); assert.equal(fixture.trace.at(-1), 'ROLLBACK');
      assert.ok(fixture.trace.every(sql => !sql.startsWith('UPDATE')));
      await assert.rejects(assertRecoveryStartAllowed(fixture.client, fixture.config, fixture.repoRoot), /incomplete or failed/);
    }
  });
});

test('ready seed and finalized claim still require a matching passed receipt', async () => {
  await withFixture(async fixture => {
    await markRecoveryFinalized(fixture.client, fixture.config, fixture.repoRoot, fixture.claim.attemptId, fixture.result);
    assert.equal(fixture.claim.phase, 'ready');
    await assert.rejects(assertRecoveryStartAllowed(fixture.client, fixture.config, fixture.repoRoot), { code: 'ENOENT' });
    for (const result of [{ ...fixture.result, status: 'failed' }, { ...fixture.result, attemptId: randomUUID() }, { ...fixture.result, environmentId: randomUUID() }, { ...fixture.result, sourceDigest: hex() }, { ...fixture.result, originalFailureHashes: { ...fixture.result.originalFailureHashes, seedLog: hex() } }]) {
      await fs.writeFile(fixture.file, JSON.stringify(result));
      await assert.rejects(assertRecoveryStartAllowed(fixture.client, fixture.config, fixture.repoRoot), /successful recovery receipt|SHA256/);
    }
    await fs.writeFile(fixture.file, JSON.stringify(fixture.result)); await assertRecoveryStartAllowed(fixture.client, fixture.config, fixture.repoRoot);
  });
});

test('only build UUID may rotate while all stable configuration and credentials remain verified', async () => {
  await withFixture(async fixture => {
    fixture.claim.phase = 'ready'; await fs.writeFile(fixture.file, JSON.stringify(fixture.result));
    fixture.config.buildRunId = randomUUID(); await fs.writeFile(path.join(fixture.config.sampleRoot, 'config.json'), JSON.stringify(fixture.config));
    await assertRecoveryStartAllowed(fixture.client, fixture.config, fixture.repoRoot);
    const accountFile = fixture.config.accountFile, original = await fs.readFile(accountFile); await fs.writeFile(accountFile, 'changed private accounts');
    await assert.rejects(assertRecoveryStartAllowed(fixture.client, fixture.config, fixture.repoRoot), /SHA256/); await fs.writeFile(accountFile, original);
    fixture.config.databaseUrl = 'postgresql://changed-user:unused@127.0.0.1:54329/zentra_synthetic_preview_v1'; await fs.writeFile(path.join(fixture.config.sampleRoot, 'config.json'), JSON.stringify(fixture.config));
    await assert.rejects(assertRecoveryStartAllowed(fixture.client, fixture.config, fixture.repoRoot), /SHA256/);
  });
});

test('historical recovery source consistency permits later source changes with a fresh owned build', async () => {
  await withFixture(async fixture => {
    fixture.claim.phase = 'ready'; await fs.writeFile(fixture.file, JSON.stringify(fixture.result));
    await fs.writeFile(path.join(fixture.repoRoot, 'later-ui-fixture.ts'), '// later legitimate source edit; build owns its own fresh source freeze\n');
    await assertRecoveryStartAllowed(fixture.client, fixture.config, fixture.repoRoot);
    assert.equal(fixture.result.sourceDigest, fixture.claim.sourceDigest);
  });
});

test('finalization refuses an ordinary active database before any transaction or write', async () => {
  await withFixture(async fixture => {
    fixture.activeDatabase = 'zentra';
    await assert.rejects(markRecoveryFinalized(fixture.client, fixture.config, fixture.repoRoot, fixture.claim.attemptId, fixture.result), /exact synthetic target/);
    assert.equal(fixture.trace.length, 1); assert.ok(fixture.trace[0].startsWith('SELECT current_database()'));
    fixture.trace.length = 0;
    await assert.rejects(assertRecoveryStartAllowed(fixture.client, fixture.config, fixture.repoRoot), /exact synthetic target/);
    assert.equal(fixture.trace.length, 1);
  });
});

test('a directly provisioned sample without a recovery claim does not require recovery receipts', async () => {
  await withFixture(async fixture => { fixture.claim = null; await assertRecoveryStartAllowed(fixture.client, fixture.config, fixture.repoRoot); });
});
