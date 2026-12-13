import test from 'node:test';
import assert from 'node:assert/strict';
import { companyProfile } from '../lib/company-profile.ts';
const company = { id: 'a7cb1858-1e5d-4a1d-a682-9d3f5d9cd3dd', slug: 'default-company', displayName: 'Default Company', accountKind: 'owner-free' };
test('product and firm names remain separate and only verified fields are displayed', () => {
  assert.deepEqual(companyProfile({ productName: 'Zentra Inventory', company: { ...company, privateField: 'not displayed' } }), company);
  for (const value of [null, {}, { productName: 'Other Product', company }, { productName: 'Zentra Inventory', company: { ...company, id: 'zentra-inventory' } },
    { productName: 'Zentra Inventory', company: { ...company, accountKind: 'paid' } }, { productName: 'Zentra Inventory', company: { ...company, displayName: ' ' } }])
    assert.throws(() => companyProfile(value), /Firma bilgisi doğrulanamadı/);
});
