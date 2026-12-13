import path from 'node:path';
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { readConfig, connectedClient, assertSampleDatabase } from './sample-preview-database.mjs';
import { createExpirationLoop } from './sample-preview-expiry-loop.mjs';

const repoRoot = path.resolve(process.argv[2] ?? ''), config = await readConfig(repoRoot);
if (process.env.DATABASE_URL !== config.databaseUrl || process.env.PAYMENT_MODE !== 'test' || process.env.TRENDYOL_WRITES_ENABLED !== 'false' || process.env.TRENDYOL_ORDER_INGEST_ENABLED !== 'false' || process.env.TRENDYOL_API_KEY || process.env.TRENDYOL_API_SECRET || process.env.TRENDYOL_SELLER_ID) throw new Error('Expiration worker environment is not isolated.');
const client = await connectedClient(repoRoot, config.databaseUrl), api = path.join(repoRoot, 'apps/api');
let db, checkout;
try {
  createRequire(path.join(api, 'package.json'))('reflect-metadata');
  const [{ Db }, { CheckoutService }] = await Promise.all([
    import(pathToFileURL(path.join(api, 'src/db.ts')).href), import(pathToFileURL(path.join(api, 'src/checkout.ts')).href),
  ]);
  db = new Db(); checkout = new CheckoutService(db);
  await assertSampleDatabase(client, config, repoRoot);
  await fs.writeFile(path.join(config.sampleRoot, 'expiry-identity.json'), JSON.stringify({ app: 'zentra-sample-expiry', scope: 'isolated-synthetic', environmentId: config.environmentId, buildRunId: config.buildRunId, apiBase: config.apiUrl, sourceDigest: process.env.ZENTRA_SAMPLE_SOURCE_DIGEST }), { mode: 0o600 });
} catch (error) {
  try { if (db) await db.onModuleDestroy(); } finally { await client.end(); }
  throw error;
}

// No sync service, provider transport, order importer or remote credentials exists in this worker.
const loop = createExpirationLoop({
  inspect: () => assertSampleDatabase(client, config, repoRoot),
  expire: () => checkout.expireTestReservations(),
  onExpired: expired => console.log(`Released ${expired} expired synthetic test checkout(s).`),
  close: async () => { try { await db.onModuleDestroy(); } finally { await client.end(); } },
});

// The shared service entry awaits finite initialization, then owns this exported close operation.
export async function shutdownOwnedService() {
  process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal);
  await loop.shutdown();
}
const onSignal = () => { void shutdownOwnedService().catch(reportFailure); };
function reportFailure() {
  console.error('Synthetic expiration worker failed; inspect its owned service evidence.');
  process.exitCode = 1;
  // Close only this process's IPC channel after its awaited pool cleanup. No OS signal is sent.
  if (process.connected) process.disconnect();
}
process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal);
loop.completion.catch(reportFailure);
