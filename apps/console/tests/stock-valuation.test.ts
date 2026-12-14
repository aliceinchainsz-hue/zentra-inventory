import test from 'node:test';
import assert from 'node:assert/strict';
import { parseStockValuation } from '../lib/stock-valuation.ts';

const valid = { ruleVersion: 'STOCK-VALUE-UNIT-COST-v1', truncated: false, linesTruncated: false,
  totals: { variants: 2, units: 11, valueCents: 1000, retailValueCents: 6600, costedUnits: 8, uncostedVariants: 1, uncostedUnits: 3 },
  suppliers: [{ supplier: 'Synthetic Supplier', variants: 1, units: 8, valueCents: 1000, uncostedVariants: 0, uncostedUnits: 0 }, { supplier: null, variants: 1, units: 3, valueCents: 0, uncostedVariants: 1, uncostedUnits: 3 }],
  lines: [{ variantId: 'v1', productId: 'p1', productName: 'Synthetic Mug', sku: 'SYN-1', supplier: 'Synthetic Supplier', balance: 8, unitCostCents: 125, priceCents: 600, valueCents: 1000, retailValueCents: 4800 },
    { variantId: 'v2', productId: 'p2', productName: 'Synthetic Cup', sku: 'SYN-2', supplier: null, balance: 3, unitCostCents: null, priceCents: 600, valueCents: null, retailValueCents: 1800 }] };

test('stock valuation parser accepts the API shape and refuses inconsistent data', () => {
  assert.equal(parseStockValuation(valid)?.totals.valueCents, 1000);
  assert.equal(parseStockValuation({ ...valid, ruleVersion: 'X' }), null);
  assert.equal(parseStockValuation({ ...valid, totals: { ...valid.totals, costedUnits: 7 } }), null);
  assert.equal(parseStockValuation({ ...valid, totals: { ...valid.totals, valueCents: 999 } }), null);
  assert.equal(parseStockValuation({ ...valid, lines: [{ ...valid.lines[0], valueCents: null }] }), null);
  assert.equal(parseStockValuation({ ...valid, lines: [{ ...valid.lines[0], balance: -1 }] }), null);
  assert.equal(parseStockValuation(null), null);
});
