# HTTP API reference

Zentra Inventory exposes a JSON REST API from the NestJS app in apps/api (default http://127.0.0.1:4100).
The route table below is generated from the controller decorators by scripts/api-routes.mjs and checked
by apps/api/test/api-docs.test.ts, so it cannot silently drift from the code.

## Conventions
- **Session:** POST /api/auth/login sets an httpOnly session cookie; GET /api/auth/me returns the user and
  the CSRF token. Requests that change data send the token in X-CSRF-Token. First start: POST
  /api/auth/setup with the one-time setup token (SETUP_TOKEN_FILE) creates the first administrator.
- **Permissions:** roles admin / operator / viewer plus per-user capability overrides
  (PATCH /api/users/:id/permissions). Handlers re-check the capability inside the database transaction.
- **Idempotency:** stock, price, catalog and order operations take an Idempotency-Key header; a replay with
  the same key returns the original receipt, and the matching .../attempt route reads it back.
- **Optimistic concurrency:** edits carry the record version; a stale version returns 409.
- **Errors:** {"statusCode":400,"message":"..."}; validation errors list the failing fields (zod).
- **Money:** integer cents (priceCents, unitCostCents). **Stock:** integer units; physical balance never
  goes below zero (see docs/KNOWN-ISSUES.md, INV-002).
- **Rate limits:** login/setup, image upload, backups and credential entry are rate limited.
- **Public routes:** /api/health, /api/auth/* and the storefront routes /api/store/* do not require a
  session (they apply their own checks). Every other route requires a signed-in user.

## Areas
| Area | Prefix | What it covers |
|---|---|---|
| Auth and users | /api/auth, /api/users | Login, first setup, session, user access and capabilities |
| Catalog | /api/products, /api/variants, /api/media | Products, variants, prices, bulk edit, publication, channel content, images |
| Inventory | /api/inventory | Stock list, lookup, movements, goods receipts, adjustments, allocation, safety stock, issues, shortfalls |
| Inventory operations | /api/inventory/operations | Barcode lookup, variant details, manual sales, returns, picking, CSV/XLSX import-export, critical stock, **reorder suggestions**, **stock valuation** |
| Orders | /api/orders | Order list, review queue, operations |
| Channels / sync | /api/sync, /api/settings | Marketplace sync jobs, taxonomy, failures, runtime and credential vault |
| Storefront | /api/store | Public catalog, cart products, checkout |
| Backups | /api/backups | Local backups, restore upload |

## Reports added in 0.3.0 (Unreleased)
- **GET /api/inventory/operations/reorder?coverDays=30&lookbackDays=30** - per supplier, the quantity that
  brings each variant to critical quantity + expected demand (sales of the last lookbackDays scaled to
  coverDays), rounded up to whole packages, with estimated cost. coverDays 1-365, lookbackDays 7-365.
- **GET /api/inventory/operations/valuation** - physical balance x unit cost (variant details) per variant
  and supplier, plus value at website price; variants without a unit cost are counted separately
  (uncostedVariants / uncostedUnits) instead of being valued at zero. Read-only.

## Suppliers (0.3.0, Unreleased)
Supplier master data lives in inventory_suppliers (migration 020, forward-only). The free-text
details.supplier field is kept for compatibility: whenever its trimmed text matches a supplier name
(case-insensitive) the variant is linked to that supplier (details.supplierId); a database trigger keeps
the link in step on every write path, including imports and direct SQL. Migration 020 created one supplier
per distinct existing name and linked the matching variants without changing their text or version.
- **GET /api/inventory/suppliers[?includeInactive=true]** - {suppliers:[{id,name,note,active,version,variants,
  updatedAt}],truncated}; variants = number of linked variants. Active suppliers only by default.
- **POST /api/inventory/suppliers** {name,note?} - catalog.edit. Name trimmed, 1-200 characters, no control
  characters, unique case-insensitively (409 SUPPLIER_NAME_TAKEN). Existing variants whose text matches are linked.
- **PATCH /api/inventory/suppliers/:id** {version,name?,note?,active?} - catalog.edit, optimistic version
  (409 SUPPLIER_CHANGED). A rename rewrites the supplier text of linked variants and raises their details
  version (audited). Deactivated suppliers stay linked but cannot be newly assigned.
- **POST /api/inventory/suppliers/:id/delete** {version} - only when no variant is linked
  (409 SUPPLIER_IN_USE otherwise; deactivate instead).
- **PATCH /api/inventory/operations/variants/:id/details** additionally accepts supplierId (uuid|null).
  With an id the stored text becomes the supplier's exact name (400 SUPPLIER_NOT_FOUND / SUPPLIER_INACTIVE /
  SUPPLIER_NAME_MISMATCH when the text names another supplier). Plain text without an id still works.
- **Reports:** reorder and valuation groups carry supplierId and group by supplier record when linked,
  otherwise by the trimmed text. **CSV/XLSX export** writes the supplier name (the record's name when linked).
  CSV/XLSX import creates products and does not set supplier details (unchanged).

## All routes
<!-- routes:begin (generated by scripts/api-routes.mjs) -->

| Method | Path | Handler | Auth | Source |
|---|---|---|---|---|
| GET | /api/audit | auditLog | session | apps/api/src/main.ts |
| POST | /api/auth/login | login | public (own checks) | apps/api/src/main.ts |
| POST | /api/auth/logout | logout | public (own checks) | apps/api/src/main.ts |
| GET | /api/auth/me | me | public (own checks) | apps/api/src/main.ts |
| POST | /api/auth/setup | setup | public (own checks) | apps/api/src/main.ts |
| GET | /api/auth/status | status | public (own checks) | apps/api/src/main.ts |
| GET | /api/backups | list | session | apps/api/src/local-backups-controller.ts |
| POST | /api/backups | backup | session | apps/api/src/local-backups-controller.ts |
| GET | /api/backups/:id | status | session | apps/api/src/local-backups-controller.ts |
| GET | /api/backups/:id/download | download | session | apps/api/src/local-backups-controller.ts |
| POST | /api/backups/:id/open | open | session | apps/api/src/local-backups-controller.ts |
| POST | /api/backups/restore-upload | restore | session | apps/api/src/local-backups-controller.ts |
| GET | /api/backups/status | available | session | apps/api/src/local-backups-controller.ts |
| GET | /api/company/profile | companyProfile | session | apps/api/src/main.ts |
| GET | /api/dashboard | dashboard | session | apps/api/src/main.ts |
| GET | /api/health | health | public (own checks) | apps/api/src/main.ts |
| POST | /api/inventory/:id/adjust | adjust | session | apps/api/src/main.ts |
| POST | /api/inventory/:id/allocate | allocate | session | apps/api/src/main.ts |
| POST | /api/inventory/:id/safety | safety | session | apps/api/src/main.ts |
| GET | /api/inventory/external-drafts | list | session | apps/api/src/external-products-controller.ts |
| GET | /api/inventory/external-drafts/:id | detail | session | apps/api/src/external-products-controller.ts |
| PATCH | /api/inventory/external-drafts/:id | complete | session | apps/api/src/external-products-controller.ts |
| POST | /api/inventory/external-drafts/:id/accept | accept | session | apps/api/src/external-products-controller.ts |
| POST | /api/inventory/external-drafts/read | read | session | apps/api/src/external-products-controller.ts |
| GET | /api/inventory/external-drafts/reads/:key | readReceipt | session | apps/api/src/external-products-controller.ts |
| GET | /api/inventory/issues | issues | session | apps/api/src/main.ts |
| POST | /api/inventory/issues/:id/resolve | resolve | session | apps/api/src/main.ts |
| GET | /api/inventory/lookup | receiptLookup | session | apps/api/src/main.ts |
| GET | /api/inventory/movements | movements | session | apps/api/src/main.ts |
| GET | /api/inventory/operations/attempts/:operation/:target/:key | attempt | session | apps/api/src/inventory-operations-controller.ts |
| GET | /api/inventory/operations/critical | critical | session | apps/api/src/inventory-operations-controller.ts |
| POST | /api/inventory/operations/export | export | session | apps/api/src/inventory-operations-controller.ts |
| POST | /api/inventory/operations/export/xlsx | xlsxExport | session | apps/api/src/inventory-operations-controller.ts |
| POST | /api/inventory/operations/import/commit | commit | session | apps/api/src/inventory-operations-controller.ts |
| POST | /api/inventory/operations/import/errors | errors | session | apps/api/src/inventory-operations-controller.ts |
| POST | /api/inventory/operations/import/errors/xlsx | xlsxErrors | session | apps/api/src/inventory-operations-controller.ts |
| POST | /api/inventory/operations/import/preview | preview | session | apps/api/src/inventory-operations-controller.ts |
| GET | /api/inventory/operations/import/template | template | session | apps/api/src/inventory-operations-controller.ts |
| GET | /api/inventory/operations/import/template/xlsx | xlsxTemplate | session | apps/api/src/inventory-operations-controller.ts |
| POST | /api/inventory/operations/import/xlsx/commit | xlsxCommit | session | apps/api/src/inventory-operations-controller.ts |
| POST | /api/inventory/operations/import/xlsx/preview | xlsxPreview | session | apps/api/src/inventory-operations-controller.ts |
| GET | /api/inventory/operations/lookup | lookup | session | apps/api/src/inventory-operations-controller.ts |
| POST | /api/inventory/operations/manual-sales | manualSale | session | apps/api/src/inventory-operations-controller.ts |
| GET | /api/inventory/operations/orders/:id/picking | picking | session | apps/api/src/inventory-operations-controller.ts |
| POST | /api/inventory/operations/orders/:id/scan | scan | session | apps/api/src/inventory-operations-controller.ts |
| GET | /api/inventory/operations/reorder | reorder | session | apps/api/src/inventory-operations-controller.ts |
| POST | /api/inventory/operations/returns | inspect | session | apps/api/src/inventory-operations-controller.ts |
| POST | /api/inventory/operations/returns/:id/release | release | session | apps/api/src/inventory-operations-controller.ts |
| POST | /api/inventory/operations/stock | stock | session | apps/api/src/inventory-operations-controller.ts |
| GET | /api/inventory/operations/valuation | valuation | session | apps/api/src/inventory-operations-controller.ts |
| PATCH | /api/inventory/operations/variants/:id/details | details | session | apps/api/src/inventory-operations-controller.ts |
| POST | /api/inventory/receipts | goodsReceipt | session | apps/api/src/main.ts |
| GET | /api/inventory/receipts/:id | goodsReceiptHistory | session | apps/api/src/main.ts |
| GET | /api/inventory/receipts/attempt | receiptAttempt | session | apps/api/src/main.ts |
| GET | /api/inventory/shortfalls | shortfalls | session | apps/api/src/main.ts |
| POST | /api/inventory/shortfalls/:id/settle | settleShortfall | session | apps/api/src/main.ts |
| GET | /api/inventory/stock | stockList | session | apps/api/src/main.ts |
| GET | /api/inventory/suppliers | list | session | apps/api/src/suppliers-controller.ts |
| POST | /api/inventory/suppliers | create | session | apps/api/src/suppliers-controller.ts |
| PATCH | /api/inventory/suppliers/:id | update | session | apps/api/src/suppliers-controller.ts |
| POST | /api/inventory/suppliers/:id/delete | remove | session | apps/api/src/suppliers-controller.ts |
| POST | /api/media/images | uploadImage | session | apps/api/src/main.ts |
| GET | /api/orders | orders | session | apps/api/src/main.ts |
| GET | /api/orders/:id | order | session | apps/api/src/main.ts |
| GET | /api/orders/:id/operations | saleOperations | session | apps/api/src/main.ts |
| PATCH | /api/orders/:id/operations | saveSaleOperations | session | apps/api/src/main.ts |
| GET | /api/orders/:id/operations/attempt | saleOperationsAttempt | session | apps/api/src/main.ts |
| GET | /api/orders/review | orderReview | session | apps/api/src/main.ts |
| GET | /api/products | products | session | apps/api/src/main.ts |
| POST | /api/products | create | session | apps/api/src/main.ts |
| GET | /api/products/:id | product | session | apps/api/src/main.ts |
| PATCH | /api/products/:id | edit | session | apps/api/src/main.ts |
| POST | /api/products/:id/archive | archive | session | apps/api/src/main.ts |
| PATCH | /api/products/:id/channel-content | channelContent | session | apps/api/src/main.ts |
| GET | /api/products/:id/channel-content/attempt | channelContentAttempt | session | apps/api/src/main.ts |
| GET | /api/products/:id/edit/attempt | productEditAttempt | session | apps/api/src/main.ts |
| POST | /api/products/:id/publish | publish | session | apps/api/src/main.ts |
| POST | /api/products/:id/unarchive | unarchive | session | apps/api/src/main.ts |
| GET | /api/products/:id/variant-identity | variantIdentity | session | apps/api/src/main.ts |
| POST | /api/products/:id/variants | addVariant | session | apps/api/src/main.ts |
| GET | /api/products/bulk-edit/attempt | bulkEditAttempt | session | apps/api/src/main.ts |
| POST | /api/products/bulk-edit/commit | bulkEditCommit | session | apps/api/src/main.ts |
| POST | /api/products/bulk-edit/preview | bulkEditPreview | session | apps/api/src/main.ts |
| GET | /api/products/create-attempt | productCreateAttempt | session | apps/api/src/main.ts |
| GET | /api/products/publication/attempt | publicationAttempt | session | apps/api/src/main.ts |
| POST | /api/products/publication/commit | publicationCommit | session | apps/api/src/main.ts |
| GET | /api/products/publication/operations/:id | publicationOperation | session | apps/api/src/main.ts |
| POST | /api/products/publication/preview | publicationPreview | session | apps/api/src/main.ts |
| GET | /api/settings/status | settingsStatus | session | apps/api/src/main.ts |
| POST | /api/settings/trendyol/binding | bind | session | apps/api/src/channel-runtime-controller.ts |
| GET | /api/settings/trendyol/credential-entry | status | session | apps/api/src/credential-entry-controller.ts |
| POST | /api/settings/trendyol/credential-entry/cancel | cancel | session | apps/api/src/credential-entry-controller.ts |
| POST | /api/settings/trendyol/credential-entry/prepare | prepare | session | apps/api/src/credential-entry-controller.ts |
| GET | /api/settings/trendyol/credential-entry/receipts/:id | receipt | session | apps/api/src/credential-entry-controller.ts |
| POST | /api/settings/trendyol/credential-entry/revoke | revoke | session | apps/api/src/credential-entry-controller.ts |
| POST | /api/settings/trendyol/credential-entry/submit | submit | session | apps/api/src/credential-entry-controller.ts |
| GET | /api/settings/trendyol/managed | status | session | apps/api/src/managed-channels.ts |
| POST | /api/settings/trendyol/managed/jobs/:action | batch | session | apps/api/src/managed-channels.ts |
| GET | /api/settings/trendyol/managed/operations/:action/:key | operation | session | apps/api/src/managed-channels.ts |
| GET | /api/settings/trendyol/operations/:operation/:key | operation | session | apps/api/src/channel-runtime-controller.ts |
| GET | /api/settings/trendyol/runtime | status | session | apps/api/src/channel-runtime-controller.ts |
| POST | /api/settings/trendyol/runtime/authorize | authorize | session | apps/api/src/channel-runtime-controller.ts |
| POST | /api/settings/trendyol/runtime/pause | pauseRuntime | session | apps/api/src/channel-runtime-controller.ts |
| GET | /api/store/cart-products | storeCartProducts | public (own checks) | apps/api/src/main.ts |
| POST | /api/store/checkout | buy | public (own checks) | apps/api/src/main.ts |
| GET | /api/store/checkout/:id | get | public (own checks) | apps/api/src/checkout-read.ts |
| POST | /api/store/checkout/:id/test-complete | complete | public (own checks) | apps/api/src/main.ts |
| GET | /api/store/discovery | storeDiscovery | public (own checks) | apps/api/src/main.ts |
| GET | /api/store/policy | storePolicy | public (own checks) | apps/api/src/main.ts |
| GET | /api/store/products | store | public (own checks) | apps/api/src/main.ts |
| GET | /api/store/products/:id | storeProduct | public (own checks) | apps/api/src/main.ts |
| GET | /api/sync/failures | list | session | apps/api/src/sync-failure-reports-controller.ts |
| POST | /api/sync/failures/export | export | session | apps/api/src/sync-failure-reports-controller.ts |
| GET | /api/sync/jobs | jobs | session | apps/api/src/main.ts |
| POST | /api/sync/jobs/:id/retry | retry | session | apps/api/src/main.ts |
| POST | /api/sync/jobs/batch-cancel | cancel | session | apps/api/src/channel-runtime-controller.ts |
| POST | /api/sync/jobs/batch-retry | retry | session | apps/api/src/channel-runtime-controller.ts |
| POST | /api/sync/pause | pauseQueue | session | apps/api/src/channel-runtime-controller.ts |
| GET | /api/sync/taxonomy | cachedTaxonomy | session | apps/api/src/main.ts |
| POST | /api/sync/taxonomy/refresh | taxonomy | session | apps/api/src/main.ts |
| GET | /api/users | users | session | apps/api/src/main.ts |
| POST | /api/users | user | session | apps/api/src/main.ts |
| PATCH | /api/users/:id/access | userAccess | session | apps/api/src/main.ts |
| PATCH | /api/users/:id/permissions | userPermissions | session | apps/api/src/main.ts |
| PATCH | /api/variants/:id/catalog-correction | variantCorrection | session | apps/api/src/main.ts |
| GET | /api/variants/:id/catalog-correction/attempt | variantCorrectionAttempt | session | apps/api/src/main.ts |
| GET | /api/variants/:id/channel-comparison | get | session | apps/api/src/channel-comparisons-controller.ts |
| PATCH | /api/variants/:id/platform-prices | platformPrices | session | apps/api/src/main.ts |
| GET | /api/variants/:id/platform-prices/attempt | platformPriceAttempt | session | apps/api/src/main.ts |
| PATCH | /api/variants/:id/price | price | session | apps/api/src/main.ts |
| GET | /api/variants/:id/price/attempt | priceAttempt | session | apps/api/src/main.ts |
| GET | /api/variants/:id/trendyol-mapping | variantMapping | session | apps/api/src/main.ts |
| PATCH | /api/variants/:id/trendyol-mapping | saveMapping | session | apps/api/src/main.ts |
| GET | /api/variants/:id/trendyol-offline | trendyolOffline | session | apps/api/src/main.ts |
| PATCH | /api/variants/:id/trendyol-price-policy | trendyolPricePolicy | session | apps/api/src/main.ts |
| GET | /api/website/publication/status | websitePublicationStatus | session | apps/api/src/main.ts |

<!-- routes:end -->
