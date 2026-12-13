export type CheckoutSummaryLine = {
  variantId: string;
  quantity: number;
  unitPriceCents: number;
  subtotalCents: number;
  productName: string;
  sku: string;
  options: Record<string, string>;
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const positiveInteger = (value: unknown, max: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= max;

/** Recorded quantities/prices; the accompanying identity is current catalogue metadata. */
export function checkoutSummaryLines(rows: unknown[], totalCents: unknown): CheckoutSummaryLine[] | null {
  if (!positiveInteger(totalCents, 2000000000) || rows.length < 1 || rows.length > 30) return null;
  const seen = new Set<string>(), lines: CheckoutSummaryLine[] = [];
  let sum = 0;
  for (const row of rows) {
    if (!record(row) || typeof row.variant_id !== 'string' || !uuid.test(row.variant_id) ||
        !positiveInteger(row.quantity, 99) || !positiveInteger(row.unit_price_cents, 2000000000) ||
        typeof row.product_name !== 'string' || row.product_name.length > 100 ||
        typeof row.sku !== 'string' || row.sku.length > 100 || !record(row.options)) return null;
    const entries = Object.entries(row.options);
    // Retain arbitrary existing option keys and values; do not add an entry-count policy.
    if (!entries.every(([key, value]) => key.length <= 40 && typeof value === 'string' && value.length <= 100)) return null;
    const variantId = row.variant_id.toLowerCase(), subtotalCents = row.quantity * row.unit_price_cents;
    if (seen.has(variantId) || !positiveInteger(subtotalCents, 2000000000)) return null;
    seen.add(variantId); sum += subtotalCents;
    if (!Number.isSafeInteger(sum) || sum > totalCents) return null;
    lines.push({ variantId, quantity: row.quantity, unitPriceCents: row.unit_price_cents, subtotalCents,
      productName: row.product_name, sku: row.sku, options: Object.fromEntries(entries) as Record<string, string> });
  }
  return sum === totalCents ? lines : null;
}
