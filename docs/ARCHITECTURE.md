# Architecture

```mermaid
flowchart LR
  subgraph Clients
    C[Next.js Console<br/>apps/console]
    S[Public storefront<br/>separate project]
  end
  subgraph API[NestJS API - apps/api]
    CAT[Catalog & variants]
    INV[Inventory ledger<br/>balances, reservations, allocations]
    ORD[Orders<br/>website checkout, Trendyol]
    PUB[Website publication events]
    EXP[Interop export]
  end
  W[Worker<br/>sync & managed channel jobs]
  DB[(PostgreSQL)]
  TY[[Trendyol API<br/>off by default]]
  FIN[Zentra Finance]
  C -->|REST + session cookie| API
  S -->|signed public catalog| PUB
  API --> DB
  W --> DB
  W -->|only with explicit write flags| TY
  TY -->|order ingest, opt-in| ORD
  EXP -->|zentra-interop v1 JSON/CSV| FIN
```

## Key ideas
- **One database = one company.** `inventory_company` binds the database; a fresh install has an empty default profile.
- **Append-only stock ledger.** Every change writes `inventory_movements` (immutable trigger) and updates `inventory_balances`.
  Sellable = `max(0, balance - reserved - allocated - safety)`.
- **Stock rule (INV-002).** Marketplace sales never push physical stock below zero; the excess becomes an open shortfall on `stock_issues` for review.
- **Outbox jobs.** Price/stock/publish changes enqueue `sync_jobs` / `managed_channel_jobs` in the same transaction; the worker dispatches them with leases, idempotency and manual-review parking.
- **Idempotent writes.** Mutating endpoints take an idempotency key and store the original result (`idempotency_records`).
- **Safe by default.** Trendyol writes and order ingest require explicit flags; tests use synthetic data and loopback databases only.

## Marketplace sale flow
```mermaid
sequenceDiagram
  participant T as Trendyol (opt-in ingest)
  participant O as OrderService
  participant L as Ledger
  participant R as Review (stock_issues)
  T->>O: order package (idempotent)
  O->>L: debit min(quantity, physical balance)
  alt quantity > physical balance
    O->>R: open shortfall (missing qty), suspend variant
  end
```

## Stock shortfalls (INV-002)
- `inventory_balances.balance` has `CHECK (balance >= 0)` (migration 019). No code path may write a negative balance.
- When a sale already happened beyond physical stock (Trendyol order ingest, late website payment), the
  available part is debited and the missing quantity is stored on a `stock_issues` row
  (`shortfall_quantity`, `shortfall_settled`); the variant is suspended while a shortfall is open.
- Settlement is explicit: `POST /api/inventory/shortfalls/:id/settle` debits what is physically present
  (typically after a goods receipt) and journals a `shortfall_settled` movement. Goods receipts do not
  auto-settle (that would break the receipt transition proof). An open shortfall can be resolved only
  after settlement or with an audited `writeOff`.
- Console: Inventory -> "Stok açıkları" panel (loaded on demand).

## Trendyol price policy (INV-005)
- `variants.trendyol_price_linked` (migration 018): linked (default) copies the website price pair to
  Trendyol; independent keeps a separate Trendyol pair.
- `PATCH /api/variants/:id/trendyol-price-policy {linked}` (permission `price.edit`) switches the policy;
  linking copies the website pair, bumps versions and queues one `price` sync job. Channel-managed
  products are always linked. Console: price editor dialog.

## Zentra Finance interop
- `apps/api/src/interop-export.ts` builds the Finance-owned `zentra-interop` v1 bundle from paid website
  sales and confirmed Trendyol sales (products, salesDocuments; optional `barcode` and channel
  `partyName`). `npm run export:interop` writes JSON or the two CSV files. A cross-project test runs
  Finance's validator and line calculation against the output. See INTEROP_FORMAT.md.

## Containers
- `docker-compose.yml`: development stack (postgres:17-alpine, API via tsx with migrations, Next dev
  console), ports published on 127.0.0.1 only, Trendyol flags false.
- `Dockerfile.production`: multi-stage build; `api` target runs `node apps/api/dist/main.js`
  (migrations: `node apps/api/dist/migrate.js`), `console` target runs `next start`. Both run as the
  non-root `node` user. The API warns at startup when it binds all interfaces.
- CI proves the compose stack (`docker-compose` job: postgres ready, `/api/health`, console 200) and
  builds both production targets.
