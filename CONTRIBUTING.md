# Contributing to Zentra Inventory

Thanks for your interest! / İlginiz için teşekkürler!

## Workflow
1. Fork and create a feature branch from `main`.
2. `npm install` at the repository root (npm workspaces: `apps/api`, `apps/console`).
3. Make focused changes with tests.
4. Run `npm run typecheck` and `npm test` before opening a pull request.
5. Describe the behaviour change and how you verified it in the PR.

## Rules
- Never commit real credentials, customer, order or company data. Use synthetic fixtures (`EXAMPLE_API_KEY`, `000000`, `Synthetic …`).
- Marketplace (Trendyol) writes must stay behind explicit opt-in flags; tests must mock the provider.
- Database changes are additive migrations in `apps/api/migrations` (never edit an applied migration in a release).
- Keep the console and API messages consistent (the UI is currently Turkish-first).

## Tests
- Unit tests: `npm test` (API + Console).
- PostgreSQL integration tests are skipped by default; enable with `ZENTRA_INTEGRATION_TEST=true` against a disposable local database.
- Browser E2E: `npm run test:e2e` (requires `npx playwright install`).
