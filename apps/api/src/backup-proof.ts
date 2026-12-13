import { createHash } from 'node:crypto';

// Pure proof primitives. Importing this module never reads configuration or opens
// a database, file, socket or child process.
export class BackupProofError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'BackupProofError'; }
}
export function proof(condition: unknown, code: string): asserts condition {
  if (!condition) throw new BackupProofError(code);
}
export const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
export function canonicalJson(value: unknown): string {
  const canonical = (item: unknown): unknown => item instanceof Date ? item.toJSON() : Array.isArray(item) ? item.map(canonical)
    : item !== null && typeof item === 'object'
      ? Object.fromEntries(Object.keys(item).sort().map(key => [key, canonical((item as Record<string, unknown>)[key])])) : item;
  const result = JSON.stringify(canonical(value));
  proof(typeof result === 'string', 'INVALID_JSON'); return result;
}
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const DIGEST = /^[0-9a-f]{64}$/;
export const FIXTURE_DATABASE = /^zentra_test_[0-9]+$/;
export const RESTORED_DATABASE = /^zentra_restore_[0-9]+_[0-9a-f]{8}$/;
export const BACKUP_TABLES = [
  'audit_logs', 'channel_listings', 'channel_taxonomy_cache', 'external_order_lines',
  'external_orders', 'external_packages', 'idempotency_records', 'integration_inbox',
  'integration_rate_events', 'inventory_balances', 'inventory_movements', 'inventory_reservations',
  'products', 'sale_lines', 'sales', 'schema_migrations', 'sessions', 'stock_issues',
  'sync_attempts', 'sync_checkpoints', 'sync_dispatches', 'sync_jobs', 'system_state', 'users', 'variants',
] as const;
// Keep the historical 25-table/four-migration proof contract exact. The current
// local package has a separately named, closed table inventory; neither profile
// may silently accept unknown tables or a partial mixture of the two schemas.
export const CURRENT_BACKUP_TABLES = Object.freeze([
  ...BACKUP_TABLES, 'external_product_drafts', 'external_read_requests', 'external_read_state',
  'integration_runtime_settings', 'integration_secret_challenges', 'integration_secret_vault',
  'inventory_company', 'inventory_integrations', 'inventory_pick_events',
  'inventory_return_inspections', 'inventory_variant_details', 'product_publication_reviews',
  'sale_operations', 'managed_products', 'managed_channel_jobs', 'managed_channel_dispatches',
  'managed_order_inbox', 'managed_order_lines',
].sort());
export const BACKUP_INPUT_PINS: Readonly<Record<string, string>> = Object.freeze({
  'scripts/backup-local.ps1': '2875a89dc08dc0a63c2fdf8db4d8afcfcdc8f49029ff46be2c847484924403db',
  'scripts/restore-isolated.ps1': '997f2fc2a96edb9dc691942bd9d1a07ba7fbfc052cf9c9d0093e357fb7515a36',
  'scripts/source-snapshot.mjs': 'c95e3d7919ce5b77f470a910e1a75c77430d0703904d8224414789edd26d4d58',
  'apps/api/src/migrate.ts': '614c4718d25a9ece64a3e675c5b89f21171ebb78b0437e016d416bc7fa1666f1',
  'apps/api/src/db.ts': '88d0065e3cd5a9ccec77cc49d6040eaa577eb5b17d4392777743a63cc6a8d9a0',
  'apps/api/src/test-environment.ts': '5452dec3d444a0236ac59793a7d6ccdd7961e3bcff3c62f52bd8ff2258f668b5',
  'apps/api/src/config.ts': '09ec3e35d39bb861f54603ac8bc345d338acb8d165c7002e7fa3fe2b7c3f4e8f',
  'apps/api/src/catalog.ts': '58198ce8f84645b6a928bf4b847dedd87d6dc59dda1e3f9aebcaa619d053c45b',
  'apps/api/src/product-edit-input.ts': '7cf10e0b060b2d454380ff52f7671e29ed2252edf4709cd5d05ab603d77f44d3',
  'apps/api/src/product-edits.ts': 'ff45cd3db277840e37f34645f78f60f0a888d9138b1337de9e239594d2b254b1',
  'apps/api/src/price-update-input.ts': '65a2d313b2bc99187a96351d7fdb8a6f7ffb3ce89e0017563d747d2fd5bde803',
  'apps/api/src/price-updates.ts': 'abf00ed2f51da53ef2f4f6092f4d4c86774e19055d389eed36942e403a0dab06',
  'apps/api/src/goods-receipts.ts': 'bf60eaeb5eb1404908948af6371cca1036f7a19c4a8ed6d20782067cf265b118',
  'apps/api/src/receipt-history.ts': '0a7779dcd834b1fc338214a8784c5d5f6eb5902e042b6a095beb7259f73cd4ae',
  'apps/api/src/checkout.ts': 'dbd72d879323905c304d62f67ced9ee8f3daf1013bd9ee5535f28b5d88e8c7e7',
  'apps/api/src/checkout-read-adapter.ts': '110e5e39b70b0f6cf7d8e493e3465fd383f0c36c0cfd69c3ad83c3b6d4b8d71e',
  'apps/api/migrations/001_core.sql': 'f70c102eedf2cf55610f6aacfcf2e5f4e31c150b110ebfa04e6fb1a8f46fb24b',
  'apps/api/migrations/002_sync.sql': '2c00df42b098519a96731b320b14ec16317484773b74034a1fc5f98c4bb08b5e',
  'apps/api/migrations/003_orders.sql': 'a8d584175aff41238aa8dc85f5c53edaddee9512cec949ed40ee4f711a94ad70',
  'apps/api/migrations/004_issue_identity.sql': '3603ce1d72290b3eaf8de59c7c9c362eef691bdfeef47eb66ccd519a652b551b',
});
export function assertSourcePins(snapshot: { digest: string; files: Record<string, string> }, expected: string) {
  proof(DIGEST.test(expected) && snapshot.digest === expected, 'SOURCE_DIGEST_CHANGED');
  for (const [file, digest] of Object.entries(BACKUP_INPUT_PINS)) proof(snapshot.files[file] === digest, 'SOURCE_INPUT_CHANGED');
  const migrations = Object.keys(snapshot.files).filter(file => file.startsWith('apps/api/migrations/') && file.endsWith('.sql')).sort();
  proof(canonicalJson(migrations) === canonicalJson(Object.keys(BACKUP_INPUT_PINS).filter(file => file.startsWith('apps/api/migrations/')).sort()), 'MIGRATION_SET_CHANGED');
}
export const TABLE_NAMES_SQL = "SELECT tablename AS name FROM pg_tables WHERE schemaname='public' ORDER BY tablename COLLATE \"C\"";
// PostgreSQL text is hashed without parsing timestamps through JavaScript Date.
// The only transformed rows are the two documented official restore operations.
export function tableRowsSql(name: string, restoredExpected = false): string {
  proof((BACKUP_TABLES as readonly string[]).includes(name), 'UNKNOWN_TABLE');
  const rows = restoredExpected && name === 'system_state'
    ? "SELECT row_to_json(t)::text AS row FROM (SELECT key,CASE WHEN key='recovery_mode' THEN 'true'::jsonb ELSE value END AS value FROM public.system_state) t"
    : `SELECT row_to_json(t)::text AS row FROM public."${name}" t${restoredExpected && name === 'sessions' ? ' WHERE false' : ''}`;
  return `SELECT row FROM (${rows}) q ORDER BY row COLLATE "C"`;
}
// Object identifiers are not compared: pg_restore assigns new OIDs. Definitions,
// owners, defaults, constraints and the immutable-ledger trigger are compared.
export const SCHEMA_ROWS_SQL = `SELECT row FROM (
 SELECT json_build_object('kind','relation','name',c.relname,'type',c.relkind,'owner',pg_get_userbyid(c.relowner),'rls',c.relrowsecurity,'forceRls',c.relforcerowsecurity,'replicaIdentity',c.relreplident)::text AS row FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S')
 UNION ALL SELECT json_build_object('kind','column','table',table_name,'position',ordinal_position,'name',column_name,'dataType',data_type,'udtSchema',udt_schema,'udtName',udt_name,'nullable',is_nullable,'default',column_default,'length',character_maximum_length,'precision',numeric_precision,'scale',numeric_scale,'identity',is_identity,'generation',generation_expression)::text FROM information_schema.columns WHERE table_schema='public'
 UNION ALL SELECT json_build_object('kind','constraint','table',c.relname,'name',k.conname,'definition',pg_get_constraintdef(k.oid,true),'validated',k.convalidated)::text FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'
 UNION ALL SELECT json_build_object('kind','index','table',tablename,'name',indexname,'definition',indexdef)::text FROM pg_indexes WHERE schemaname='public'
 UNION ALL SELECT json_build_object('kind','trigger','table',c.relname,'name',t.tgname,'enabled',t.tgenabled,'definition',pg_get_triggerdef(t.oid,true))::text FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND NOT t.tgisinternal
 UNION ALL SELECT json_build_object('kind','function','name',p.proname,'definition',pg_get_functiondef(p.oid),'config',p.proconfig,'owner',pg_get_userbyid(p.proowner))::text FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.prokind='f'
 UNION ALL SELECT json_build_object('kind','sequence','name',sequencename,'dataType',data_type::text,'start',start_value,'min',min_value,'max',max_value,'increment',increment_by,'cycle',cycle,'cache',cache_size)::text FROM pg_sequences WHERE schemaname='public'
 UNION ALL SELECT json_build_object('kind','view','name',c.relname,'definition',pg_get_viewdef(c.oid,true))::text FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('v','m')
 UNION ALL SELECT json_build_object('kind','enum','name',t.typname,'position',e.enumsortorder,'label',e.enumlabel)::text FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace JOIN pg_enum e ON e.enumtypid=t.oid WHERE n.nspname='public'
) q ORDER BY row COLLATE "C"`;
export type BackupSnapshot = { format: 1; database: string; tables: { name: string; count: number; sha256: string }[]; schemaSha256: string; migrationsSha256: string; sha256: string };
export function rowsFingerprint(rows: readonly string[]) {
  proof(rows.every(row => typeof row === 'string'), 'INVALID_ROW_TEXT');
  return { count: rows.length, sha256: sha256(canonicalJson(rows)) };
}
export function restoredSystemStateRows(original: readonly string[]): string[] {
  let recoveryRows = 0;
  const result = original.map(row => {
    let value: unknown; try { value = JSON.parse(row); } catch { throw new BackupProofError('INVALID_RESTORE_TRANSFORM'); }
    proof(value !== null && typeof value === 'object' && !Array.isArray(value), 'INVALID_RESTORE_TRANSFORM');
    const item = value as { key: unknown; value: unknown };
    proof(Object.keys(item).sort().join(',') === 'key,value' && typeof item.key === 'string', 'INVALID_RESTORE_TRANSFORM');
    if (item.key !== 'recovery_mode') return row; // Preserve every other native text byte.
    recoveryRows++;
    proof(item.value === false && /^\{"key":"recovery_mode","value":false\}$/.test(row), 'INVALID_RESTORE_TRANSFORM');
    return row.replace(/false\}$/, 'true}');
  });
  proof(recoveryRows === 1, 'INVALID_RESTORE_TRANSFORM'); return result;
}
export function databaseSnapshot(database: string, rows: Readonly<Record<string, readonly string[]>>, schema: readonly string[]): BackupSnapshot {
  return snapshotForTables(BACKUP_TABLES, database, rows, schema);
}
function snapshotForTables(inventory: readonly string[], database: string, rows: Readonly<Record<string, readonly string[]>>, schema: readonly string[]): BackupSnapshot {
  proof(Object.keys(rows).sort().join('\n') === inventory.join('\n'), 'TABLE_SET_CHANGED');
  const tables = inventory.map(name => ({ name, ...rowsFingerprint(rows[name]) }));
  const schemaSha256 = rowsFingerprint(schema).sha256, migrationsSha256 = rowsFingerprint(rows.schema_migrations).sha256;
  const value = { tables, schemaSha256, migrationsSha256 };
  return { format: 1, database, ...value, sha256: sha256(canonicalJson(value)) };
}
export function snapshotProjection(raw: unknown): BackupSnapshot {
  return projectionForTables(BACKUP_TABLES, raw);
}
function projectionForTables(inventory: readonly string[], raw: unknown): BackupSnapshot {
  proof(raw !== null && typeof raw === 'object' && !Array.isArray(raw), 'INVALID_SNAPSHOT');
  const value = raw as BackupSnapshot;
  proof(value.format === 1 && typeof value.database === 'string' && Array.isArray(value.tables) && value.tables.length === inventory.length, 'INVALID_SNAPSHOT');
  for (const [i, table] of value.tables.entries()) proof(table.name === inventory[i] && Number.isSafeInteger(table.count) && table.count >= 0 && DIGEST.test(table.sha256), 'INVALID_SNAPSHOT');
  proof(DIGEST.test(value.schemaSha256) && DIGEST.test(value.migrationsSha256) && value.sha256 === sha256(canonicalJson({ tables: value.tables, schemaSha256: value.schemaSha256, migrationsSha256: value.migrationsSha256 })), 'INVALID_SNAPSHOT');
  return value;
}
export function assertSnapshotEqual(expected: BackupSnapshot, actual: BackupSnapshot) {
  snapshotProjection(expected); snapshotProjection(actual);
  proof(expected.sha256 === actual.sha256, 'DATABASE_FINGERPRINT_CHANGED');
}
export function currentDatabaseSnapshot(database: string, rows: Readonly<Record<string, readonly string[]>>, schema: readonly string[]): BackupSnapshot {
  return snapshotForTables(CURRENT_BACKUP_TABLES, database, rows, schema);
}
export function currentSnapshotProjection(raw: unknown): BackupSnapshot { return projectionForTables(CURRENT_BACKUP_TABLES, raw); }
export function assertCurrentSnapshotEqual(expected: BackupSnapshot, actual: BackupSnapshot) {
  currentSnapshotProjection(expected); currentSnapshotProjection(actual);
  proof(expected.sha256 === actual.sha256, 'DATABASE_FINGERPRINT_CHANGED');
}
export function currentTableRowsSql(name: string): string {
  proof(CURRENT_BACKUP_TABLES.includes(name), 'UNKNOWN_TABLE');
  return `SELECT row FROM (SELECT row_to_json(t)::text AS row FROM public."${name}" t) q ORDER BY row COLLATE "C"`;
}
export type BackupRequest = { format: 1; runId: string; sourceDigest: string; fixtureDatabase: string };
export function requestProjection(raw: unknown): BackupRequest {
  proof(raw !== null && typeof raw === 'object' && !Array.isArray(raw), 'INVALID_REQUEST');
  const request = raw as BackupRequest;
  proof(Object.keys(request).sort().join(',') === 'fixtureDatabase,format,runId,sourceDigest' && request.format === 1 && UUID.test(request.runId) && request.runId === request.runId.toLowerCase() && DIGEST.test(request.sourceDigest) && FIXTURE_DATABASE.test(request.fixtureDatabase), 'INVALID_REQUEST');
  return { ...request };
}
export type BackupCapsule = BackupRequest & {
  actor: { id: string; email: string; name: string; role: 'admin' }; productId: string; primaryVariantId: string;
  receiptVariantIds: string[]; safetyKey: string; safety: number;
  receipt: { id: string; key: string; expected: unknown }; price: { variantId: string; key: string; expected: unknown };
  metadata: { productId: string; key: string; expected: unknown }; checkout: { id: string; token: string; expected: unknown };
  original: BackupSnapshot; restoredExpected: BackupSnapshot; restoreFacts: { systemStateRows: string[] };
};
export function capsuleProjection(raw: unknown, request: BackupRequest): BackupCapsule {
  proof(raw !== null && typeof raw === 'object' && !Array.isArray(raw), 'INVALID_CAPSULE');
  const capsule = raw as BackupCapsule;
  proof(Object.keys(capsule).sort().join(',') === 'actor,checkout,fixtureDatabase,format,metadata,original,price,primaryVariantId,productId,receipt,receiptVariantIds,restoreFacts,restoredExpected,runId,safety,safetyKey,sourceDigest', 'INVALID_CAPSULE');
  proof(capsule.format === 1 && capsule.runId === request.runId && capsule.sourceDigest === request.sourceDigest && capsule.fixtureDatabase === request.fixtureDatabase, 'CAPSULE_SCOPE_CHANGED');
  proof(capsule.actor?.role === 'admin' && UUID.test(capsule.actor.id) && typeof capsule.actor.email === 'string' && capsule.actor.email.endsWith('@example.invalid') && typeof capsule.actor.name === 'string', 'INVALID_CAPSULE');
  proof(UUID.test(capsule.productId) && UUID.test(capsule.primaryVariantId) && Array.isArray(capsule.receiptVariantIds) && capsule.receiptVariantIds.length === 2 && capsule.receiptVariantIds.every(id => UUID.test(id)) && new Set([capsule.primaryVariantId, ...capsule.receiptVariantIds]).size === 3, 'INVALID_CAPSULE');
  proof(capsule.safety === 2 && UUID.test(capsule.safetyKey) && UUID.test(capsule.receipt?.id) && UUID.test(capsule.receipt.key) && UUID.test(capsule.price?.key) && capsule.receiptVariantIds.includes(capsule.price.variantId) && UUID.test(capsule.metadata?.key) && capsule.metadata.productId === capsule.productId && UUID.test(capsule.checkout?.id) && /^[0-9a-f]{64}$/i.test(capsule.checkout.token), 'INVALID_CAPSULE');
  for (const ref of [capsule.receipt, capsule.price, capsule.metadata, capsule.checkout]) proof(ref.expected !== null && typeof ref.expected === 'object' && !Array.isArray(ref.expected), 'INVALID_CAPSULE');
  snapshotProjection(capsule.original); snapshotProjection(capsule.restoredExpected);
  proof(capsule.original.database === request.fixtureDatabase && capsule.restoredExpected.database === request.fixtureDatabase, 'CAPSULE_SCOPE_CHANGED');
  // A capsule cannot authorise any additional restore-time table/schema changes.
  proof(capsule.original.schemaSha256 === capsule.restoredExpected.schemaSha256 && capsule.original.migrationsSha256 === capsule.restoredExpected.migrationsSha256, 'INVALID_RESTORE_TRANSFORM');
  for (const table of capsule.original.tables) if (table.name !== 'sessions' && table.name !== 'system_state') proof(canonicalJson(table) === canonicalJson(capsule.restoredExpected.tables.find(item => item.name === table.name)), 'INVALID_RESTORE_TRANSFORM');
  proof(capsule.restoreFacts && Object.keys(capsule.restoreFacts).join(',') === 'systemStateRows' && Array.isArray(capsule.restoreFacts.systemStateRows), 'INVALID_RESTORE_TRANSFORM');
  const originalState = rowsFingerprint(capsule.restoreFacts.systemStateRows), expectedState = rowsFingerprint(restoredSystemStateRows(capsule.restoreFacts.systemStateRows));
  proof(canonicalJson({ name: 'system_state', ...originalState }) === canonicalJson(capsule.original.tables.find(item => item.name === 'system_state')) && canonicalJson({ name: 'system_state', ...expectedState }) === canonicalJson(capsule.restoredExpected.tables.find(item => item.name === 'system_state')), 'INVALID_RESTORE_TRANSFORM');
  proof(canonicalJson({ name: 'sessions', ...rowsFingerprint([]) }) === canonicalJson(capsule.restoredExpected.tables.find(item => item.name === 'sessions')), 'INVALID_RESTORE_TRANSFORM');
  return capsule;
}
export function restoredNameFromOutput(output: string): string {
  const lines = output.split(/\r?\n/).filter(line => line.startsWith('İzole kurtarma hazır: '));
  proof(lines.length === 1, 'RESTORE_IDENTITY_MISSING');
  const name = /^İzole kurtarma hazır: (zentra_restore_[0-9]+_[0-9a-f]{8})\. Satışlar kapalı;/.exec(lines[0])?.[1];
  proof(name && RESTORED_DATABASE.test(name), 'RESTORE_IDENTITY_MISSING'); return name;
}
// The translated console message remains human-facing historical output. New
// acceptance consumes only this versioned ASCII protocol after physical close.
export const RESTORE_RECEIPT_PREFIX = 'ZENTRA_RESTORE_RECEIPT ';
export type RestoreDatabaseIdentity = { name: string; owner: string; database_owner: string; started: string; address: string; port: number };
export type RestoreReceipt = {
  format: 1; kind: 'zentra-isolated-restore'; runId: string; sourceDigest: string;
  backupSha256: string; fixtureDatabase: string; restoredDatabase: string;
  databaseIdentity: RestoreDatabaseIdentity;
  safety: { sessions: 0; recoveryMode: true; ledgerMismatches: 0 };
};
const exactKeys = (raw: unknown, keys: string): raw is Record<string, unknown> =>
  raw !== null && typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).sort().join(',') === keys;
export function restoreDatabaseIdentity(raw: unknown, database: string): RestoreDatabaseIdentity {
  proof(exactKeys(raw, 'address,database_owner,name,owner,port,started'), 'INVALID_RESTORE_DATABASE_IDENTITY');
  proof(raw.name === database && raw.owner === 'zentra' && raw.database_owner === 'zentra'
    && raw.address === '127.0.0.1' && raw.port === 54329 && typeof raw.started === 'string'
    && raw.started.length > 0 && raw.started.length <= 128 && /^[\x20-\x7e]+$/.test(raw.started), 'INVALID_RESTORE_DATABASE_IDENTITY');
  return { ...raw } as RestoreDatabaseIdentity;
}
export function restoreReceiptProjection(raw: unknown, request: BackupRequest, backupSha256: string): RestoreReceipt {
  requestProjection(request); proof(DIGEST.test(backupSha256), 'INVALID_RESTORE_BACKUP_DIGEST');
  proof(exactKeys(raw, 'backupSha256,databaseIdentity,fixtureDatabase,format,kind,restoredDatabase,runId,safety,sourceDigest'), 'INVALID_RESTORE_RECEIPT');
  proof(raw.format === 1 && raw.kind === 'zentra-isolated-restore'
    && raw.runId === request.runId && raw.sourceDigest === request.sourceDigest
    && raw.fixtureDatabase === request.fixtureDatabase && raw.backupSha256 === backupSha256, 'RESTORE_RECEIPT_SCOPE_CHANGED');
  proof(typeof raw.restoredDatabase === 'string' && RESTORED_DATABASE.test(raw.restoredDatabase), 'INVALID_RESTORE_RECEIPT');
  const databaseIdentity = restoreDatabaseIdentity(raw.databaseIdentity, raw.restoredDatabase);
  proof(exactKeys(raw.safety, 'ledgerMismatches,recoveryMode,sessions') && raw.safety.sessions === 0
    && raw.safety.recoveryMode === true && raw.safety.ledgerMismatches === 0, 'INVALID_RESTORE_SAFETY');
  return { format: 1, kind: 'zentra-isolated-restore', runId: request.runId, sourceDigest: request.sourceDigest,
    backupSha256, fixtureDatabase: request.fixtureDatabase, restoredDatabase: raw.restoredDatabase,
    databaseIdentity, safety: { sessions: 0, recoveryMode: true, ledgerMismatches: 0 } };
}
export function restoreReceiptFromOutput(output: string, request: BackupRequest, backupSha256: string, child: ChildProof): RestoreReceipt {
  proof(child.closed, 'RESTORE_CHILD_CLOSE_UNCONFIRMED');
  proof(childOutcome(child) === 'passed' && child.label === 'restore'
    && Number.isSafeInteger(child.pid) && (child.pid as number) > 0, 'RESTORE_CHILD_FAILED');
  proof(Buffer.byteLength(output, 'utf8') <= 1024 * 1024, 'RESTORE_OUTPUT_TOO_LARGE');
  const lines = output.replace(/^\uFEFF/, '').split(/\r?\n/).filter(line => line.startsWith(RESTORE_RECEIPT_PREFIX));
  proof(lines.length === 1, 'RESTORE_RECEIPT_MISSING_OR_DUPLICATE');
  const line = lines[0].slice(RESTORE_RECEIPT_PREFIX.length);
  proof(line.length <= 4096 && /^[\x20-\x7e]+$/.test(line), 'INVALID_RESTORE_RECEIPT');
  let raw: unknown; try { raw = JSON.parse(line); } catch { throw new BackupProofError('INVALID_RESTORE_RECEIPT'); }
  return restoreReceiptProjection(raw, request, backupSha256);
}
// The receipt is a scope claim, not database readback. Require independently
// queried identity on the same server lifetime plus the pre-restore name set.
export function assertRestoreReceiptIdentity(receipt: RestoreReceipt, actual: unknown, normal: unknown, previouslyExisted: boolean) {
  proof(previouslyExisted === false, 'RESTORE_DATABASE_ALREADY_EXISTED');
  const actualIdentity = restoreDatabaseIdentity(actual, receipt.restoredDatabase);
  const normalIdentity = restoreDatabaseIdentity(normal, 'zentra');
  proof(canonicalJson(actualIdentity) === canonicalJson(receipt.databaseIdentity), 'RESTORE_DATABASE_IDENTITY_CHANGED');
  for (const key of ['owner', 'database_owner', 'started', 'address', 'port'] as const)
    proof(actualIdentity[key] === normalIdentity[key], 'RESTORE_SERVER_IDENTITY_CHANGED');
}
export type ChildProof = { label: string; pid: number | null; closed: boolean; code: number | null; signal: string | null; spawnError: boolean; logError: boolean };
export function childConfirmed(child: ChildProof): boolean {
  return child.closed && child.signal === null && !child.spawnError && !child.logError && Number.isSafeInteger(child.code);
}
export function childOutcome(child: ChildProof, allowNonzero = false): 'passed' | 'failed' | 'unconfirmed' {
  if (!child.closed) return 'unconfirmed';
  return childConfirmed(child) && (child.code === 0 || allowNonzero) ? 'passed' : 'failed';
}
