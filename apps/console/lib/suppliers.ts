/** Supplier master data as returned by GET /api/inventory/suppliers. */
export type Supplier = { id: string; name: string; note: string; active: boolean; version: number; variants: number; updatedAt: string };
export type SupplierList = { suppliers: Supplier[]; truncated: boolean };

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const count = (value: unknown, min = 0): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

export function parseSupplier(value: unknown): Supplier | null {
  if (!record(value)) return null;
  const { id, name, note, active, version, variants, updatedAt } = value;
  if (typeof id !== 'string' || !uuid.test(id) || typeof name !== 'string' || name.length < 1 || name.length > 200 || name !== name.trim()) return null;
  if (typeof note !== 'string' || note.length > 500 || typeof active !== 'boolean' || !count(version, 1) || !count(variants) || typeof updatedAt !== 'string' || Number.isNaN(Date.parse(updatedAt))) return null;
  return { id, name, note, active, version, variants, updatedAt };
}

export function parseSupplierList(value: unknown): SupplierList | null {
  if (!record(value) || !Array.isArray(value.suppliers) || typeof value.truncated !== 'boolean') return null;
  const suppliers: Supplier[] = [];
  for (const raw of value.suppliers) { const parsed = parseSupplier(raw); if (!parsed) return null; suppliers.push(parsed); }
  if (new Set(suppliers.map(s => s.id)).size !== suppliers.length) return null;
  return { suppliers, truncated: value.truncated };
}

/** Names offered by the variant-details picker: active suppliers only, sorted for Turkish readers. */
export const pickerNames = (list: Supplier[]) => list.filter(s => s.active).map(s => s.name).sort((a, b) => a.localeCompare(b, 'tr'));

/** Client-side form check mirroring the API rules (trimmed, 1-200 characters, no control characters). */
export function supplierNameError(raw: string): string | null {
  const name = raw.trim();
  if (!name) return 'Tedarikçi adı gerekli.';
  if (name.length > 200) return 'Tedarikçi adı en fazla 200 karakter olabilir.';
  if (/[\u0000-\u001f\u007f]/.test(name)) return 'Tedarikçi adında kontrol karakteri olamaz.';
  return null;
}
