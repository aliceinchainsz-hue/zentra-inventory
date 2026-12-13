# Zentra interop v1 — Inventory producer

Zentra Inventory exports data in the **zentra-interop v1** contract owned by **Zentra Finance**
(Finance: `docs/INTEROP_FORMAT.md`, `src/core/interop.mjs`). Finance is the source of truth; Inventory
produces exactly that shape, adds no fields and is verified against Finance's own validator.

```bash
npm run export:interop -- --from 2026-12-01 --to 2027-01-01 > bundle.json
npm run export:interop -- --csv ./interop-out     # bundle.json + products.csv + sales.csv
```
Warnings (skipped rows) are printed to stderr. Import the bundle in Finance with preview → apply.

## Shape (summary of the Finance contract)
```json
{ "format": "zentra-interop", "version": 1, "generatedAt": "…", "source": "zentra-inventory",
  "products": [ { "code": "TSHIRT-RED-M", "name": "Basic T-shirt - Red / M", "unit": "adet" } ],
  "salesDocuments": [ { "number": "WEB-<sale id>", "date": "2026-12-01", "partyCode": "WEB", "currency": "TRY",
    "lines": [ { "lineNo": 1, "productCode": "TSHIRT-RED-M", "description": "Basic T-shirt",
                 "quantity": "3.000", "unitPrice": "166.5833", "taxRate": "20.00",
                 "net": "499.75", "tax": "99.95", "total": "599.70" } ],
    "net": "499.75", "tax": "99.95", "total": "599.70" } ] }
```
Strict: unknown fields are rejected. Money/quantity/rate are decimal **strings**
(quantity 3, unitPrice 4, taxRate 2, amounts 2 decimals).

CSV: `products.csv` = `code,name,unit`; `sales.csv` =
`documentNumber,date,partyCode,currency,lineNo,productCode,description,quantity,unitPrice,taxRate,net,tax,total`
(every cell quoted, CRLF, exact header).

## How Inventory maps its data
| Contract | Inventory source |
|---|---|
| `products[].code` | variant SKU (variants whose SKU is not a valid contract code `[A-Za-z0-9][A-Za-z0-9._-/]{0,63}` are skipped with a warning; their lines become service lines) |
| `products[].name` | product name + option values (`Basic T-shirt - Red / M`), control chars removed, leading `= + @` prefixed with `'` |
| `products[].unit` | `adet` |
| `salesDocuments[]` | finalized sales only: website `paid`, Trendyol `confirmed` (`needs_review`, pending, failed, cancelled are not exported) |
| `number` | `WEB-<sale uuid>` or `TY-<Trendyol order number>` (falls back to `TY-<sale uuid>`) |
| `partyCode` | `WEB` or `TRENDYOL` — create these two customer accounts in Finance before importing |
| `date` | sale creation day in Europe/Istanbul |
| line quantity | website: sale line quantity; Trendyol: applied (confirmed) quantity |
| `unitPrice` | Inventory prices are **VAT-inclusive kuruş**; net unit price = round(gross × 100 / (100 + VAT), 4 decimals) |
| `net`, `tax`, `total` | computed with Finance's own rule: net = round(quantity × unitPrice), tax = round(net × rate) (half-up), so Finance's exact recalculation always matches |

Because the contract carries a net unit price with 4 decimals, a line total can differ from the original
VAT-inclusive Inventory amount by at most 1 kuruş per line. The tests pin this behaviour.

## Verification
- `apps/api/test/interop-export.test.ts`: unit tests plus a **cross-project test** that imports Finance's
  `validateInteropBundle`, `bundleFromCsv` and `calculateLines` (read-only) and checks the bundle, the CSV
  round-trip and every line amount. Skipped when `../zentra-finance` (or `ZENTRA_FINANCE_DIR`) is absent.
- `apps/api/test/interop-export-pg.test.ts`: PostgreSQL test with a real website sale and a Trendyol order
  ingested through `OrderService`, validated with Finance's validator.

## Proposed for a future contract version (not in v1)
Inventory data that the Finance v1 contract cannot carry yet:
1. `products[].barcode` (Finance's import already has a barcode matching step but v1 has no field).
2. `products[].taxRate` (default VAT per product; today only per line).
3. `stockMovements[]` (signed quantity, kind, reference) for stock valuation in Finance.
4. A document `channel`/`externalReference` field instead of encoding the channel in `number`/`partyCode`.
5. Gross (VAT-inclusive) unit price option to avoid the ≤1 kuruş net-price rounding.

## Optional fields (Finance 0.14.0-rc.1+, sent by default since Inventory 0.2.0-rc.2)

| Field | Inventory source | Rule |
| --- | --- | --- |
| `products[].barcode` | `variants.barcode` | Sent only when it is an 8-14 digit GTIN/EAN/UPC and unique in the bundle; otherwise omitted with a warning (internal or alphanumeric barcodes stay in Inventory). |
| `salesDocuments[].partyName` | channel | Channel display name (`Web mağaza müşterileri`, `Trendyol müşterileri`). Buyer names are personal data and are **never** exported. Finance uses it only with `createMissingParties`. |
| `products.csv` 4th column `barcode` | - | Written only when at least one product has a barcode (Finance picks the header by column count). `sales.csv` has no `partyName` column, so the CSV path does not carry it. |

`npm run export:interop -- --strict-v1` omits both optional fields for Finance readers older than
0.14.0-rc.1. The cross-project test validates both modes with Finance's current validator.

Still proposed to Finance: product-level `taxRate` (today only per sales line) and a
`stockMovements` section (receipts, adjustments, shortfall settlements) so Finance can reconcile stock.

## Proposal to Finance: `sales.csv` partyName and product `taxRate`

This is a proposal only. Finance code is untouched and v1 stays valid without it.

1. **`sales.csv` column `partyName`** (optional, last column, UTF-8, at most 120 characters, empty when unknown).
   Inventory already sends `partyName` on JSON sales lines. The CSV export would carry the same value, so a
   spreadsheet import keeps the customer or marketplace label. Readers that do not know the column ignore it; `--strict-v1` omits it.
2. **Product-level `taxRate`** (optional decimal percentage string such as `"20"`, on `products[]`).
   Today the rate exists only per sales line. A product default lets Finance pre-fill purchases and price lists.
   A sales-line rate still wins when the two differ. Inventory would send it only when the product has an explicit rate.

Acceptance on the Finance side: the validator accepts both fields as optional, rejects a non-numeric `taxRate`
or a `partyName` over the length limit, and the cross-project test covers files with and without them.
