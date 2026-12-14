import test from 'node:test';
import assert from 'node:assert/strict';
import { valueStock } from '../src/stock-valuation.js';

const item = (over = {}) => ({ variantId: 'v1', productId: 'p1', productName: 'Synthetic Mug', sku: 'SYN-1', supplier: 'Synthetic Supplier A', balance: 4, unitCostCents: 250, priceCents: 600, ...over });

test('valuation multiplies physical balance by unit cost and keeps uncosted stock visible', () => {
  const result = valueStock([item(), item({ variantId: 'v2', sku: 'SYN-2', balance: 3, unitCostCents: null }), item({ variantId: 'v3', sku: 'SYN-3', supplier: ' ', balance: 10, unitCostCents: 100, priceCents: 150 }), item({ variantId: 'v4', sku: 'SYN-0', balance: 0 })]);
  assert.deepEqual(result.totals, { variants: 3, units: 17, valueCents: 2000, retailValueCents: 2400 + 1800 + 1500, costedUnits: 14, uncostedVariants: 1, uncostedUnits: 3 });
  assert.deepEqual(result.suppliers.map(s => [s.supplier, s.valueCents, s.uncostedVariants]), [['Synthetic Supplier A', 1000, 1], [null, 1000, 0]]);
  assert.deepEqual(result.lines.map(l => [l.sku, l.valueCents]), [['SYN-1', 1000], ['SYN-3', 1000], ['SYN-2', null]]);
  assert.equal(result.ruleVersion, 'STOCK-VALUE-UNIT-COST-v1');
});

test('valuation refuses negative or unsafe numbers', () => {
  assert.throws(() => valueStock([item({ balance: -1 })]), RangeError);
  assert.throws(() => valueStock([item({ unitCostCents: -5 })]), RangeError);
  assert.throws(() => valueStock([item({ balance: Number.MAX_SAFE_INTEGER, unitCostCents: 3 })]), RangeError);
  assert.deepEqual(valueStock([]).totals.valueCents, 0);
});

test('valuation groups by supplier record when linked, by text otherwise', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const result = valueStock([
    item({ variantId: 'a', supplier: 'synthetic supplier a ', supplierId: id, supplierName: 'Synthetic Supplier A' }),
    item({ variantId: 'b', sku: 'SYN-2', supplier: 'SYNTHETIC SUPPLIER A', supplierId: id, supplierName: 'Synthetic Supplier A' }),
    item({ variantId: 'c', sku: 'SYN-3', supplier: 'Synthetic Supplier A', supplierId: null }),
  ]);
  assert.deepEqual(result.suppliers.map(s => [s.supplierId, s.supplier, s.variants]), [[id, 'Synthetic Supplier A', 2], [null, 'Synthetic Supplier A', 1]]);
});
