import type { Db } from './db.js';
import { companyId, ZENTRA_COMPANY_ID } from './company-boundary.js';
export class IntegrationOwnershipError extends Error {
  constructor() { super('Entegrasyon firma/hesap bağı doğrulanamadı.'); this.name='IntegrationOwnershipError'; }
}
export type IntegrationIdentity = { companyId: string; sellerId: string; environment: 'stage' | 'production' };
export function configuredIntegration(sellerId: string, environment: 'stage' | 'production'): IntegrationIdentity {
  let owner;
  try { owner=companyId(process.env.TRENDYOL_COMPANY_ID ?? ZENTRA_COMPANY_ID); } catch {throw new IntegrationOwnershipError();}
  if (!['stage','production'].includes(environment) || !/^[1-9][0-9]{0,18}$/.test(sellerId))
    throw new IntegrationOwnershipError();
  return { companyId: owner, sellerId, environment };
}
export async function assertIntegration(db: Db, identity: IntegrationIdentity): Promise<void> {
  const profile = await db.companyProfile();
  if (profile.id !== identity.companyId) throw new IntegrationOwnershipError();
  let rows;
  try { rows = (await db.query('SELECT company_id::text,environment,seller_id FROM public.inventory_integrations WHERE provider=$1', ['trendyol'])).rows; }
  catch (error) { if ((error as {code?:string}).code==='42P01') throw new IntegrationOwnershipError(); throw error; }
  if (rows.length !== 1 || rows[0].company_id !== profile.id || rows[0].environment !== identity.environment || rows[0].seller_id !== identity.sellerId)
    throw new IntegrationOwnershipError();
}
