import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSupplierList, pickerNames, supplierNameError } from '../lib/suppliers.ts';

const row = (over: Record<string, unknown> = {}) => ({ id: '00000000-0000-4000-8000-000000000001', name: 'Synthetic Supplier', note: '', active: true, version: 1, variants: 2, updatedAt: '2026-01-02T03:04:05.000Z', ...over });

test('supplier list parser accepts the API shape and refuses malformed rows', () => {
  assert.equal(parseSupplierList({ suppliers: [row()], truncated: false })?.suppliers[0].name, 'Synthetic Supplier');
  assert.equal(parseSupplierList({ suppliers: [row({ id: 'nope' })], truncated: false }), null);
  assert.equal(parseSupplierList({ suppliers: [row({ name: ' padded ' })], truncated: false }), null);
  assert.equal(parseSupplierList({ suppliers: [row({ version: 0 })], truncated: false }), null);
  assert.equal(parseSupplierList({ suppliers: [row(), row()], truncated: false }), null, 'duplicate ids');
  assert.equal(parseSupplierList({ suppliers: [] }), null);
});

test('picker offers active suppliers only, sorted', () => {
  const names = pickerNames([row({ name: 'Zeta' }), row({ id: '00000000-0000-4000-8000-000000000002', name: 'Çınar' }), row({ id: '00000000-0000-4000-8000-000000000003', name: 'Alfa', active: false })] as never);
  assert.deepEqual(names, ['Çınar', 'Zeta']);
});

test('supplier name check mirrors the API rules', () => {
  assert.equal(supplierNameError('  Synthetic  '), null);
  assert.ok(supplierNameError('   '));
  assert.ok(supplierNameError('x'.repeat(201)));
  assert.ok(supplierNameError('a\tb'));
});
