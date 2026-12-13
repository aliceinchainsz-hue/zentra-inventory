import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { businessTables, metadataTables } from './sample-preview-database.mjs';

const scriptsRoot = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(process.env.ZENTRA_SAMPLE_TEST_REPO ?? path.join(scriptsRoot, '..'));

// Read checked-in declarations only. No SQL from this test is executed.
function declaredTables(source) {
  const withoutComments = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\r\n]*/g, '');
  return [...withoutComments.matchAll(/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?"?([a-z_][a-z0-9_]*)"?/gi)]
    .map(match => match[1].toLowerCase());
}

async function migrationTables() {
  const migrationRoot = path.join(repoRoot, 'apps', 'api', 'migrations');
  const names = (await fs.readdir(migrationRoot)).filter(name => name.endsWith('.sql')).sort();
  assert.ok(names.length, 'The actual migration directory must contain SQL sources');
  const tables = [];
  for (const name of names) tables.push(...declaredTables(await fs.readFile(path.join(migrationRoot, name), 'utf8')));
  assert.equal(new Set(tables).size, tables.length, 'Migration table declarations must be accounted for individually');
  return tables;
}

test('every business table declared by actual API migrations is checked for empty by sample recovery', async () => {
  const tables = await migrationTables();
  const expectedBusiness = tables.filter(name => !['system_state', 'inventory_company'].includes(name)).sort();
  assert.ok(expectedBusiness.includes('sync_dispatches'), 'Dispatch history is business data');
  assert.ok(expectedBusiness.includes('integration_rate_events'), 'Integration rate history is business data');
  for (const table of ['product_publication_reviews', 'inventory_variant_details', 'inventory_return_inspections', 'inventory_pick_events', 'integration_runtime_settings']) {
    assert.ok(expectedBusiness.includes(table), `${table} must be declared by an actual migration`);
    assert.ok(businessTables.includes(table), `${table} must remain protected mutable recovery data`);
  }
  assert.deepEqual([...businessTables].sort(), expectedBusiness,
    'Recovery must include all actual migrated business tables; an implementation-shaped fake fixture cannot establish this');
  assert.ok(!businessTables.includes('system_state'), 'System metadata uses its separate recovery-state guard');
});

test('migration runner, immutable company and sample marker account for exactly the four guarded metadata tables', async () => {
  const tables = await migrationTables();
  const migrateSource = await fs.readFile(path.join(repoRoot, 'apps', 'api', 'src', 'migrate.ts'), 'utf8');
  const markerSource = await fs.readFile(path.join(scriptsRoot, 'sample-preview-marker.sql'), 'utf8');
  assert.deepEqual(declaredTables(migrateSource), ['schema_migrations']);
  assert.deepEqual(declaredTables(markerSource), ['zentra_synthetic_environment']);
  assert.equal(tables.filter(name => name === 'system_state').length, 1);
  assert.equal(tables.filter(name => name === 'inventory_company').length, 1);
  assert.deepEqual([...metadataTables].sort(), ['system_state', 'inventory_company', 'schema_migrations', 'zentra_synthetic_environment'].sort());
  const actualSchema = [...tables, ...declaredTables(migrateSource), ...declaredTables(markerSource)].sort();
  const expectedSchema = [...businessTables, ...metadataTables].sort();
  assert.deepEqual(actualSchema, expectedSchema);
  assert.equal(new Set(actualSchema).size, actualSchema.length, 'A metadata table must not also be treated as a business table');
});
