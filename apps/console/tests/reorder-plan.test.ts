import test from 'node:test';
import assert from 'node:assert/strict';
import { parseReorderPlan, reorderText } from '../lib/reorder-plan.ts';

const line = { variantId: 'v-1', productId: 'p-1', productName: 'Synthetic Mug', sku: 'SYN-MUG', supplier: 'Synthetic Supplier', available: 4, criticalQuantity: 5, unitsPerPackage: 6, unitCostCents: 250, soldUnits: 6, targetQuantity: 11, shortfall: 7, suggestedQuantity: 12, packages: 2, estimatedCostCents: 3000 };
const plan = { ruleVersion: 'REORDER-COVER-v1', coverDays: 30, lookbackDays: 30, lineCount: 1, truncated: false, suppliers: [{ supplier: 'Synthetic Supplier', lines: [line], totalUnits: 12, estimatedCostCents: 3000, costIncomplete: false }] };

test('reorder plan parser accepts the API shape and refuses inconsistent or unknown data', () => {
  assert.equal(parseReorderPlan(plan)?.suppliers[0].lines[0].suggestedQuantity, 12);
  assert.equal(parseReorderPlan({ ...plan, ruleVersion: 'OTHER' }), null);
  assert.equal(parseReorderPlan({ ...plan, lineCount: 2 }), null);
  assert.equal(parseReorderPlan({ ...plan, suppliers: [{ ...plan.suppliers[0], totalUnits: 11 }] }), null);
  assert.equal(parseReorderPlan({ ...plan, suppliers: [{ ...plan.suppliers[0], lines: [{ ...line, suggestedQuantity: -1 }] }] }), null);
  assert.equal(parseReorderPlan({ ...plan, suppliers: [{ ...plan.suppliers[0], lines: [{ ...line, suggestedQuantity: 0 }], totalUnits: 0 }] }), null);
  assert.equal(parseReorderPlan(null), null);
});

test('reorder text lists one line per variant with packages', () => {
  assert.equal(reorderText(plan.suppliers[0]), 'Synthetic Supplier · 12 adet\nSYN-MUG\tSynthetic Mug\t12 adet (2 paket)');
  assert.match(reorderText({ ...plan.suppliers[0], supplier: null }), /^Tedarikçi belirtilmemiş/);
});
