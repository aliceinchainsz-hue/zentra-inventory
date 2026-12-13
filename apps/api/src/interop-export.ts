// Zentra interop v1 producer ("zentra-interop", version 1).
// The contract is owned by Zentra Finance (docs/INTEROP_FORMAT.md in that project);
// this module produces exactly that shape and adds no fields. Read-only.
//
// Mapping (Inventory -> contract):
//   product  : code = variant SKU, name = product name (+ options), unit = "adet"
//   document : one per finalized sale (website "paid", Trendyol "confirmed")
//              number = WEB-<sale id> | TY-<order number>, partyCode = WEB | TRENDYOL,
//              date = sale day in Europe/Istanbul
//   line     : Inventory prices are VAT-inclusive kuruş; the contract carries a
//              net unit price (4 decimals). net/tax/total are computed with the
//              contract's own rule (net = round(q x unitPrice), tax = round(net x rate))
//              so the consumer's exact recalculation always matches.
import type { Db } from './db.js';

export const INTEROP_FORMAT = 'zentra-interop';
export const INTEROP_VERSION = 1;
export const PRODUCT_CSV_HEADER = ['code', 'name', 'unit'] as const;
export const PRODUCT_CSV_HEADER_BARCODE = ['code', 'name', 'unit', 'barcode'] as const;
export const SALES_CSV_HEADER = ['documentNumber', 'date', 'partyCode', 'currency', 'lineNo', 'productCode', 'description', 'quantity', 'unitPrice', 'taxRate', 'net', 'tax', 'total'] as const;
export const PARTY_CODES = { website: 'WEB', trendyol: 'TRENDYOL' } as const;
// Channel-level display names (never a buyer's personal name): used by Finance only when it
// creates a missing party with explicit consent (createMissingParties).
export const PARTY_NAMES = { website: 'Web mağaza müşterileri', trendyol: 'Trendyol müşterileri' } as const;
const BARCODE = /^(?:\d{8}|\d{12,14})$/;
/** GS1 check digit, as Finance's validator requires (GTIN-8/12/13/14). */
function validGtin(code: string): boolean {
  if (!BARCODE.test(code)) return false;
  const digits = [...code].map(Number), check = digits.pop()!;
  const sum = digits.reverse().reduce((total, digit, index) => total + digit * (index % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === check;
}
const CODE = /^[A-Za-z0-9][A-Za-z0-9._\-/]{0,63}$/u;
const MAX_LINES = 200, MAX_ITEMS = 10000;

export type InteropProduct = { code: string; name: string; unit: string; barcode?: string };
export type InteropLine = { lineNo: number; productCode?: string; description: string; quantity: string; unitPrice: string; taxRate: string; net: string; tax: string; total: string };
export type InteropDocument = { number: string; date: string; partyCode: string; partyName?: string; currency: 'TRY'; lines: InteropLine[]; net: string; tax: string; total: string };
export type InteropBundle = { format: typeof INTEROP_FORMAT; version: typeof INTEROP_VERSION; generatedAt?: string; source?: string; products: InteropProduct[]; salesDocuments: InteropDocument[] };
export type InteropResult = { bundle: InteropBundle; warnings: string[] };

/** Scaled integer -> fixed decimal string, e.g. (12345n, 2) -> "123.45". */
export function fixed(scaled: bigint, scale: number): string {
  const negative = scaled < 0n, digits = (negative ? -scaled : scaled).toString().padStart(scale + 1, '0');
  return (negative ? '-' : '') + (scale ? digits.slice(0, -scale) + '.' + digits.slice(-scale) : digits);
}
const roundHalfUp = (n: bigint, d: bigint) => n / d + ((n % d) * 2n >= d ? 1n : 0n);

/** Contract line amounts from a VAT-inclusive unit price in kuruş and an integer VAT rate. */
export function contractLine(quantity: number, grossUnitCents: number, vatRate: number) {
  if (!Number.isSafeInteger(quantity) || quantity <= 0) throw new Error('INTEROP_QUANTITY');
  if (!Number.isSafeInteger(grossUnitCents) || grossUnitCents < 0) throw new Error('INTEROP_PRICE');
  if (!Number.isInteger(vatRate) || vatRate < 0 || vatRate > 100) throw new Error('INTEROP_VAT');
  const unit4 = roundHalfUp(BigInt(grossUnitCents) * 10000n, BigInt(100 + vatRate)); // net unit price, 4 decimals
  const q3 = BigInt(quantity) * 1000n;
  const net = roundHalfUp(q3 * unit4, 100000n);              // kuruş
  const tax = roundHalfUp(net * BigInt(vatRate) * 100n, 10000n); // kuruş
  return { quantity: fixed(q3, 3), unitPrice: fixed(unit4, 4), taxRate: fixed(BigInt(vatRate) * 100n, 2), netCents: net, taxCents: tax, net: fixed(net, 2), tax: fixed(tax, 2), total: fixed(net + tax, 2) };
}

/** Contract free text: trimmed, no control chars, no leading = + @ (CSV formula guard), max length. */
export function contractText(value: string, max = 200): string {
  let text = value.replace(/[\u0000-\u001f\u007f]/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (/^[=+@]/u.test(text)) text = "'" + text;
  return text.slice(0, max).trim() || '-';
}

/** Istanbul calendar date (UTC+3, no DST since 2016) of an instant. */
export function istanbulDate(value: unknown): string {
  const date = new Date(value as string);
  return new Date(date.getTime() + 3 * 3600_000).toISOString().slice(0, 10);
}

type ProductRow = { sku: string; name: string; options: Record<string, unknown> | null; barcode?: string | null };
/** strictV1: omit the optional barcode/partyName fields for Finance readers older than 0.14.0-rc.1. */
export type InteropOptions = { strictV1?: boolean };
type SaleRow = { id: string; channel: 'website' | 'trendyol'; order_number: string | null; created_at: unknown };
type LineRow = { sale_id: string; sku: string; product_name: string; quantity: number; unit_price_cents: number | null; vat_rate: number };

const productName = (row: { name?: string; product_name?: string; options?: Record<string, unknown> | null }) => {
  const options = row.options && typeof row.options === 'object' ? Object.values(row.options).filter(v => typeof v === 'string' && v.trim()).join(' / ') : '';
  return contractText((row.name ?? row.product_name ?? '') + (options ? ' - ' + options : ''));
};

export function buildInteropBundle(input: { generatedAt: Date; products: ProductRow[]; sales: SaleRow[]; lines: LineRow[] }, options: InteropOptions = {}): InteropResult {
  const warnings: string[] = [], optional = !options.strictV1;
  const products: InteropProduct[] = [], codes = new Set<string>(), barcodes = new Set<string>();
  for (const row of input.products) {
    if (!CODE.test(row.sku)) { warnings.push('product skipped: SKU is not a valid contract code: ' + JSON.stringify(row.sku)); continue; }
    if (codes.has(row.sku)) continue;
    codes.add(row.sku);
    const barcode = typeof row.barcode === 'string' ? row.barcode.trim() : '';
    let exported: string | undefined;
    if (optional && barcode) {
      if (!validGtin(barcode)) warnings.push(row.sku + ': barcode not exported (Finance accepts GTIN-8/12/13/14 with a valid GS1 check digit only)');
      else if (barcodes.has(barcode)) warnings.push(row.sku + ': barcode not exported (duplicate within the bundle): ' + barcode);
      else { barcodes.add(barcode); exported = barcode; }
    }
    products.push({ code: row.sku, name: productName(row), unit: 'adet', ...(exported ? { barcode: exported } : {}) });
  }
  if (products.length > MAX_ITEMS) throw new Error('INTEROP_TOO_MANY_PRODUCTS');
  const bySale = new Map<string, LineRow[]>();
  for (const line of input.lines) { const list = bySale.get(line.sale_id) ?? []; list.push(line); bySale.set(line.sale_id, list); }
  const salesDocuments: InteropDocument[] = [], numbers = new Set<string>();
  for (const sale of input.sales) {
    const orderCode = sale.channel === 'trendyol' && sale.order_number ? 'TY-' + sale.order_number : null;
    const number = orderCode && CODE.test(orderCode) ? orderCode : (sale.channel === 'trendyol' ? 'TY-' : 'WEB-') + sale.id;
    if (numbers.has(number)) { warnings.push('document skipped: duplicate number ' + number); continue; }
    const lines: InteropLine[] = []; let net = 0n, tax = 0n;
    for (const row of bySale.get(sale.id) ?? []) {
      if (row.unit_price_cents === null || row.quantity <= 0) { warnings.push(number + ': line without a confirmed unit price or quantity skipped (' + row.sku + ')'); continue; }
      const amounts = contractLine(row.quantity, row.unit_price_cents, row.vat_rate);
      net += amounts.netCents; tax += amounts.taxCents;
      lines.push({ lineNo: lines.length + 1, ...(codes.has(row.sku) ? { productCode: row.sku } : {}), description: productName({ product_name: row.product_name }), quantity: amounts.quantity, unitPrice: amounts.unitPrice, taxRate: amounts.taxRate, net: amounts.net, tax: amounts.tax, total: amounts.total });
    }
    if (!lines.length || net + tax <= 0n) { warnings.push(number + ': document skipped (no priced lines)'); continue; }
    if (lines.length > MAX_LINES) { warnings.push(number + ': document skipped (more than ' + MAX_LINES + ' lines)'); continue; }
    numbers.add(number);
    salesDocuments.push({ number, date: istanbulDate(sale.created_at), partyCode: PARTY_CODES[sale.channel], ...(optional ? { partyName: PARTY_NAMES[sale.channel] } : {}), currency: 'TRY', lines, net: fixed(net, 2), tax: fixed(tax, 2), total: fixed(net + tax, 2) });
  }
  if (salesDocuments.length > MAX_ITEMS) throw new Error('INTEROP_TOO_MANY_DOCUMENTS');
  return { bundle: { format: INTEROP_FORMAT, version: INTEROP_VERSION, generatedAt: input.generatedAt.toISOString(), source: 'zentra-inventory', products, salesDocuments }, warnings };
}

// CSV exactly like the contract: every cell quoted, CRLF, exact header.
const csvCell = (value: unknown) => '"' + String(value ?? '').replaceAll('"', '""') + '"';
const table = (header: readonly string[], rows: unknown[][]) => [header, ...rows].map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
export function interopCsv(bundle: InteropBundle): { 'products.csv': string; 'sales.csv': string } {
  return {
    // Finance reads the 4-column header only when at least one product has a barcode.
    'products.csv': bundle.products.some(p => p.barcode) ? table(PRODUCT_CSV_HEADER_BARCODE, bundle.products.map(p => [p.code, p.name, p.unit, p.barcode ?? ''])) : table(PRODUCT_CSV_HEADER, bundle.products.map(p => [p.code, p.name, p.unit])),
    'sales.csv': table(SALES_CSV_HEADER, bundle.salesDocuments.flatMap(d => d.lines.map(l => [d.number, d.date, d.partyCode, d.currency, l.lineNo, l.productCode ?? '', l.description, l.quantity, l.unitPrice, l.taxRate, l.net, l.tax, l.total]))),
  };
}

/** Finalized sales in [from, to). Website: paid; Trendyol: confirmed (applied quantities only). */
export async function exportInterop(db: Db, from: Date | null, to = new Date(), options: InteropOptions = {}): Promise<InteropResult> {
  const window = [from ? from.toISOString() : null, to.toISOString()];
  const products = (await db.query('SELECT v.sku,p.name,v.options,v.barcode FROM variants v JOIN products p ON p.id=v.product_id ORDER BY v.sku')).rows as ProductRow[];
  const sales = (await db.query("SELECT s.id,s.channel,e.order_number,s.created_at FROM sales s LEFT JOIN external_orders e ON e.sale_id=s.id WHERE ((s.channel='website' AND s.status='paid') OR (s.channel='trendyol' AND s.status='confirmed')) AND ($1::timestamptz IS NULL OR s.created_at>=$1) AND s.created_at<$2 ORDER BY s.created_at,s.id", window)).rows as SaleRow[];
  const ids = sales.map(s => s.id);
  const lines = ids.length ? (await db.query(`SELECT l.sale_id,v.sku,p.name AS product_name,l.quantity,l.unit_price_cents,v.vat_rate FROM sale_lines l JOIN variants v ON v.id=l.variant_id JOIN products p ON p.id=v.product_id JOIN sales s ON s.id=l.sale_id WHERE s.channel='website' AND l.sale_id=ANY($1::uuid[])
    UNION ALL
    SELECT o.sale_id,v.sku,p.name,o.applied_quantity,o.unit_price_cents,v.vat_rate FROM external_order_lines o JOIN variants v ON v.id=o.variant_id JOIN products p ON p.id=v.product_id WHERE o.applied_quantity>0 AND o.sale_id=ANY($1::uuid[])
    ORDER BY 1,2`, [ids])).rows as LineRow[] : [];
  return buildInteropBundle({ generatedAt: new Date(), products, sales, lines }, options);
}
