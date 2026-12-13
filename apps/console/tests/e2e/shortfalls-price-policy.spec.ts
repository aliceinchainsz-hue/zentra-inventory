import { unavailableLocalBackups } from './fixtures/local-backup-status';
import { test, expect, type Page, type Route } from '@playwright/test';
import { privateListFixture } from './staff-page-fixture';
import { priceActor, priceParent, priceProductFixture, priceVariant } from '../price-fixture';

// INV-002 stock shortfall panel and INV-005 Trendyol price policy. Every request is intercepted
// synthetic data; nothing reaches a real API or Trendyol.
const apiBase = process.env.ZENTRA_REAL_API_URL || 'http://127.0.0.1:4100/api';
const consoleOrigin = `http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT || 3000}`;
const issueId = '12121212-1212-4212-8212-121212121212';
const headers = { 'access-control-allow-origin': consoleOrigin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'Content-Type, X-CSRF-Token, Idempotency-Key', 'access-control-allow-methods': 'GET,POST,PATCH,OPTIONS' };

async function fixture(page: Page, opts: { balance?: number; linked?: boolean; managed?: boolean } = {}) {
  const base = priceProductFixture();
  const product = { ...base, managedNewProduct: opts.managed === true, variants: base.variants.map(v => ({ ...v, trendyolPriceCents: 10000, trendyolListPriceCents: 11000, trendyolPriceLinked: opts.linked ?? true })) };
  const shortfall = { id: issueId, variantId: priceVariant, productId: priceParent, sku: product.variants[0]!.sku, barcode: product.variants[0]!.barcode, productName: 'Açık ürün', kind: 'trendyol_sale_stock_shortfall', reference: 'TY-SYNTHETIC', quantity: 3, settled: 0, open: 3, balance: opts.balance ?? 2, detail: 'synthetic', createdAt: '2026-12-01T08:00:00.000Z', resolvedAt: null as string | null };
  const writes: { method: string; path: string; body: unknown }[] = [], external: string[] = [];
  const reply = (route: Route, json: unknown, status = 200) => route.fulfill({ json, status, headers });
  await page.route('**/*', async route => {
    if (await unavailableLocalBackups(route, apiBase, new URL(page.url()).origin)) return;
    const request = route.request(), url = new URL(request.url()), apiUrl = new URL(apiBase);
    if (url.origin !== apiUrl.origin || !url.pathname.startsWith(apiUrl.pathname + '/')) {
      if (url.origin === consoleOrigin && ['GET', 'HEAD'].includes(request.method())) return route.continue();
      external.push(url.origin); return route.abort('blockedbyclient');
    }
    const path = url.pathname.slice(apiUrl.pathname.length);
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (request.method() === 'POST' && path === `/inventory/shortfalls/${issueId}/settle`) {
      writes.push({ method: 'POST', path, body: request.postDataJSON() });
      const settled = Math.min(shortfall.open, shortfall.balance); shortfall.settled += settled; shortfall.open -= settled; shortfall.balance -= settled;
      return reply(route, { ok: true, settled, open: shortfall.open });
    }
    if (request.method() === 'POST' && path === `/inventory/issues/${issueId}/resolve`) {
      writes.push({ method: 'POST', path, body: request.postDataJSON() }); shortfall.settled = shortfall.quantity; shortfall.open = 0; return reply(route, { ok: true });
    }
    if (request.method() === 'PATCH' && path === `/variants/${priceVariant}/trendyol-price-policy`) {
      const body = request.postDataJSON() as { linked: boolean }; writes.push({ method: 'PATCH', path, body });
      product.variants[0]!.trendyolPriceLinked = body.linked;
      return reply(route, { ok: true, variantId: priceVariant, linked: body.linked, changed: true, trendyolPriceCents: 10000, trendyolListPriceCents: 11000, priceJobId: body.linked ? 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' : null });
    }
    if (request.method() !== 'GET') { writes.push({ method: request.method(), path, body: null }); return reply(route, { message: 'Unexpected synthetic mutation' }, 400); }
    if (path === '/inventory/shortfalls') return reply(route, { items: [shortfall] });
    if (path === '/inventory/stock') return reply(route, { items: [], total: 0, pageCursor: 'stock-fixture-page-one', nextCursor: null, asOf: '2026-10-02T08:00:00.000000Z', summary: { variants: 0, unavailable: 0, suspended: 0, deficit: 0 } });
    if (path === `/products/${priceParent}`) return reply(route, product);
    const data: Record<string, unknown> = {
      '/auth/me': { user: { id: priceActor, name: 'Synthetic staff', email: 'staff@example.invalid', role: 'admin' }, csrfToken: 'synthetic-csrf' }, '/auth/status': { setupRequired: false },
      '/company/profile': { productName: 'Zentra Inventory', company: { id: '11111111-1111-4111-8111-111111111111', slug: 'default-company', displayName: 'Default Company', accountKind: 'owner-free' } },
      '/products': { items: [product] }, '/dashboard': { products: 1, variants: 1, stockUnits: 2, availableUnits: 0, openIssues: 1, pendingJobs: 0 },
      '/sync/jobs': { items: [] }, '/users': { items: [] }, '/inventory/movements': { items: [] }, '/inventory/issues': { items: [] }, '/orders': { items: [] }, '/orders/review': { items: [] }, '/audit': { items: [] },
      '/settings/status': { environment: 'local', payment: { mode: 'test' }, trendyol: { configured: false, writesEnabled: false } },
    };
    if (Object.hasOwn(data, path)) return reply(route, privateListFixture(path, data[path]));
    return reply(route, { message: 'Unexpected synthetic read' }, 404);
  });
  return { shortfall, writes, external, product };
}
const menu = (page: Page, name: string) => page.getByRole('navigation', { name: 'Ana menü' }).getByRole('button', { name, exact: true });
const panel = (page: Page) => page.getByRole('region', { name: 'Stoktan fazla gerçekleşmiş satışlar' });

test('stock shortfall panel lists the open record and settles it from stock after a goods receipt', async ({ page }) => {
  const state = await fixture(page, { balance: 2 });
  await page.goto('/'); await menu(page, 'Stok & hareketler').click(); await panel(page).getByRole('button', { name: 'Stok açıklarını göster' }).click();
  await expect(panel(page)).toBeVisible();
  const row = panel(page).getByRole('row').filter({ hasText: state.shortfall.sku });
  await expect(row).toContainText('Trendyol satışı'); await expect(row).toContainText('0 / 3');
  await row.getByRole('button', { name: 'Stoktan kapat (2)' }).click();
  await expect(panel(page).getByRole('status')).toContainText('2 adet açık mevcut stokla kapatıldı; kalan açık: 1.');
  await expect(row).toContainText('2 / 3');
  await expect(row.getByRole('button', { name: 'Stoktan kapat (0)' })).toBeDisabled();
  expect(state.writes).toEqual([{ method: 'POST', path: `/inventory/shortfalls/${issueId}/settle`, body: {} }]); expect(state.external).toEqual([]);
});

test('stock shortfall write-off requires a reason and sends writeOff', async ({ page }) => {
  const state = await fixture(page, { balance: 0 });
  await page.goto('/'); await menu(page, 'Stok & hareketler').click(); await panel(page).getByRole('button', { name: 'Stok açıklarını göster' }).click();
  await panel(page).getByRole('button', { name: 'Gerekçeyle sil' }).click();
  await panel(page).getByLabel(/Silme gerekçesi/).fill('Sayımda kayıp olarak doğrulandı');
  await panel(page).getByRole('button', { name: 'Açığı sil ve kapat' }).click();
  await expect(panel(page).getByText('Açık stok açığı yok.')).toBeVisible();
  expect(state.writes).toEqual([{ method: 'POST', path: `/inventory/issues/${issueId}/resolve`, body: { reason: 'Sayımda kayıp olarak doğrulandı', writeOff: true } }]);
});

async function openPrice(page: Page) {
  await menu(page, 'Ürünler').click();
  const title = page.getByRole('button', { name: priceProductFixture().name, exact: true }); await expect(title).toBeVisible(); if (await title.getAttribute('aria-expanded') !== 'true') await title.click();
  await page.locator(`button[data-price-variant="${priceVariant}"]`).click();
  const dialog = page.getByRole('dialog', { name: 'Web ve Trendyol fiyatları', exact: true }); await expect(dialog).toBeVisible(); return dialog;
}
test('Trendyol price policy can be switched to independent and back from the price editor', async ({ page }) => {
  const state = await fixture(page, { linked: true });
  await page.goto('/'); const dialog = await openPrice(page);
  const policy = dialog.getByRole('group', { name: 'Trendyol fiyat politikası' });
  await expect(policy.getByLabel('Web fiyatına bağlı')).toBeChecked();
  // Controlled radios: the choice is shown only after the API confirms it.
  await policy.getByLabel('Bağımsız').click();
  await expect(policy.getByRole('status')).toContainText('Trendyol fiyatı bağımsız'); await expect(policy.getByLabel('Bağımsız')).toBeChecked();
  await policy.getByLabel('Web fiyatına bağlı').click();
  await expect(policy.getByRole('status')).toContainText('bir fiyat işi kuyruğa alındı'); await expect(policy.getByLabel('Web fiyatına bağlı')).toBeChecked();
  expect(state.writes.map(w => w.body)).toEqual([{ linked: false }, { linked: true }]); expect(state.external).toEqual([]);
});
