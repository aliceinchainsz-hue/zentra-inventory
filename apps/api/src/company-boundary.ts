import type { PoolClient } from 'pg';

export const INVENTORY_PRODUCT_NAME = 'Zentra Inventory';
// Stable application identity, not a tax number or a legal registration.
export const ZENTRA_COMPANY_ID = 'a7cb1858-1e5d-4a1d-a682-9d3f5d9cd3dd';
export type CompanyProfile = { id: string; slug: string; displayName: string; accountKind: 'owner-free' };
export class CompanyBoundaryError extends Error {
  constructor(code: 'COMPANY_CONFIGURATION_INVALID' | 'COMPANY_DATABASE_UNBOUND' | 'COMPANY_DATABASE_MISMATCH') {
    super(code); this.name = 'CompanyBoundaryError';
  }
}
export function companyId(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value))
    throw new CompanyBoundaryError('COMPANY_CONFIGURATION_INVALID');
  return value.toLowerCase();
}
// The expected identity comes from server configuration, never a request header,
// URL, user profile or queue payload. Check the same physical client used for work.
export async function readBoundCompany(client: Pick<PoolClient, 'query'>, expected: string): Promise<CompanyProfile> {
  const id = companyId(expected);
  let rows;
  try {
    rows = (await client.query('SELECT id::text,slug,display_name,account_kind FROM public.inventory_company WHERE singleton=true')).rows;
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === '42P01')
      throw new CompanyBoundaryError('COMPANY_DATABASE_UNBOUND');
    throw error;
  }
  if (rows.length !== 1 || rows[0].id !== id) throw new CompanyBoundaryError('COMPANY_DATABASE_MISMATCH');
  const row = rows[0];
  if (typeof row.slug !== 'string' || !row.slug || typeof row.display_name !== 'string' || !row.display_name.trim()
      || row.account_kind !== 'owner-free') throw new CompanyBoundaryError('COMPANY_DATABASE_MISMATCH');
  return { id, slug: row.slug, displayName: row.display_name, accountKind: row.account_kind };
}
