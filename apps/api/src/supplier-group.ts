/** Report grouping: by supplier record when the variant is linked to one, otherwise by its trimmed free-text supplier. */
export type SupplierRef = { supplier: string | null; supplierId?: string | null; supplierName?: string | null };
export function supplierGroup(item: SupplierRef): { key: string; supplier: string | null; supplierId: string | null } {
  if (item.supplierId) return { key: 'id:' + item.supplierId, supplier: item.supplierName?.trim() || item.supplier?.trim() || null, supplierId: item.supplierId };
  const supplier = item.supplier?.trim() ? item.supplier.trim() : null;
  return { key: 'text:' + (supplier ?? ''), supplier, supplierId: null };
}
