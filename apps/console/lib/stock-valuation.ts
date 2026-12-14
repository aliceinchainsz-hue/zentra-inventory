// Validates the read-only stock valuation response (GET /api/inventory/operations/valuation).
export type ValuationLine = { variantId: string; productName: string; sku: string; supplier: string | null; balance: number; unitCostCents: number | null; valueCents: number | null; retailValueCents: number };
export type ValuationGroup = { supplier: string | null; variants: number; units: number; valueCents: number; uncostedVariants: number; uncostedUnits: number };
export type ValuationTotals = { variants: number; units: number; valueCents: number; retailValueCents: number; costedUnits: number; uncostedVariants: number; uncostedUnits: number };
export type StockValuation = { ruleVersion: string; totals: ValuationTotals; suppliers: ValuationGroup[]; lines: ValuationLine[]; linesTruncated: boolean; truncated: boolean };

const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const nullableCount = (value: unknown) => value === null || count(value);
const label = (value: unknown, max = 300) => typeof value === 'string' && value.length > 0 && value.length <= max;
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export function parseStockValuation(value: unknown): StockValuation | null {
  if (!record(value) || value.ruleVersion !== 'STOCK-VALUE-UNIT-COST-v1' || typeof value.truncated !== 'boolean' || typeof value.linesTruncated !== 'boolean') return null;
  const t = value.totals;
  if (!record(t) || !['variants', 'units', 'valueCents', 'retailValueCents', 'costedUnits', 'uncostedVariants', 'uncostedUnits'].every(key => count(t[key]))) return null;
  if ((t.costedUnits as number) + (t.uncostedUnits as number) !== t.units) return null;
  if (!Array.isArray(value.suppliers) || !Array.isArray(value.lines)) return null;
  for (const g of value.suppliers) if (!record(g) || !(g.supplier === null || label(g.supplier)) || !['variants', 'units', 'valueCents', 'uncostedVariants', 'uncostedUnits'].every(key => count(g[key]))) return null;
  if ((value.suppliers as ValuationGroup[]).reduce((sum, g) => sum + g.valueCents, 0) !== t.valueCents) return null;
  for (const l of value.lines) if (!record(l) || !label(l.variantId, 64) || !label(l.productName) || !label(l.sku, 100) || !(l.supplier === null || typeof l.supplier === 'string') || !count(l.balance) || !nullableCount(l.unitCostCents) || !nullableCount(l.valueCents) || !count(l.retailValueCents) || (l.unitCostCents === null) !== (l.valueCents === null)) return null;
  return value as unknown as StockValuation;
}
