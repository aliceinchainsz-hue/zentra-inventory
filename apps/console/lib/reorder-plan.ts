// Validates the read-only reorder suggestion response (GET /api/inventory/operations/reorder)
// before the console renders it. Unknown shapes are refused instead of partially shown.
export type ReorderLine = { variantId: string; productName: string; sku: string; available: number; criticalQuantity: number; soldUnits: number; targetQuantity: number; suggestedQuantity: number; packages: number; unitsPerPackage: number; estimatedCostCents: number | null };
export type ReorderGroup = { supplier: string | null; lines: ReorderLine[]; totalUnits: number; estimatedCostCents: number | null; costIncomplete: boolean };
export type ReorderPlan = { ruleVersion: string; coverDays: number; lookbackDays: number; suppliers: ReorderGroup[]; lineCount: number; truncated: boolean };

const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const cost = (value: unknown): value is number | null => value === null || count(value);
const text = (value: unknown, max = 300): value is string => typeof value === 'string' && value.length > 0 && value.length <= max;

function line(value: unknown): ReorderLine | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (!text(v.variantId, 64) || !text(v.productName) || !text(v.sku, 100)) return null;
  for (const key of ['available', 'criticalQuantity', 'soldUnits', 'targetQuantity', 'suggestedQuantity', 'packages', 'unitsPerPackage']) if (!count(v[key])) return null;
  if (!cost(v.estimatedCostCents) || (v.suggestedQuantity as number) < 1) return null;
  return v as unknown as ReorderLine;
}

export function parseReorderPlan(value: unknown): ReorderPlan | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (v.ruleVersion !== 'REORDER-COVER-v1' || !count(v.coverDays) || !count(v.lookbackDays) || !count(v.lineCount) || typeof v.truncated !== 'boolean' || !Array.isArray(v.suppliers)) return null;
  const suppliers: ReorderGroup[] = [];
  for (const raw of v.suppliers) {
    if (!raw || typeof raw !== 'object') return null;
    const g = raw as Record<string, unknown>;
    if (!(g.supplier === null || text(g.supplier)) || !Array.isArray(g.lines) || !count(g.totalUnits) || !cost(g.estimatedCostCents) || typeof g.costIncomplete !== 'boolean') return null;
    const lines = g.lines.map(line);
    if (lines.some(item => item === null)) return null;
    const parsed = lines as ReorderLine[];
    if (parsed.reduce((sum, item) => sum + item.suggestedQuantity, 0) !== g.totalUnits) return null;
    suppliers.push({ supplier: g.supplier as string | null, lines: parsed, totalUnits: g.totalUnits as number, estimatedCostCents: g.estimatedCostCents as number | null, costIncomplete: g.costIncomplete as boolean });
  }
  if (suppliers.reduce((sum, group) => sum + group.lines.length, 0) !== v.lineCount) return null;
  return { ruleVersion: v.ruleVersion, coverDays: v.coverDays as number, lookbackDays: v.lookbackDays as number, suppliers, lineCount: v.lineCount as number, truncated: v.truncated as boolean };
}

/** Plain-text purchase list for one supplier, ready to paste into an e-mail or order form. */
export function reorderText(group: ReorderGroup): string {
  return [(group.supplier ?? 'Tedarikçi belirtilmemiş') + ' · ' + group.totalUnits + ' adet', ...group.lines.map(item => item.sku + '\t' + item.productName + '\t' + item.suggestedQuantity + ' adet (' + item.packages + ' paket)')].join('\n');
}
