import assert from 'node:assert/strict';
import type { Db } from '../../src/db.js';
import { ZENTRA_COMPANY_ID } from '../../src/company-boundary.js';
import { settings } from '../../src/config.js';

/** Synthetic test provisioning only; the production API cannot reassign this row. */
export async function syntheticIntegration(db: Db): Promise<void> {
  assert.match(new URL(settings.databaseUrl).pathname, /^\/zentra_test_/);
  assert.equal((await db.companyProfile()).id, ZENTRA_COMPANY_ID);
  await db.query("INSERT INTO public.inventory_integrations(provider,company_id,environment,seller_id) VALUES('trendyol',$1,'stage','123') ON CONFLICT DO NOTHING", [ZENTRA_COMPANY_ID]);
  assert.deepEqual((await db.query('SELECT company_id::text,environment,seller_id FROM public.inventory_integrations')).rows,
    [{company_id:ZENTRA_COMPANY_ID,environment:'stage',seller_id:'123'}]);
}
