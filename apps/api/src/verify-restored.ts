import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { ServiceUnavailableException } from '@nestjs/common';
import { Db } from './db.js';
import { apiRoot, settings } from './config.js';
import { CheckoutService } from './checkout.js';
import { ReceiptHistoryService } from './receipt-history.js';
import { PriceUpdatesService } from './price-updates.js';
import { ProductEditsService } from './product-edits.js';
import { validateLocalDatabaseUrl } from './test-environment.js';
import { BACKUP_TABLES, BACKUP_INPUT_PINS, TABLE_NAMES_SQL, SCHEMA_ROWS_SQL, UUID, RESTORED_DATABASE, canonicalJson, capsuleProjection, databaseSnapshot, assertSnapshotEqual, proof, requestProjection, restoreDatabaseIdentity, sha256, tableRowsSql, type RestoreDatabaseIdentity } from './backup-proof.js';
const runId = process.env.ZENTRA_BACKUP_RUN_ID ?? '', sourceDigest = process.env.ZENTRA_BACKUP_EXPECTED_SOURCE_DIGEST ?? '';
proof(UUID.test(runId) && runId === runId.toLowerCase(), 'INVALID_RUN_ID');
const repoRoot = resolve(apiRoot, '../..'), context = resolve(repoRoot, '.local/backup-current-source', runId);
proof(process.env.ZENTRA_BACKUP_CONTEXT === context, 'INVALID_CONTEXT');
for (const file of [repoRoot, resolve(repoRoot, '.local'), resolve(repoRoot, '.local/backup-current-source'), context, resolve(context, 'request.json'), resolve(context, 'capsule.json')]) proof(!(await lstat(file)).isSymbolicLink() && await realpath(file) === file, 'LINKED_CONTEXT');
const requestBytes = await readFile(resolve(context, 'request.json')), capsuleBytes = await readFile(resolve(context, 'capsule.json'));
proof(requestBytes.length <= 4096 && capsuleBytes.length <= 1024 * 1024 && sha256(capsuleBytes) === process.env.ZENTRA_BACKUP_CAPSULE_SHA256, 'CAPSULE_CHANGED');
const request = requestProjection(JSON.parse(requestBytes.toString('utf8'))), capsule = capsuleProjection(JSON.parse(capsuleBytes.toString('utf8')), request);
proof(request.runId === runId && request.sourceDigest === sourceDigest, 'REQUEST_SCOPE_CHANGED');
const name=new URL(settings.databaseUrl).pathname.slice(1);
assert.match(name,/^zentra_restore_[0-9]+_[0-9a-f]{8}$/);
proof(RESTORED_DATABASE.test(name) && name === process.env.ZENTRA_BACKUP_RESTORED_DATABASE, 'INVALID_RESTORED_DATABASE');
validateLocalDatabaseUrl(settings.databaseUrl,name);
proof(settings.paymentMode === 'test' && !settings.production && process.env.TRENDYOL_WRITES_ENABLED === 'false' && process.env.TRENDYOL_ORDER_INGEST_ENABLED === 'false', 'UNSAFE_ENVIRONMENT');
for (const [file, digest] of Object.entries(BACKUP_INPUT_PINS)) proof(sha256(await readFile(resolve(repoRoot, file))) === digest, 'SOURCE_INPUT_CHANGED');
const db=new Db();
let databaseIdentity: RestoreDatabaseIdentity | undefined;
async function snapshot() {
  return db.tx(async c => {
    await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'); await c.query("SET LOCAL TIME ZONE 'UTC'");
    const identity = restoreDatabaseIdentity((await c.query('SELECT current_database() AS name,current_user AS owner,pg_get_userbyid((SELECT datdba FROM pg_database WHERE datname=current_database())) AS database_owner,pg_postmaster_start_time()::text AS started,host(inet_server_addr()) AS address,inet_server_port() AS port')).rows[0], name);
    if(databaseIdentity) proof(canonicalJson(databaseIdentity) === canonicalJson(identity), 'DATABASE_IDENTITY_CHANGED');
    databaseIdentity = identity;
    proof(canonicalJson((await c.query(TABLE_NAMES_SQL)).rows.map(row => row.name)) === canonicalJson(BACKUP_TABLES), 'TABLE_SET_CHANGED');
    const rows: Record<string, string[]> = {};
    for (const table of BACKUP_TABLES) rows[table] = (await c.query(tableRowsSql(table))).rows.map(row => row.row as string);
    return databaseSnapshot(name, rows, (await c.query(SCHEMA_ROWS_SQL)).rows.map(row => row.row as string));
  });
}
try {
 const before = await snapshot(); assertSnapshotEqual(capsule.restoredExpected, before);
 const balance=(await db.query('SELECT * FROM inventory_balances WHERE variant_id=$1', [capsule.primaryVariantId])).rows;
 assert.equal(balance.length,1);assert.equal(balance[0].balance,17);assert.equal(balance[0].reserved,2);assert.equal(balance[0].allocated,8);
 const totals=(await db.query('SELECT sum(delta)::int AS balance,sum(reserved_delta)::int AS reserved,sum(allocated_delta)::int AS allocated FROM inventory_movements WHERE variant_id=$1', [capsule.primaryVariantId])).rows[0];
 assert.deepEqual(totals,{balance:17,reserved:2,allocated:8});
 // S has no movement delta: verify the retained balance and separate original audit.
 assert.equal(balance[0].safety, capsule.safety);
 const safetyAudit = (await db.query("SELECT detail FROM audit_logs WHERE action='stock.safety' AND entity_id=$1 AND actor_id=$2", [capsule.primaryVariantId, capsule.actor.id])).rows;
 proof(safetyAudit.length === 1 && safetyAudit[0].detail.after === 2, 'SAFETY_AUDIT_CHANGED');
 assert.equal((await db.query('SELECT count(*)::int AS n FROM sessions')).rows[0].n,0);
 assert.equal((await db.query("SELECT value FROM system_state WHERE key='recovery_mode'")).rows[0].value,true);
 const receipt = await new ReceiptHistoryService(db).history(capsule.receipt.id, capsule.actor);
 const price = await new PriceUpdatesService(db).attempt(capsule.price.variantId, capsule.actor, capsule.price.key);
 const metadata = await new ProductEditsService(db).attempt(capsule.metadata.productId, capsule.actor, capsule.metadata.key);
 const checkout = await new CheckoutService(db).get(capsule.checkout.id, capsule.checkout.token);
 proof(canonicalJson(receipt) === canonicalJson(capsule.receipt.expected), 'ORIGINAL_RECEIPT_CHANGED');
 proof(canonicalJson(price) === canonicalJson(capsule.price.expected), 'ORIGINAL_PRICE_CHANGED');
 proof(canonicalJson(metadata) === canonicalJson(capsule.metadata.expected), 'ORIGINAL_METADATA_CHANGED');
 proof(canonicalJson(checkout) === canonicalJson(capsule.checkout.expected), 'ORIGINAL_CHECKOUT_CHANGED');
 const afterReads = await snapshot(); assertSnapshotEqual(before, afterReads);
 // Fresh-key negative only; no replay. Prove the rejected create left all rows intact.
 await assert.rejects(()=>new CheckoutService(db).create({items:[{variantId:balance[0].variant_id,quantity:1}]},randomUUID()),ServiceUnavailableException);
 const after = await snapshot(); assertSnapshotEqual(before, after);
 console.log(JSON.stringify({ledger:{balance:17,reserved:2,allocated:8},safety:{quantity:2,separateAudit:true},sessions:0,recoveryMode:true,newCheckoutBlocked:true,
  runId,sourceDigest,databaseIdentity,tableCount:BACKUP_TABLES.length,schemaSha256:after.schemaSha256,migrationsSha256:after.migrationsSha256,restoredSha256:after.sha256,
  originalReceipt:true,originalPrice:true,originalMetadataAfterLaterEdit:true,originalCheckout:true,readOnlyServiceReads:4,readsUnchanged:true,rejectedFreshCheckoutUnchanged:true,externalRequests:0}));
} finally { await db.onModuleDestroy(); }
