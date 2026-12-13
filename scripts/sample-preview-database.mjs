import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { SAMPLE_DATABASE, assertMarker, assertEmptySeedTarget, assertFailedEmptyMarker, validateConfig, validateDatabaseTarget, verifyDigest } from './sample-preview-guard.mjs';

export const businessTables = Object.freeze(['users', 'sessions', 'products', 'variants', 'inventory_balances', 'inventory_movements', 'sales', 'sale_lines', 'inventory_reservations', 'idempotency_records', 'sync_jobs', 'sync_attempts', 'sync_dispatches', 'integration_rate_events', 'integration_inbox', 'sync_checkpoints', 'channel_listings', 'channel_taxonomy_cache', 'stock_issues', 'audit_logs', 'external_orders', 'external_packages', 'external_order_lines', 'inventory_integrations', 'external_product_drafts', 'external_read_state', 'external_read_requests', 'integration_secret_vault', 'integration_secret_challenges', 'sale_operations', 'product_publication_reviews', 'inventory_variant_details', 'inventory_return_inspections', 'inventory_pick_events', 'integration_runtime_settings', 'managed_products', 'managed_channel_jobs', 'managed_channel_dispatches', 'managed_order_inbox', 'managed_order_lines']);
export const metadataTables = Object.freeze(['schema_migrations', 'system_state', 'inventory_company', 'zentra_synthetic_environment']);
// Migration 005 always creates this immutable row, even in an empty database.
// It is required metadata, not user data that may be ignored or overwritten.
export async function assertCompanyMetadata(client) {
  const rows = (await client.query('SELECT singleton,id::text,slug,display_name,account_kind FROM inventory_company')).rows;
  const row = rows[0];
  if (rows.length !== 1 || row.singleton !== true || row.id !== 'a7cb1858-1e5d-4a1d-a682-9d3f5d9cd3dd' || row.slug !== 'default-company' || row.display_name !== 'Default Company' || row.account_kind !== 'owner-free') throw new Error('Synthetic company metadata does not match the immutable migrated owner.');
}
const quote = value => '"' + value.replaceAll('"', '""') + '"';
export async function assertRecoveryTableInventory(client) {
  const tables = (await client.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows.map(row => row.tablename).sort();
  if (JSON.stringify(tables) !== JSON.stringify([...businessTables, ...metadataTables].sort())) throw new Error('Recovery requires the exact migrated application table set.');
  await assertCompanyMetadata(client);
}
export function postgres(repoRoot) { return createRequire(path.join(repoRoot, 'apps/api/package.json'))('pg'); }
export async function readConfig(repoRoot) { return validateConfig(JSON.parse(await fs.readFile(path.join(repoRoot, '.local/synthetic-preview/config.json'), 'utf8')), repoRoot); }
export async function connectedClient(repoRoot, databaseUrl) {
  const { Client } = postgres(repoRoot), client = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5000 });
  await client.connect(); return client;
}
export async function marker(client) {
  const exists = (await client.query("SELECT to_regclass('public.zentra_synthetic_environment') AS marker")).rows[0]?.marker;
  if (!exists) return null;
  const rows = (await client.query('SELECT format,scope,database_name AS "databaseName",environment_id AS "environmentId",seed_status AS "seedStatus",migration_digest AS "migrationDigest",seed_manifest AS "seedManifest" FROM zentra_synthetic_environment')).rows;
  if (rows.length !== 1) throw new Error('Synthetic database must contain one ownership marker.');
  return rows[0];
}
export async function businessCounts(client) {
  const present = new Set((await client.query("SELECT tablename FROM pg_tables WHERE schemaname='public'")).rows.map(row => row.tablename));
  const counts = {};
  for (const table of businessTables) if (present.has(table)) counts[table] = Number((await client.query(`SELECT count(*)::int AS count FROM ${quote(table)}`)).rows[0].count);
  return counts;
}
export async function fingerprint(client) {
  const tables = (await client.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows.map(row => row.tablename);
  const result = {};
  for (const table of tables) {
    // The normal worker owns its heartbeat; its expected liveness timestamp is not business data.
    const filter = table === 'system_state' ? " WHERE t.key <> 'worker_heartbeat'" : '';
    result[table] = (await client.query(`SELECT count(*)::int AS count,md5(coalesce(string_agg(row_to_json(t)::text,'' ORDER BY row_to_json(t)::text),'')) AS digest FROM ${quote(table)} t${filter}`)).rows[0];
  }
  return result;
}
export function assertFingerprint(before, after) {
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Normal database content changed during the operation; review the preserved backup and evidence.');
}
export async function migrationDigest(repoRoot) {
  const dir = path.join(repoRoot, 'apps/api/migrations'), files = (await fs.readdir(dir)).filter(name => name.endsWith('.sql')).sort(), checksums = {};
  for (const name of files) checksums[name] = createHash('sha256').update(await fs.readFile(path.join(dir, name))).digest('hex');
  return { checksums, digest: createHash('sha256').update(JSON.stringify(checksums)).digest('hex') };
}
export async function assertMigrations(client, repoRoot) {
  const expected = await migrationDigest(repoRoot), rows = (await client.query('SELECT name,checksum FROM schema_migrations ORDER BY name')).rows;
  if (rows.length !== Object.keys(expected.checksums).length) throw new Error('Synthetic migration set is incomplete or unknown.');
  for (const row of rows) verifyDigest(row.checksum, expected.checksums[row.name]);
  return expected.digest;
}
export async function assertSampleDatabase(client, config, repoRoot, { seed = false } = {}) {
  validateConfig(config, repoRoot); validateDatabaseTarget(config.databaseUrl);
  // PostgreSQL's inet-to-text cast retains /32; host() extracts the address for exact identity checks.
  const current = (await client.query('SELECT current_database() AS name,host(inet_server_addr()) AS host,inet_server_port() AS port')).rows[0];
  if (current.name !== SAMPLE_DATABASE || current.host !== '127.0.0.1' || current.port !== 54329) throw new Error('Active PostgreSQL connection is not the isolated synthetic target.');
  const owned = assertMarker(await marker(client), config, { allowUnseeded: seed });
  const migrations = await assertMigrations(client, repoRoot); verifyDigest(migrations, owned.migrationDigest);
  await assertCompanyMetadata(client);
  if (seed) assertEmptySeedTarget(await businessCounts(client));
  else {
    const mixed = (await client.query("SELECT (SELECT count(*) FROM products WHERE name NOT LIKE 'TEST/SENTETİK%' OR description NOT LIKE 'TEST/SENTETİK%' OR model_code NOT LIKE 'SYNTHETIC-%') + (SELECT count(*) FROM variants WHERE sku NOT LIKE 'SYNTHETIC-%' OR barcode NOT LIKE 'SYNTHETIC-%') AS count")).rows[0];
    if (Number(mixed.count) !== 0) throw new Error('Synthetic environment contains unlabeled catalog data; resume refused.');
    const inconsistent = (await client.query(`SELECT count(*)::int AS count FROM inventory_balances b WHERE b.reserved < 0 OR b.allocated < 0 OR b.safety < 0 OR b.balance <> coalesce((SELECT sum(m.delta) FROM inventory_movements m WHERE m.variant_id=b.variant_id),0) OR b.reserved <> coalesce((SELECT sum(r.quantity) FROM inventory_reservations r WHERE r.variant_id=b.variant_id AND r.status='active'),0)`)).rows[0];
    if (inconsistent.count) throw new Error('Synthetic inventory ledger or reservation integrity failed.');
    if (!owned.seedManifest || owned.seedManifest.products?.length !== 4 || owned.seedManifest.variants?.length !== 24) throw new Error('Synthetic seed manifest is missing or incomplete.');
    const ids = owned.seedManifest.products.map(product => product.id);
    if ((await client.query('SELECT count(*)::int AS count FROM products WHERE id=ANY($1::uuid[])', [ids])).rows[0].count !== 4) throw new Error('A seeded synthetic product is missing; automatic reseed is forbidden.');
  }
  return owned;
}

export async function assertFailedEmptyRecovery(client, config, repoRoot, { attemptId, configDigest } = {}) {
  validateConfig(config, repoRoot); validateDatabaseTarget(config.databaseUrl);
  const current = (await client.query('SELECT current_database() AS name,host(inet_server_addr()) AS host,inet_server_port() AS port')).rows[0];
  if (current.name !== SAMPLE_DATABASE || current.host !== '127.0.0.1' || current.port !== 54329) throw new Error('Recovery connection is not the exact isolated synthetic target.');
  const owned = assertFailedEmptyMarker(await marker(client), config);
  verifyDigest(await assertMigrations(client, repoRoot), owned.migrationDigest);
  await assertRecoveryTableInventory(client);
  assertEmptySeedTarget(await businessCounts(client));
  const state = (await client.query('SELECT key,value FROM system_state ORDER BY key')).rows;
  if (state.some(row => !['recovery_mode', 'worker_heartbeat', 'synthetic_recovery_v1'].includes(row.key)) || state.find(row => row.key === 'recovery_mode')?.value !== false) throw new Error('Recovery system metadata is unknown or ordinary recovery mode is active.');
  const claim = state.find(row => row.key === 'synthetic_recovery_v1')?.value;
  if (!attemptId) { if (claim !== undefined) throw new Error('The one permitted empty-failure recovery was already claimed.'); }
  else if (!claim || claim.scope !== 'isolated-synthetic' || claim.environmentId !== config.environmentId || claim.attemptId !== attemptId || claim.phase !== 'claimed' || claim.configDigest !== configDigest || !/^[0-9a-f]{64}$/i.test(claim.sourceDigest ?? '')) throw new Error('Recovery seed must match the single claimed attempt and private configuration digest.');
  return attemptId ? { ...owned, recoveryClaim: claim } : owned;
}
