import test from 'node:test';
import assert from 'node:assert/strict';
import type { PoolClient } from 'pg';
import { companyId, readBoundCompany, ZENTRA_COMPANY_ID } from '../src/company-boundary.js';
const row = { id: ZENTRA_COMPANY_ID, slug: 'default-company', display_name: 'Default Company', account_kind: 'owner-free' };
function client(rows: unknown[], error?: unknown) {
  const calls: unknown[] = [];
  const value = { async query(sql: string) { calls.push(sql); if (error) throw error; return { rows }; } };
  return { value: value as unknown as Pick<PoolClient, 'query'>, calls };
}
test('company configuration is a canonical UUID, not a request-selected slug', async () => {
  assert.equal(companyId(ZENTRA_COMPANY_ID.toUpperCase()), ZENTRA_COMPANY_ID);
  for (const value of ['', 'zentra-inventory', ' all ', '../company', ZENTRA_COMPANY_ID + ' ']) {
    const c = client([row]); await assert.rejects(readBoundCompany(c.value, value), /COMPANY_CONFIGURATION_INVALID/);
    assert.equal(c.calls.length, 0);
  }
});
test('a bound profile carries the product-independent ZN firm identity', async () => {
  const c = client([row]);
  assert.deepEqual(await readBoundCompany(c.value, ZENTRA_COMPANY_ID), {
    id: ZENTRA_COMPANY_ID, slug: 'default-company', displayName: 'Default Company', accountKind: 'owner-free',
  });
  assert.deepEqual(c.calls, ['SELECT id::text,slug,display_name,account_kind FROM public.inventory_company WHERE singleton=true']);
});
test('foreign, absent, ambiguous and malformed profiles fail without exposing foreign identity', async () => {
  for (const rows of [[], [row, row], [{ ...row, id: 'b87089dd-4fcb-4f22-9795-a1caf3f1447b' }],
    [{ ...row, account_kind: 'paid' }], [{ ...row, display_name: '' }]]) {
    await assert.rejects(readBoundCompany(client(rows).value, ZENTRA_COMPANY_ID), error =>
      error instanceof Error && error.message === 'COMPANY_DATABASE_MISMATCH');
  }
});
test('unmigrated databases fail closed; connection errors retain their original identity', async () => {
  await assert.rejects(readBoundCompany(client([], { code: '42P01' }).value, ZENTRA_COMPANY_ID), /COMPANY_DATABASE_UNBOUND/);
  const offline = new Error('synthetic offline');
  await assert.rejects(readBoundCompany(client([], offline).value, ZENTRA_COMPANY_ID), error => error === offline);
});
