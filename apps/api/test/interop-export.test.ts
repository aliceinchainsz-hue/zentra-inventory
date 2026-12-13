import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { apiRoot } from '../src/config.js';
import { buildInteropBundle, contractLine, contractText, fixed, interopCsv, istanbulDate, INTEROP_VERSION, PARTY_NAMES, PRODUCT_CSV_HEADER, PRODUCT_CSV_HEADER_BARCODE, SALES_CSV_HEADER, type InteropOptions } from '../src/interop-export.js';

export function sampleBundle(options: InteropOptions = {}) {
  return buildInteropBundle({ generatedAt: new Date('2026-12-01T09:00:00Z'),
    products: [{ sku: 'TSHIRT-RED-M', name: 'Basic T-shirt', options: { color: 'Red', size: 'M' }, barcode: '8690000000012' }, { sku: 'MUG-01', name: '=Kupa, "beyaz"', options: {}, barcode: 'MUG-INTERNAL' }, { sku: 'bad sku!', name: 'x', options: {}, barcode: '12345678' }],
    sales: [{ id: '0f0c2a9e-1111-4c4c-9999-000000000001', channel: 'website', order_number: null, created_at: '2026-11-30T22:30:00Z' },
            { id: '0f0c2a9e-1111-4c4c-9999-000000000002', channel: 'trendyol', order_number: '10293847', created_at: '2026-12-01T10:00:00Z' }],
    lines: [{ sale_id: '0f0c2a9e-1111-4c4c-9999-000000000001', sku: 'TSHIRT-RED-M', product_name: 'Basic T-shirt', quantity: 3, unit_price_cents: 19990, vat_rate: 20 },
            { sale_id: '0f0c2a9e-1111-4c4c-9999-000000000001', sku: 'MUG-01', product_name: '=Kupa, "beyaz"', quantity: 1, unit_price_cents: 9999, vat_rate: 10 },
            { sale_id: '0f0c2a9e-1111-4c4c-9999-000000000002', sku: 'bad sku!', product_name: 'Service', quantity: 2, unit_price_cents: 100, vat_rate: 0 }] }, options);
}

test('contract line amounts follow the consumer rule from a VAT-inclusive kuruş price', () => {
  const line = contractLine(3, 19990, 20);
  assert.equal(line.unitPrice, '166.5833'); assert.equal(line.quantity, '3.000'); assert.equal(line.taxRate, '20.00');
  assert.equal(line.net, '499.75'); assert.equal(line.tax, '99.95'); assert.equal(line.total, '599.70');
  assert.equal(contractLine(1, 100, 0).total, '1.00');
  assert.equal(fixed(5n, 2), '0.05');
  assert.throws(() => contractLine(0, 1, 20)); assert.throws(() => contractLine(1, 1, 101));
});
test('contract text, dates and codes are normalized to the contract rules', () => {
  assert.equal(contractText('  =SUM(A1)  '), "'=SUM(A1)"); assert.equal(contractText('a\u0007b'), 'a b');
  assert.equal(istanbulDate('2026-11-30T22:30:00Z'), '2026-12-01');
  const { bundle, warnings } = sampleBundle();
  assert.equal(bundle.version, INTEROP_VERSION);
  assert.deepEqual(Object.keys(bundle).sort(), ['format', 'generatedAt', 'products', 'salesDocuments', 'source', 'version']);
  assert.deepEqual(bundle.products.map(p => p.code), ['TSHIRT-RED-M', 'MUG-01']);
  assert.equal(bundle.products[0]!.name, 'Basic T-shirt - Red / M');
  assert.match(warnings.join('\n'), /bad sku!/);
  const [web, ty] = bundle.salesDocuments;
  assert.equal(web!.number, 'WEB-0f0c2a9e-1111-4c4c-9999-000000000001'); assert.equal(web!.partyCode, 'WEB'); assert.equal(web!.date, '2026-12-01');
  assert.equal(ty!.number, 'TY-10293847'); assert.equal(ty!.partyCode, 'TRENDYOL'); assert.equal(ty!.lines[0]!.productCode, undefined);
  assert.equal(bundle.products[0]!.barcode, '8690000000012'); assert.equal(bundle.products[1]!.barcode, undefined);
  assert.match(warnings.join('\n'), /MUG-01: barcode not exported/);
  assert.equal(web!.partyName, PARTY_NAMES.website); assert.equal(ty!.partyName, PARTY_NAMES.trendyol);
  const csv = interopCsv(bundle);
  assert.equal(csv['products.csv'].split('\r\n')[0], PRODUCT_CSV_HEADER_BARCODE.map(h => '"' + h + '"').join(','));
  assert.equal(csv['sales.csv'].split('\r\n')[0], SALES_CSV_HEADER.map(h => '"' + h + '"').join(','));
});

// Cross-project contract test: validates Inventory output with Zentra Finance's own
// validator (read-only import). Skipped when the Finance checkout is not present.
const financeDir = resolve(process.env.ZENTRA_FINANCE_DIR ?? resolve(apiRoot, '../../../zentra-finance'));
const financeModule = resolve(financeDir, 'src/core/interop.mjs');
const financeMoney = resolve(financeDir, 'src/core/money.mjs');
test('Zentra Finance validateInteropBundle accepts the Inventory bundle and its CSV round-trip', { skip: existsSync(financeModule) ? false : 'Zentra Finance checkout not found (set ZENTRA_FINANCE_DIR)' }, async () => {
  const finance = await import(pathToFileURL(financeModule).href) as { validateInteropBundle(b: unknown): any; bundleFromCsv(i: { productsCsv: string; salesCsv: string; source?: string }): any; PRODUCT_CSV_HEADER: string[]; PRODUCT_CSV_HEADER_BARCODE: string[]; SALES_CSV_HEADER: string[]; INTEROP_VERSION: number };
  const money = await import(pathToFileURL(financeMoney).href) as { calculateLines(lines: unknown[]): { net: bigint; tax: bigint; total: bigint } | any };
  assert.equal(finance.INTEROP_VERSION, INTEROP_VERSION);
  assert.deepEqual([...finance.PRODUCT_CSV_HEADER], [...PRODUCT_CSV_HEADER]); assert.deepEqual([...finance.PRODUCT_CSV_HEADER_BARCODE], [...PRODUCT_CSV_HEADER_BARCODE]); assert.deepEqual([...finance.SALES_CSV_HEADER], [...SALES_CSV_HEADER]);
  const { bundle } = sampleBundle();
  const normalized = finance.validateInteropBundle(structuredClone(bundle));
  assert.deepEqual(normalized, bundle, 'Inventory output is already in the normalized contract form');
  for (const doc of bundle.salesDocuments) {
    const calc = money.calculateLines(doc.lines.map(l => ({ description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, taxRate: l.taxRate })));
    const cents = (v: string) => BigInt(v.replace('.', ''));
    doc.lines.forEach((line, i) => { assert.equal(calc.lines[i].net, cents(line.net)); assert.equal(calc.lines[i].tax, cents(line.tax)); assert.equal(calc.lines[i].total, cents(line.total)); });
    assert.equal(calc.total, cents(doc.total), 'Finance own exact line calculation equals the bundle (no PREVIEW mismatch)');
  }
  const csv = interopCsv(bundle);
  const fromCsv = finance.bundleFromCsv({ productsCsv: csv['products.csv'], salesCsv: csv['sales.csv'], source: 'zentra-inventory' });
  // sales.csv has no partyName column (Finance contract), so the CSV path carries everything except partyName.
  assert.deepEqual(fromCsv.products, bundle.products); assert.deepEqual(fromCsv.salesDocuments, bundle.salesDocuments.map(({ partyName: _omit, ...doc }) => doc));
  const strict = sampleBundle({ strictV1: true }).bundle;
  assert.ok(strict.products.every(p => p.barcode === undefined) && strict.salesDocuments.every(d => d.partyName === undefined));
  assert.deepEqual(finance.validateInteropBundle(structuredClone(strict)), strict);
  assert.equal(interopCsv(strict)['products.csv'].split('\r\n')[0], PRODUCT_CSV_HEADER.map(h => '"' + h + '"').join(','));
});
