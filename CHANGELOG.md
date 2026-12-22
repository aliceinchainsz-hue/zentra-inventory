# Changelog
All notable changes are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.3.2] - 2026-12-22

### Changed
- Use the official Zentra Hub Z mark and favicon on sign-in, setup and the console.
- Center account creation and sign-in in the matching Hub glass style; preserve all existing credentials, validation and local setup policies.

## [0.3.1] - 2026-12-22

### Changed
- Apply Zentra Hub-inspired smoked glass, cool contrast, compact tables and forms, and a single sliding navigation lens to the console. Preserve current workflow, terminology and data handling.
- Follow the system reduced-motion preference and ship new screenshots using synthetic data only.

### Security and maintenance
- Pin external CI actions, avoid persisting checkout credentials, configure dependency-update checks and document the release gates and private vulnerability reporting.
- Update Next.js to 16.4.5, Zod to 4.6.6 and the Nest Express adapter to 12.7.4 (Multer 2.5.0).

### Compatibility
- No database migration, API shape change, marketplace activation, or live data migration is included.
- The repository distributes source. Existing setup and recovery instructions still apply.

## [0.3.0] - 2026-12-14
### Added
- Purchase (reorder) suggestions (target 0.3.0): GET /api/inventory/operations/reorder?coverDays=30&lookbackDays=30
  suggests, per supplier, how much to order so each variant reaches its critical quantity plus the expected demand
  for coverDays (sales outflow of the last lookbackDays), rounded up to whole packages, with an estimated cost from
  the unit cost. Read-only (READ ONLY transaction, no writes), rule REORDER-COVER-v1, pure planner in
  apps/api/src/reorder-plan.ts. Console: "Satın alma önerileri" panel on the inventory operations page with a
  copyable per-supplier list.
- Supplier master data (target 0.3.0): forward-only migration 020 adds inventory_suppliers, backfilled with one
  record per distinct existing supplier text (trimmed, case-insensitive), and inventory_variant_details.supplier_id,
  kept in step with the free text by a trigger. API: GET/POST /api/inventory/suppliers, PATCH .../:id (rename
  propagates to linked variants, audited), POST .../:id/delete (unused only). Variant details accept an optional
  supplierId while plain text keeps working. Reorder suggestions and stock valuation group by supplier record when
  linked. CSV/XLSX export writes the supplier name. Console: Tedarikçiler panel and a supplier picker (datalist) in
  variant details. Backup/recovery table inventories include the new table. Integration tests cover the migration
  backfill on legacy data and the supplier API end to end.
- Stock valuation (target 0.3.0): GET /api/inventory/operations/valuation values physical stock at the unit cost
  stored in variant details, per variant and supplier, plus value at website price; variants without a unit cost
  are reported separately instead of as zero. Read-only (READ ONLY transaction), rule STOCK-VALUE-UNIT-COST-v1,
  pure calculation in apps/api/src/stock-valuation.ts. Console: "Stok değeri" panel on the inventory operations page.
- docs/API.md: HTTP API reference with conventions, areas and a table of all routes generated from the controller
  decorators (scripts/api-routes.mjs --write); apps/api/test/api-docs.test.ts fails when the table is stale.
- Tests: planner unit tests, a PostgreSQL integration test (lookback window, package rounding, no writes) and a
  console response-parser test.

### Fixed (CI and robustness, since 0.2.0)
- CI: canonical temporary paths in the Windows file tests; GitHub Actions updated to v5.
- Desktop launcher: accepts any Desktop folder inside the current user profile; launcher test fixtures start from
  the canonical temporary directory.
- Local scripts: neutral identifier names; stop-local.ps1 uses ASCII punctuation so Windows PowerShell 5.1 parses
  the BOM-less file.
- Privacy scan: also flags legacy prefixed identifiers.

## [0.2.0] - 2026-12-14
First stable 0.2 release. It contains everything in 0.2.0-rc.1 and 0.2.0-rc.2 plus:
### Changed
- Console: `app/page.tsx` (563 lines) split into `use-page-controller.tsx`, `use-session-actions.ts`, `use-focus-return.ts`, `use-legacy-dialogs.ts`, `page-model.ts`, `page-ui.tsx`, `login.tsx` and `stock-dialog.tsx`; every file is at most 171 lines. Behaviour and DOM are unchanged.
### Fixed
- `lib/receipt-history-read.ts` defaults to the relative `/api` like `lib/api.ts`; no console source falls back to `127.0.0.1` any more.
### Added
- Console API errors: Turkish status messages for 400/401/403/404/409/413/429/5xx and network failures; readable server messages and code-based translations are kept, raw machine codes (for example `WEBSITE_*`) show a general message with the code as a short detail.
- README: one-command start, console screenshots with synthetic demo data (`scripts/capture-readme-screenshots.mjs`).
- docs/PUBLISHING.md: OWNER placeholder list with file:line, replacement steps and the repository-URL privacy exception; orphan single-commit release rehearsal.
### Removed
- Removed unmaintained legacy scripts (`scripts/legacy/`); they were not used by tests or CI.

## [0.2.0-rc.2] - 2026-12-13
### Fixed
- Trendyol credential entry and receipt-history reads fell back to `http://127.0.0.1:4100/api` when `NEXT_PUBLIC_API_URL` was unset, so a default build (relative `/api`) never offered secure credential entry; they now use `/api` like the rest of the console.
- Stale e2e expectations inherited from the initial release (company region name, required brand field in the product wizard and create outcome).
### Changed
- The six API-only closed-store preview cases moved to `closed-store-preview-api.test.ts` and run in the default integration suite without a storefront build.
- CI e2e is a matrix: `application` (synthetic API URL) and `secure-entry` (relative `/api` behind the specs' intercepted `https://` origin).
- docs/INTEROP_FORMAT.md: explicit proposal to Finance for a `sales.csv` `partyName` column and a product-level `taxRate`.

## [0.2.0-rc.1] - 2026-12-13
### Added
- Console **Stock shortfalls** panel and API (GET /api/inventory/shortfalls, POST /api/inventory/shortfalls/:id/settle): settle from stock after a goods receipt or write off with an audited reason.
- Trendyol price policy (linked / independent) settable in the price editor and via PATCH /api/variants/:id/trendyol-price-policy.
- `npm run privacy` privacy scan (machine paths, SIDs, phone numbers, personal e-mail domains, seller/brand ids) with an explicit allowlist; runs in CI.
- Dockerfile.production (compiled API + built console) and a startup warning when the API listens on all interfaces.
- Cross-project interop test against Zentra Finance's validator; PostgreSQL interop test with real sales.
- docs/README.md index, docs/BACKUP_PROOF.md, docs/PUBLISHING.md, docs/history/.
### Changed
- **Breaking (interop):** `npm run export:interop` now emits the Zentra Finance `zentra-interop` v1 contract (products + salesDocuments, net 4-decimal unit prices, two CSV files). See docs/INTEROP_FORMAT.md.
- Late website payments no longer push stock below zero; the missing quantity becomes an open shortfall (INV-002). Migration 019 reclassifies negative balances and adds CHECK (balance >= 0).
- Resolving a stock review with an open shortfall requires settlement or an explicit write-off.
- Unmaintained Windows acceptance scripts moved to scripts/legacy/; README (EN/TR) rewritten for parity.
### Fixed
- Console build/dev inside Docker: Turbopack now resolves `next` from the workspace root.
- Developer machine paths and a machine SID removed from scripts and tests.

### Earlier changes after 0.1.0
### Added
- `npm run test:integration`: PostgreSQL integration suite on throw-away local clusters.
- `docker compose up` stack (PostgreSQL + API + Console) and cross-platform `npm run setup` / `npm run dev`.
- `zentra-interop` v1 export (`npm run export:interop`, JSON + CSV) for Zentra Finance.
- Per-variant Trendyol price policy (linked / independent), migration 018 (INV-005).
- Open stock shortfall quantity on review records, migration 017 (INV-002).
- GitHub issue/PR templates, Code of Conduct, architecture overview, CI integration jobs.
### Changed
- Legacy Trendyol order ingestion no longer pushes physical stock below zero (INV-002).
- Website-only price edits on independent variants no longer queue a no-op marketplace price job.
### Fixed
- ProductCreate batch results without an explicit status go to manual review instead of success.
- Stale backup-proof source pins; `scripts/update-backup-pins.mjs` + test guard.

## [0.1.0] - 2026-12-13
- Initial open-source release.
