import { supplierGroup } from './supplier-group.js';
// Reorder (purchase) suggestions: a pure calculation over current stock, the
// configured critical quantity, package size and recent sales outflow. It reads
// nothing and writes nothing; callers pass the rows they already loaded.
import { z } from 'zod';

export const REORDER_RULE_VERSION = 'REORDER-COVER-v1';

export const reorderQuery = z.object({
  coverDays: z.coerce.number().int().min(1).max(365).default(30),
  lookbackDays: z.coerce.number().int().min(7).max(365).default(30),
}).strict();
export type ReorderQuery = z.infer<typeof reorderQuery>;

export type ReorderInput = {
  variantId: string; productId: string; productName: string; sku: string; supplier: string | null; supplierId?: string | null; supplierName?: string | null;
  available: number; criticalQuantity: number; unitsPerPackage: number; unitCostCents: number | null; soldUnits: number;
};
export type ReorderLine = ReorderInput & { targetQuantity: number; shortfall: number; suggestedQuantity: number; packages: number; estimatedCostCents: number | null };
export type ReorderGroup = { supplier: string | null; supplierId: string | null; lines: ReorderLine[]; totalUnits: number; estimatedCostCents: number | null; costIncomplete: boolean };

const ceilDiv = (a: number, b: number) => Math.floor((a + b - 1) / b);
const nonNegativeInt = (value: number, name: string) => {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(name + ' must be a non-negative safe integer');
  return value;
};

/**
 * target = criticalQuantity + ceil(soldUnits * coverDays / lookbackDays)
 * suggested = shortfall (target - available) rounded up to whole packages.
 */
export function planReorderLine(item: ReorderInput, query: ReorderQuery): ReorderLine {
  const sold = nonNegativeInt(item.soldUnits, 'soldUnits'), critical = nonNegativeInt(item.criticalQuantity, 'criticalQuantity');
  const available = nonNegativeInt(item.available, 'available'), pack = Math.max(1, nonNegativeInt(item.unitsPerPackage, 'unitsPerPackage'));
  const demand = sold === 0 ? 0 : ceilDiv(sold * query.coverDays, query.lookbackDays);
  const targetQuantity = critical + demand, shortfall = Math.max(0, targetQuantity - available);
  const packages = shortfall === 0 ? 0 : ceilDiv(shortfall, pack), suggestedQuantity = packages * pack;
  if (!Number.isSafeInteger(targetQuantity) || !Number.isSafeInteger(suggestedQuantity)) throw new RangeError('reorder quantity overflow');
  const estimatedCostCents = item.unitCostCents === null ? null : item.unitCostCents * suggestedQuantity;
  if (estimatedCostCents !== null && !Number.isSafeInteger(estimatedCostCents)) throw new RangeError('reorder cost overflow');
  return { ...item, targetQuantity, shortfall, suggestedQuantity, packages, estimatedCostCents };
}

export function planReorder(items: ReorderInput[], query: ReorderQuery) {
  const groups = new Map<string, ReorderGroup>();
  for (const item of items) {
    const line = planReorderLine(item, query);
    if (line.suggestedQuantity === 0) continue;
    const { key, supplier, supplierId } = supplierGroup(item);
    const group = groups.get(key) ?? { supplier, supplierId, lines: [], totalUnits: 0, estimatedCostCents: 0, costIncomplete: false };
    group.lines.push(line); group.totalUnits += line.suggestedQuantity;
    if (line.estimatedCostCents === null) group.costIncomplete = true; else group.estimatedCostCents = (group.estimatedCostCents ?? 0) + line.estimatedCostCents;
    groups.set(key, group);
  }
  const suppliers = [...groups.values()].map(group => ({ ...group, lines: group.lines.sort((a, b) => a.sku.localeCompare(b.sku)), estimatedCostCents: group.lines.every(line => line.estimatedCostCents === null) ? null : group.estimatedCostCents }))
    .sort((a, b) => (a.supplier === null ? 1 : 0) - (b.supplier === null ? 1 : 0) || (a.supplier ?? '').localeCompare(b.supplier ?? '', 'tr'));
  return { ruleVersion: REORDER_RULE_VERSION, coverDays: query.coverDays, lookbackDays: query.lookbackDays, suppliers, lineCount: suppliers.reduce((n, s) => n + s.lines.length, 0) };
}
