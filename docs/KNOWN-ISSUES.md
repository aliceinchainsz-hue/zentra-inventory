# Known issues and technical notes

## INV-005 — Website vs. Trendyol price (resolved in 0.2.0)
- `variants` stores two price pairs: website (`price_cents`, `list_price_cents`) and
  marketplace (`trendyol_price_cents`, `trendyol_list_price_cents`).
- Migration 018 adds an explicit per-variant policy `variants.trendyol_price_linked`:
  - **linked** (default): the single price editor (`price-updates.ts`) moves the Trendyol pair
    together with the website pair and queues one marketplace price job.
  - **independent**: the Trendyol pair is managed separately. A website-only edit leaves it
    unchanged and queues **no** marketplace price job (no no-op sends); the result carries
    `trendyolPrice: "independent"`.
- Existing variants whose two pairs already differed are migrated as `independent`, so no
  intentional marketplace price changes on upgrade.
- The platform and bulk price editors set the policy from what they write
  (equal pairs → linked, different pairs → independent).
- Managed products keep their migration 016 trigger (pairs always equal).
- The policy can be set directly: PATCH /api/variants/:id/trendyol-price-policy {"linked": true|false}
  (console product edit screen). Linking copies the website pair and queues one price job.
- Tests: price-updates.test.ts, shortfalls-price-policy.test.ts (PostgreSQL).

## INV-002 — Negative stock rule (resolved in 0.2.0)
- Rule, on **every** path: physical balance never goes below zero. Enforced by the database
  (CHECK (balance >= 0), migration 019) and by the application.
- A sale that already happened (marketplace order, late website payment) and exceeds physical
  stock debits only what physically exists; the missing quantity is an **open stock shortfall**
  on the review record: stock_issues.shortfall_quantity (total missing) and
  stock_issues.shortfall_settled (covered so far). The variant is suspended (sellable = 0).
- Paths: manual stock-out refuses; legacy and managed Trendyol orders and the website late
  payment (checkout.ts, paid_stock_shortfall) record shortfalls.
- Closing: received stock is first booked normally (goods receipt / count), then the shortfall is
  settled explicitly (POST /api/inventory/shortfalls/:id/settle, console "Stok açıkları"), which
  appends a shortfall_settled ledger movement. A review with an open shortfall can only be
  resolved after settlement or with an explicit, audited write-off (writeOff: true).
- Upgrade: migration 019 converts existing negative balances into open shortfalls with a
  shortfall_reclassified ledger movement (balance -> 0, quantity preserved, variant suspended).
- Tests: orders, core, goods-receipts, receipt-history, staff-lists, migration-019,
  shortfalls-price-policy (apps/api/test).

## INV-006 — Test infrastructure
- Root `npm test` is a cross-platform Node runner (`scripts/run-unit-tests.mjs`).
- `npm run test:integration` boots two throw-away local PostgreSQL clusters and runs every API
  test file against its own freshly migrated database (`scripts/test-integration.mjs`).
- Three storefront browser groups (`closed-store-preview`, `inventory-console-preview`,
  `integrated-preview-contract` closed mode) need the separate public storefront build, which is
  not part of this repository; the runner reports them as skipped with that reason.
- `scripts/update-backup-pins.mjs` refreshes the backup-proof source pins after a reviewed
  change; `backup-pins.test.ts` fails when they are stale.
- Legacy Windows/PowerShell operational scripts remain under `scripts/` and `scripts/local/`.
