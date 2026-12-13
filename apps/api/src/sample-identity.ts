import type { Db } from './db.js';

export async function sampleServiceIdentity(db: Db, database: unknown, paymentMode: string) {
 const environmentId = process.env.ZENTRA_SAMPLE_ENVIRONMENT_ID;
 const buildRunId = process.env.ZENTRA_SAMPLE_BUILD_RUN_ID;
 const sourceDigest = process.env.ZENTRA_SAMPLE_SOURCE_DIGEST;
 const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
 if (!environmentId && !buildRunId) return {};
 let owned = false;
 if (environmentId && uuid.test(environmentId) && buildRunId && uuid.test(buildRunId) && sourceDigest && /^[0-9a-f]{64}$/i.test(sourceDigest) && database === 'zentra_synthetic_preview_v1' && paymentMode === 'test') {
  const exists = (await db.query("SELECT to_regclass('public.zentra_synthetic_environment') AS marker")).rows[0]?.marker;
  if (exists) {
   const row = (await db.query("SELECT count(*)::int AS count FROM zentra_synthetic_environment WHERE singleton=true AND format=1 AND scope='isolated-synthetic' AND database_name='zentra_synthetic_preview_v1' AND environment_id=$1 AND seed_status='ready'", [environmentId])).rows[0];
   owned = row?.count === 1;
  }
 }
 return { sampleEnvironmentId: environmentId, sampleBuildRunId: buildRunId, sourceDigest, databaseScope: owned ? 'isolated-synthetic' : 'non-sample' };
}
