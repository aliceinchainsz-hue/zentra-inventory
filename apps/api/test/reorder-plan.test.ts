import test from 'node:test';
import assert from 'node:assert/strict';
import { planReorder, planReorderLine, reorderQuery } from '../src/reorder-plan.js';

const item = (over: Partial<Parameters<typeof planReorderLine>[0]> = {}) => ({ variantId: 'v1', productId: 'p1', productName: 'Synthetic Mug', sku: 'SYN-MUG-1', supplier: 'Synthetic Supplier A', available: 4, criticalQuantity: 5, unitsPerPackage: 6, unitCostCents: 250, soldUnits: 30, ...over });
const q = reorderQuery.parse({});

test('query defaults and bounds', () => {
  assert.deepEqual(q, { coverDays: 30, lookbackDays: 30 });
  assert.deepEqual(reorderQuery.parse({ coverDays: '14', lookbackDays: '60' }), { coverDays: 14, lookbackDays: 60 });
  for (const bad of [{ coverDays: '0' }, { coverDays: '366' }, { lookbackDays: '6' }, { coverDays: '1.5' }, { other: '1' }]) assert.throws(() => reorderQuery.parse(bad));
});

test('target covers critical quantity plus expected demand, rounded up to whole packages', () => {
  const line = planReorderLine(item(), q);
  assert.deepEqual([line.targetQuantity, line.shortfall, line.packages, line.suggestedQuantity, line.estimatedCostCents], [35, 31, 6, 36, 9000]);
  const half = planReorderLine(item({ soldUnits: 7 }), { coverDays: 10, lookbackDays: 30 });
  assert.equal(half.targetQuantity, 5 + 3, 'ceil(7*10/30)=3');
  assert.equal(planReorderLine(item({ available: 100 }), q).suggestedQuantity, 0);
  assert.equal(planReorderLine(item({ soldUnits: 0, available: 5 }), q).suggestedQuantity, 0, 'at critical level with no sales: nothing to order');
  assert.equal(planReorderLine(item({ unitsPerPackage: 0, soldUnits: 0, available: 0 }), q).suggestedQuantity, 5, 'package size 0 is treated as 1');
  assert.equal(planReorderLine(item({ unitCostCents: null }), q).estimatedCostCents, null);
  assert.throws(() => planReorderLine(item({ available: -1 }), q), RangeError);
  assert.throws(() => planReorderLine(item({ soldUnits: Number.MAX_SAFE_INTEGER }), q), RangeError);
});

test('suggestions are grouped by supplier, unknown supplier last, cost marked incomplete when a cost is missing', () => {
  const plan = planReorder([
    item({ variantId: 'a', sku: 'SYN-B', supplier: 'Synthetic Supplier B' }),
    item({ variantId: 'b', sku: 'SYN-A2', supplier: ' Synthetic Supplier A ' }),
    item({ variantId: 'c', sku: 'SYN-A1', unitCostCents: null }),
    item({ variantId: 'd', sku: 'SYN-X', supplier: null }),
    item({ variantId: 'e', sku: 'SYN-FULL', available: 999 }),
  ], q);
  assert.deepEqual(plan.suppliers.map(s => s.supplier), ['Synthetic Supplier A', 'Synthetic Supplier B', null]);
  assert.deepEqual(plan.suppliers[0].lines.map(l => l.sku), ['SYN-A1', 'SYN-A2']);
  assert.equal(plan.suppliers[0].costIncomplete, true);
  assert.equal(plan.suppliers[0].estimatedCostCents, 9000);
  assert.equal(plan.suppliers[0].totalUnits, 72);
  assert.equal(plan.lineCount, 4);
  assert.equal(plan.ruleVersion, 'REORDER-COVER-v1');
});
