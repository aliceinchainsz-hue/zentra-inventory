// Stock valuation: a pure calculation of on-hand value from physical balances and
// the unit cost stored in variant details. It reads and writes nothing.
import { supplierGroup } from './supplier-group.js';
export const VALUATION_RULE_VERSION = 'STOCK-VALUE-UNIT-COST-v1';

export type ValuationInput = { variantId: string; productId: string; productName: string; sku: string; supplier: string | null; supplierId?: string | null; supplierName?: string | null; balance: number; unitCostCents: number | null; priceCents: number };
export type ValuationLine = ValuationInput & { valueCents: number | null; retailValueCents: number };
export type ValuationGroup = { supplier: string | null; supplierId: string | null; variants: number; units: number; valueCents: number; uncostedVariants: number; uncostedUnits: number };

const count = (value: number, name: string) => { if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(name + ' must be a non-negative safe integer'); return value; };
const product = (a: number, b: number) => { const value = a * b; if (!Number.isSafeInteger(value)) throw new RangeError('valuation overflow'); return value; };
const add = (a: number, b: number) => { const value = a + b; if (!Number.isSafeInteger(value)) throw new RangeError('valuation overflow'); return value; };

export function valueStock(items: ValuationInput[]) {
  const lines: ValuationLine[] = [], groups = new Map<string, ValuationGroup>();
  const totals = { variants: 0, units: 0, valueCents: 0, retailValueCents: 0, costedUnits: 0, uncostedVariants: 0, uncostedUnits: 0 };
  for (const item of items) {
    const balance = count(item.balance, 'balance'), price = count(item.priceCents, 'priceCents');
    const cost = item.unitCostCents === null ? null : count(item.unitCostCents, 'unitCostCents');
    if (balance === 0) continue;
    const valueCents = cost === null ? null : product(cost, balance), retailValueCents = product(price, balance);
    lines.push({ ...item, valueCents, retailValueCents });
    const { key, supplier, supplierId } = supplierGroup(item);
    const group = groups.get(key) ?? { supplier, supplierId, variants: 0, units: 0, valueCents: 0, uncostedVariants: 0, uncostedUnits: 0 };
    group.variants++; group.units = add(group.units, balance);
    totals.variants++; totals.units = add(totals.units, balance); totals.retailValueCents = add(totals.retailValueCents, retailValueCents);
    if (valueCents === null) { group.uncostedVariants++; group.uncostedUnits = add(group.uncostedUnits, balance); totals.uncostedVariants++; totals.uncostedUnits = add(totals.uncostedUnits, balance); }
    else { group.valueCents = add(group.valueCents, valueCents); totals.valueCents = add(totals.valueCents, valueCents); totals.costedUnits = add(totals.costedUnits, balance); }
    groups.set(key, group);
  }
  const suppliers = [...groups.values()].sort((a, b) => (a.supplier === null ? 1 : 0) - (b.supplier === null ? 1 : 0) || b.valueCents - a.valueCents || (a.supplier ?? '').localeCompare(b.supplier ?? '', 'tr'));
  lines.sort((a, b) => (b.valueCents ?? -1) - (a.valueCents ?? -1) || a.sku.localeCompare(b.sku));
  return { ruleVersion: VALUATION_RULE_VERSION, totals, suppliers, lines };
}
