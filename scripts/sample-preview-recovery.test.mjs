import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes, randomUUID } from 'node:crypto';
import { SAMPLE_DATABASE, SAMPLE_FORMAT, assertFailedEmptyMarker } from './sample-preview-guard.mjs';
import { assertFailedEmptyRecovery, migrationDigest } from './sample-preview-database.mjs';
import { readRecoveryInputs, claimFailedEmptyRecovery, beginClaimedRecoverySeed } from './sample-preview-recovery.mjs';

const businessTables = ['users', 'sessions', 'products', 'variants', 'inventory_balances', 'inventory_movements', 'sales', 'sale_lines', 'inventory_reservations', 'idempotency_records', 'sync_jobs', 'sync_attempts', 'sync_dispatches', 'integration_rate_events', 'integration_inbox', 'sync_checkpoints', 'channel_listings', 'channel_taxonomy_cache', 'stock_issues', 'audit_logs', 'external_orders', 'external_packages', 'external_order_lines', 'inventory_integrations', 'external_product_drafts', 'external_read_state', 'external_read_requests', 'integration_secret_vault', 'integration_secret_challenges', 'sale_operations', 'product_publication_reviews', 'inventory_variant_details', 'inventory_return_inspections', 'inventory_pick_events', 'integration_runtime_settings', 'managed_products', 'managed_channel_jobs', 'managed_channel_dispatches', 'managed_order_inbox', 'managed_order_lines', 'inventory_suppliers'];
const allTables = [...businessTables, 'schema_migrations', 'system_state', 'inventory_company', 'zentra_synthetic_environment'].sort();
const hex = () => randomBytes(32).toString('hex');
const sourceDigest = 'a1'.repeat(32);
const backupReceipt = { file: 'synthetic-test-backup.dump', sha256: 'b2'.repeat(32) };

async function withFixture(run) {
  const temporaryParent = path.resolve(tmpdir());
  const repoRoot = await fs.mkdtemp(path.join(temporaryParent, 'zentra-recovery-fixture-'));
  try {
    const sampleRoot = path.join(repoRoot, '.local', 'synthetic-preview');
    const migrationRoot = path.join(repoRoot, 'apps', 'api', 'migrations');
    await fs.mkdir(sampleRoot, { recursive: true });
    await fs.mkdir(migrationRoot, { recursive: true });
    const migrationFile = path.join(migrationRoot, '001-fixture.sql');
    await fs.writeFile(migrationFile, '-- inert test migration; never executed\nSELECT 1;\n');
    const database = new URL(`postgresql://127.0.0.1:54329/${SAMPLE_DATABASE}`);
    database.username = 'synthetic_recovery_fixture'; database.password = hex();
    const config = {
      format: SAMPLE_FORMAT, scope: 'isolated-synthetic', environmentId: randomUUID(), buildRunId: randomUUID(),
      databaseName: SAMPLE_DATABASE, databaseUrl: database.toString(), sampleRoot,
      setupTokenFile: path.join(sampleRoot, 'setup-token'), controlTokenFile: path.join(sampleRoot, 'control-token'),
      accountFile: path.join(sampleRoot, 'accounts.json'), apiUrl: 'http://localhost:4102/api',
      storeUrl: 'http://localhost:4174', consoleUrl: 'http://localhost:3002',
    };
    const accounts = Object.fromEntries(['admin', 'operator'].map(role => [role, {
      email: `synthetic-${role}@zentra.local`, name: `TEST/SENTET\u0130K ${role}`, password: hex(),
    }]));
    const failure = {
      status: 'failed', databaseCreated: true, environmentId: config.environmentId,
      failure: 'sample-seed failed; inspect its private local log.',
    };
    const failureFile = path.join(sampleRoot, 'provision-failure.json');
    const seedLog = path.join(sampleRoot, 'sample-seed.log');
    const configFile = path.join(sampleRoot, 'config.json');
    await Promise.all([
      fs.writeFile(configFile, JSON.stringify(config)), fs.writeFile(config.accountFile, JSON.stringify(accounts)),
      fs.writeFile(config.setupTokenFile, hex()), fs.writeFile(config.controlTokenFile, hex()),
      fs.writeFile(failureFile, JSON.stringify(failure)),
      fs.writeFile(seedLog, 'TransformError: apps/api/src/auth.ts:20:13 Parameter decorators only work when experimental decorators are enabled\n'),
    ]);
    const migrations = await migrationDigest(repoRoot);
    const marker = {
      format: SAMPLE_FORMAT, scope: 'isolated-synthetic', databaseName: SAMPLE_DATABASE,
      environmentId: config.environmentId, seedStatus: 'failed', migrationDigest: migrations.digest, seedManifest: null,
    };
    await run({ repoRoot, config, configFile, accounts, failure, failureFile, seedLog, migrationFile, migrations, marker });
  } finally {
    const resolved = path.resolve(repoRoot);
    assert.equal(path.dirname(resolved), temporaryParent, 'Cleanup must remain inside the temporary fixture parent');
    assert.ok(path.basename(resolved).startsWith('zentra-recovery-fixture-'));
    await fs.rm(resolved, { recursive: true, force: true });
  }
}

function fakeDatabase(fixture) {
  const db = {
    identity: { name: SAMPLE_DATABASE, host: '127.0.0.1', port: 54329 },
    marker: structuredClone(fixture.marker), tables: [...allTables],
    migrations: Object.entries(fixture.migrations.checksums).map(([name, checksum]) => ({ name, checksum })),
    counts: Object.fromEntries(businessTables.map(name => [name, 0])),
    company: [{ singleton: true, id: 'a7cb1858-1e5d-4a1d-a682-9d3f5d9cd3dd', slug: 'default-company', display_name: 'Default Company', account_kind: 'owner-free' }],
    state: [{ key: 'recovery_mode', value: false }, { key: 'worker_heartbeat', value: { fixture: true } }],
    trace: [], snapshot: null, insertConflict: false, seedUpdateMiss: false,
    async query(sql, parameters = []) {
      this.trace.push(sql);
      if (sql === 'BEGIN') {
        this.snapshot = structuredClone({ marker: this.marker, state: this.state }); return { rows: [] };
      }
      if (sql === 'COMMIT') { this.snapshot = null; return { rows: [] }; }
      if (sql === 'ROLLBACK') {
        if (this.snapshot) { this.marker = this.snapshot.marker; this.state = this.snapshot.state; }
        this.snapshot = null; return { rows: [] };
      }
      if (sql.startsWith('SELECT current_database()')) return { rows: [structuredClone(this.identity)] };
      if (sql.includes('pg_advisory_xact_lock') || sql.includes('FOR UPDATE')) return { rows: [] };
      if (sql.includes('to_regclass')) return { rows: [{ marker: this.marker ? 'zentra_synthetic_environment' : null }] };
      if (sql.startsWith('SELECT format,scope,')) return { rows: this.marker ? [structuredClone(this.marker)] : [] };
      if (sql.startsWith('SELECT name,checksum')) return { rows: structuredClone(this.migrations) };
      if (sql.startsWith('SELECT tablename')) return { rows: this.tables.map(tablename => ({ tablename })) };
      if (sql === 'SELECT singleton,id::text,slug,display_name,account_kind FROM inventory_company') return { rows: structuredClone(this.company) };
      const count = /^SELECT count\(\*\)::int AS count FROM "([a-z_]+)"$/.exec(sql);
      if (count) { assert.ok(Object.hasOwn(this.counts, count[1])); return { rows: [{ count: this.counts[count[1]] }] }; }
      if (sql === 'SELECT key,value FROM system_state ORDER BY key') return { rows: structuredClone(this.state) };
      if (sql.startsWith('INSERT INTO system_state')) {
        if (this.insertConflict || this.state.some(row => row.key === 'synthetic_recovery_v1')) return { rows: [], rowCount: 0 };
        this.state.push({ key: 'synthetic_recovery_v1', value: JSON.parse(parameters[0]) });
        return { rows: [{ key: 'synthetic_recovery_v1' }], rowCount: 1 };
      }
      if (sql.startsWith('UPDATE zentra_synthetic_environment')) {
        if (this.seedUpdateMiss || this.marker.seedStatus !== 'failed' || this.marker.seedManifest !== null || this.marker.environmentId !== parameters[0]) return { rows: [], rowCount: 0 };
        this.marker.seedStatus = 'seeding'; return { rows: [{ environment_id: parameters[0] }], rowCount: 1 };
      }
      if (sql.startsWith('UPDATE system_state SET value=value')) {
        const claim = this.state.find(row => row.key === 'synthetic_recovery_v1' && row.value?.attemptId === parameters[1]);
        if (!claim) return { rows: [], rowCount: 0 };
        Object.assign(claim.value, JSON.parse(parameters[0])); return { rows: [], rowCount: 1 };
      }
      throw new Error(`Unexpected fake database SQL: ${sql}`);
    },
  };
  return db;
}

test('empty-failure marker accepts only the exact owned failed marker with an explicit null manifest', async () => {
  await withFixture(async fixture => {
    assert.equal(assertFailedEmptyMarker(fixture.marker, fixture.config), fixture.marker);
    const changes = [
      { format: 2 }, { scope: 'ordinary' }, { databaseName: 'zentra' }, { environmentId: randomUUID() },
      ...['unseeded', 'seeding', 'ready', undefined].map(seedStatus => ({ seedStatus })),
      { seedManifest: {} }, { seedManifest: undefined },
    ];
    for (const change of changes) assert.throws(() => assertFailedEmptyMarker({ ...fixture.marker, ...change }, fixture.config), /exact owned failed/);
    for (const missing of [null, undefined]) assert.throws(() => assertFailedEmptyMarker(missing, fixture.config), /exact owned failed/);
  });
});

test('recovery checks actual connection identity before any marker or business query', async () => {
  await withFixture(async fixture => {
    for (const change of [{ name: 'zentra' }, { host: '127.0.0.2' }, { host: '::1' }, { host: '192.0.2.1' }, { port: 5432 }]) {
      const db = fakeDatabase(fixture); Object.assign(db.identity, change);
      await assert.rejects(assertFailedEmptyRecovery(db, fixture.config, fixture.repoRoot), /exact isolated synthetic target/);
      assert.equal(db.trace.length, 1); assert.match(db.trace[0], /host\(inet_server_addr\(\)\)/);
    }
    const db = fakeDatabase(fixture);
    assert.deepEqual(await assertFailedEmptyRecovery(db, fixture.config, fixture.repoRoot), fixture.marker);
    assert.equal(db.trace.filter(sql => sql.startsWith('SELECT count(*)')).length, 41);
  });
});

test('every nonempty business table independently blocks recovery', async () => {
  await withFixture(async fixture => {
    for (const table of businessTables) {
      const db = fakeDatabase(fixture); db.counts[table] = 1;
      await assert.rejects(assertFailedEmptyRecovery(db, fixture.config, fixture.repoRoot), /verified empty business dataset/, table);
      assert.ok(db.trace.every(sql => !/^(INSERT|UPDATE|DELETE|DROP|TRUNCATE)\b/.test(sql)));
    }
  });
});

test('immutable company metadata must exist once and match every migrated owner field before recovery', async () => {
  await withFixture(async fixture => {
    const original = fakeDatabase(fixture).company[0];
    const invalid = [[], [original, original], ...[
      { singleton: false }, { id: randomUUID() }, { slug: 'other' }, { display_name: 'Other' }, { account_kind: 'other' },
    ].map(change => [{ ...original, ...change }])];
    for (const company of invalid) {
      const db = fakeDatabase(fixture); db.company = company;
      await assert.rejects(assertFailedEmptyRecovery(db, fixture.config, fixture.repoRoot), /immutable migrated owner/);
      assert.ok(db.trace.every(sql => !/^(INSERT|UPDATE|DELETE|DROP|TRUNCATE)\b/.test(sql)));
    }
  });
});

test('missing marker, partial or unknown schema, and changed migrations refuse recovery', async () => {
  await withFixture(async fixture => {
    const missing = fakeDatabase(fixture); missing.marker = null;
    await assert.rejects(assertFailedEmptyRecovery(missing, fixture.config, fixture.repoRoot), /exact owned failed/);
    for (const table of allTables) {
      const db = fakeDatabase(fixture); db.tables = db.tables.filter(name => name !== table);
      await assert.rejects(assertFailedEmptyRecovery(db, fixture.config, fixture.repoRoot), /exact migrated application table set/, table);
    }
    const extra = fakeDatabase(fixture); extra.tables.push('unexpected_table');
    await assert.rejects(assertFailedEmptyRecovery(extra, fixture.config, fixture.repoRoot), /exact migrated application table set/);
    const wrongChecksum = fakeDatabase(fixture); wrongChecksum.migrations[0].checksum = '0'.repeat(64);
    await assert.rejects(assertFailedEmptyRecovery(wrongChecksum, fixture.config, fixture.repoRoot), /SHA256 integrity/);
    const missingMigration = fakeDatabase(fixture); missingMigration.migrations = [];
    await assert.rejects(assertFailedEmptyRecovery(missingMigration, fixture.config, fixture.repoRoot), /migration set is incomplete/);
    const changedFile = fakeDatabase(fixture);
    await fs.appendFile(fixture.migrationFile, '-- changed source fixture\n');
    await assert.rejects(assertFailedEmptyRecovery(changedFile, fixture.config, fixture.repoRoot), /SHA256 integrity/);
  });
});

test('ordinary recovery mode, unknown state, and any prior claim block another recovery', async () => {
  await withFixture(async fixture => {
    for (const value of [true, null, 'false']) {
      const db = fakeDatabase(fixture); db.state[0].value = value;
      await assert.rejects(assertFailedEmptyRecovery(db, fixture.config, fixture.repoRoot), /metadata is unknown/);
    }
    const absentMode = fakeDatabase(fixture); absentMode.state.shift();
    await assert.rejects(assertFailedEmptyRecovery(absentMode, fixture.config, fixture.repoRoot), /metadata is unknown/);
    const unknown = fakeDatabase(fixture); unknown.state.push({ key: 'unknown_metadata', value: false });
    await assert.rejects(assertFailedEmptyRecovery(unknown, fixture.config, fixture.repoRoot), /metadata is unknown/);
    for (const value of [null, false, {}, { phase: 'failed' }, { phase: 'claimed' }]) {
      const db = fakeDatabase(fixture); db.state.push({ key: 'synthetic_recovery_v1', value });
      await assert.rejects(assertFailedEmptyRecovery(db, fixture.config, fixture.repoRoot), /already claimed/);
    }
  });
});

test('claimed seed requires the same attempt, environment, configuration digest, and claimed phase', async () => {
  await withFixture(async fixture => {
    const attemptId = randomUUID(), configDigest = hex();
    const claim = { scope: 'isolated-synthetic', sourceDigest, attemptId, configDigest, environmentId: fixture.config.environmentId, phase: 'claimed' };
    const options = { attemptId, configDigest };
    const valid = fakeDatabase(fixture); valid.state.push({ key: 'synthetic_recovery_v1', value: claim });
    const owned = await assertFailedEmptyRecovery(valid, fixture.config, fixture.repoRoot, options);
    assert.deepEqual(owned.recoveryClaim, claim);
    for (const change of [{ scope: 'ordinary' }, { scope: undefined }, { sourceDigest: 'invalid' }, { sourceDigest: undefined }, { attemptId: randomUUID() }, { environmentId: randomUUID() }, { configDigest: hex() }, { phase: 'seeding' }, { phase: 'failed' }]) {
      const db = fakeDatabase(fixture); db.state.push({ key: 'synthetic_recovery_v1', value: { ...claim, ...change } });
      await assert.rejects(assertFailedEmptyRecovery(db, fixture.config, fixture.repoRoot, options), /single claimed attempt/);
    }
    await assert.rejects(assertFailedEmptyRecovery(fakeDatabase(fixture), fixture.config, fixture.repoRoot, options), /single claimed attempt/);
  });
});

test('private recovery inputs require the exact failure receipt, decorator failure log, and absent manifest', async () => {
  await withFixture(async fixture => {
    const inputs = await readRecoveryInputs(fixture.config, fixture.repoRoot);
    assert.match(inputs.configDigest, /^[0-9a-f]{64}$/);
    assert.deepEqual(Object.keys(inputs.hashes).sort(), ['accounts', 'config', 'control', 'failure', 'seedLog', 'setup']);
    for (const change of [{ status: 'ready' }, { databaseCreated: false }, { environmentId: randomUUID() }, { failure: 'other seed failure' }]) {
      await fs.writeFile(fixture.failureFile, JSON.stringify({ ...fixture.failure, ...change }));
      await assert.rejects(readRecoveryInputs(fixture.config, fixture.repoRoot), /matching failed seed receipt/);
    }
    await fs.writeFile(fixture.failureFile, JSON.stringify(fixture.failure));
    for (const log of ['ordinary seed failure', 'TransformError: auth.ts database refused', 'TransformError: other.ts Parameter decorators only work when experimental decorators are enabled']) {
      await fs.writeFile(fixture.seedLog, log);
      await assert.rejects(readRecoveryInputs(fixture.config, fixture.repoRoot), /recorded pre-business decorator transform failure/);
    }
    await fs.writeFile(fixture.seedLog, 'TransformError: auth.ts Parameter decorators only work when experimental decorators are enabled');
    await fs.writeFile(path.join(fixture.config.sampleRoot, 'seed-manifest.json'), '{}');
    await assert.rejects(readRecoveryInputs(fixture.config, fixture.repoRoot), /seed manifest file already exists/);
  });
});

test('malformed accounts and tokens cannot be regenerated by recovery input validation', async () => {
  await withFixture(async fixture => {
    for (const accounts of [
      { admin: fixture.accounts.admin },
      { ...fixture.accounts, admin: { ...fixture.accounts.admin, email: 'ordinary@example.invalid' } },
      { ...fixture.accounts, admin: { ...fixture.accounts.admin, name: 'Ordinary Admin' } },
      { ...fixture.accounts, operator: { ...fixture.accounts.operator, password: 'invalid' } },
      { ...fixture.accounts, operator: { ...fixture.accounts.operator, additional: true } },
    ]) {
      await fs.writeFile(fixture.config.accountFile, JSON.stringify(accounts));
      await assert.rejects(readRecoveryInputs(fixture.config, fixture.repoRoot), /account definitions/);
      assert.equal(await fs.readFile(fixture.config.accountFile, 'utf8'), JSON.stringify(accounts));
    }
    await fs.writeFile(fixture.config.accountFile, JSON.stringify(fixture.accounts));
    for (const file of [fixture.config.setupTokenFile, fixture.config.controlTokenFile]) {
      const original = await fs.readFile(file, 'utf8'); await fs.writeFile(file, 'invalid');
      await assert.rejects(readRecoveryInputs(fixture.config, fixture.repoRoot), /token is invalid/);
      assert.equal(await fs.readFile(file, 'utf8'), 'invalid'); await fs.writeFile(file, original);
    }
  });
});

test('changed configuration or credential files between validation and claim cause rollback before insertion', async () => {
  await withFixture(async fixture => {
    const files = [fixture.configFile, fixture.config.accountFile, fixture.config.setupTokenFile, fixture.config.controlTokenFile];
    for (const file of files) {
      const original = await fs.readFile(file, 'utf8');
      const inputs = await readRecoveryInputs(fixture.config, fixture.repoRoot);
      const changed = file === fixture.configFile ? JSON.stringify({ ...fixture.config, buildRunId: randomUUID() })
        : file === fixture.config.accountFile ? JSON.stringify({ ...fixture.accounts, admin: { ...fixture.accounts.admin, password: hex() } }) : hex();
      await fs.writeFile(file, changed);
      const db = fakeDatabase(fixture);
      await assert.rejects(claimFailedEmptyRecovery(db, fixture.config, fixture.repoRoot, randomUUID(), inputs, sourceDigest, backupReceipt), /configuration changed|SHA256 integrity/);
      assert.equal(db.trace.at(-1), 'ROLLBACK'); assert.ok(db.trace.every(sql => !sql.startsWith('INSERT')));
      assert.equal(db.marker.seedStatus, 'failed'); assert.equal(await fs.readFile(file, 'utf8'), changed);
      await fs.writeFile(file, original);
    }
  });
});

test('a single claim preserves failed state, and claimed seeding moves directly from failed to seeding once', async () => {
  await withFixture(async fixture => {
    const inputs = await readRecoveryInputs(fixture.config, fixture.repoRoot), db = fakeDatabase(fixture), attemptId = randomUUID();
    const claim = await claimFailedEmptyRecovery(db, fixture.config, fixture.repoRoot, attemptId, inputs, sourceDigest, backupReceipt);
    assert.equal(claim.phase, 'claimed'); assert.equal(claim.configDigest, inputs.configDigest);
    assert.deepEqual(claim.previousFailureHashes, { failure: inputs.hashes.failure, seedLog: inputs.hashes.seedLog });
    assert.deepEqual(claim.normalBackup, backupReceipt); assert.equal(db.marker.seedStatus, 'failed');
    await assert.rejects(claimFailedEmptyRecovery(db, fixture.config, fixture.repoRoot, randomUUID(), inputs, sourceDigest, backupReceipt), /already claimed/);
    assert.equal(db.trace.filter(sql => sql.startsWith('INSERT')).length, 1);
    await beginClaimedRecoverySeed(db, fixture.config, fixture.repoRoot, attemptId);
    assert.equal(db.marker.seedStatus, 'seeding');
    assert.equal(db.state.find(row => row.key === 'synthetic_recovery_v1').value.phase, 'seeding');
    const markerWrites = db.trace.filter(sql => sql.startsWith('UPDATE zentra_synthetic_environment'));
    assert.equal(markerWrites.length, 1); assert.match(markerWrites[0], /SET seed_status='seeding'.*seed_status='failed'.*seed_manifest IS NULL/);
    assert.ok(db.trace.every(sql => !/unseeded|\bDROP\b|\bTRUNCATE\b/i.test(sql)));
    await assert.rejects(beginClaimedRecoverySeed(db, fixture.config, fixture.repoRoot, attemptId), /exact owned failed/);
    assert.equal(db.trace.filter(sql => sql.startsWith('UPDATE zentra_synthetic_environment')).length, 1);
  });
});

test('changed original failure receipt or seed log between validation and claim rolls back without insertion', async () => {
  await withFixture(async fixture => {
    for (const file of [fixture.failureFile, fixture.seedLog]) {
      const original = await fs.readFile(file, 'utf8');
      const inputs = await readRecoveryInputs(fixture.config, fixture.repoRoot);
      const changed = file === fixture.failureFile ? JSON.stringify({ ...fixture.failure, testEvidenceRevision: 1 }) : original + 'Fixture evidence revision\n';
      await fs.writeFile(file, changed);
      const db = fakeDatabase(fixture);
      await assert.rejects(claimFailedEmptyRecovery(db, fixture.config, fixture.repoRoot, randomUUID(), inputs, sourceDigest, backupReceipt), /SHA256 integrity/);
      assert.equal(db.trace.at(-1), 'ROLLBACK'); assert.ok(db.trace.every(sql => !sql.startsWith('INSERT')));
      assert.equal(db.marker.seedStatus, 'failed'); assert.equal(await fs.readFile(file, 'utf8'), changed);
      await fs.writeFile(file, original);
    }
  });
});

test('changed original failure receipt or seed log after claim prevents seeding against persisted evidence hashes', async () => {
  await withFixture(async fixture => {
    for (const file of [fixture.failureFile, fixture.seedLog]) {
      const original = await fs.readFile(file, 'utf8');
      const inputs = await readRecoveryInputs(fixture.config, fixture.repoRoot), db = fakeDatabase(fixture), attemptId = randomUUID();
      const claim = await claimFailedEmptyRecovery(db, fixture.config, fixture.repoRoot, attemptId, inputs, sourceDigest, backupReceipt);
      const changed = file === fixture.failureFile ? JSON.stringify({ ...fixture.failure, testEvidenceRevision: 2 }) : original + 'Second fixture evidence revision\n';
      await fs.writeFile(file, changed);
      await assert.rejects(beginClaimedRecoverySeed(db, fixture.config, fixture.repoRoot, attemptId), /SHA256 integrity/);
      assert.equal(db.trace.at(-1), 'ROLLBACK'); assert.ok(db.trace.every(sql => !sql.startsWith('UPDATE')));
      assert.equal(db.marker.seedStatus, 'failed');
      const persistedClaim = db.state.find(row => row.key === 'synthetic_recovery_v1').value;
      assert.equal(persistedClaim.phase, 'claimed'); assert.deepEqual(persistedClaim.previousFailureHashes, claim.previousFailureHashes);
      assert.equal(await fs.readFile(file, 'utf8'), changed); await fs.writeFile(file, original);
    }
  });
});

test('credential changes after a claim prevent seed start without resetting marker or claim', async () => {
  await withFixture(async fixture => {
    const inputs = await readRecoveryInputs(fixture.config, fixture.repoRoot), db = fakeDatabase(fixture), attemptId = randomUUID();
    await claimFailedEmptyRecovery(db, fixture.config, fixture.repoRoot, attemptId, inputs, sourceDigest, backupReceipt);
    await fs.writeFile(fixture.config.controlTokenFile, hex());
    await assert.rejects(beginClaimedRecoverySeed(db, fixture.config, fixture.repoRoot, attemptId), /single claimed attempt/);
    assert.equal(db.marker.seedStatus, 'failed');
    assert.equal(db.state.find(row => row.key === 'synthetic_recovery_v1').value.phase, 'claimed');
    assert.equal(db.trace.at(-1), 'ROLLBACK'); assert.ok(db.trace.every(sql => !sql.startsWith('UPDATE')));
  });
});

test('claim conflicts and failed conditional seed transitions roll back; invalid attempt starts no SQL', async () => {
  await withFixture(async fixture => {
    const inputs = await readRecoveryInputs(fixture.config, fixture.repoRoot), invalid = fakeDatabase(fixture);
    await assert.rejects(claimFailedEmptyRecovery(invalid, fixture.config, fixture.repoRoot, 'invalid', inputs, sourceDigest, backupReceipt), /attempt identity is invalid/);
    assert.equal(invalid.trace.length, 0);
    for (const attemptId of ['invalid', '', null, undefined]) {
      const invalidSeed = fakeDatabase(fixture);
      await assert.rejects(beginClaimedRecoverySeed(invalidSeed, fixture.config, fixture.repoRoot, attemptId), /attempt identity is invalid/);
      assert.equal(invalidSeed.trace.length, 0);
    }
    const conflict = fakeDatabase(fixture); conflict.insertConflict = true;
    await assert.rejects(claimFailedEmptyRecovery(conflict, fixture.config, fixture.repoRoot, randomUUID(), inputs, sourceDigest, backupReceipt), /already been claimed/);
    assert.equal(conflict.trace.at(-1), 'ROLLBACK'); assert.equal(conflict.marker.seedStatus, 'failed');
    const db = fakeDatabase(fixture), attemptId = randomUUID();
    await claimFailedEmptyRecovery(db, fixture.config, fixture.repoRoot, attemptId, inputs, sourceDigest, backupReceipt);
    db.seedUpdateMiss = true;
    await assert.rejects(beginClaimedRecoverySeed(db, fixture.config, fixture.repoRoot, attemptId), /could not start/);
    assert.equal(db.trace.at(-1), 'ROLLBACK'); assert.equal(db.marker.seedStatus, 'failed');
    assert.equal(db.state.find(row => row.key === 'synthetic_recovery_v1').value.phase, 'claimed');
  });
});
