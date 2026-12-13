import { syntheticCompanyProfile } from './fixtures/company-profile';
import { unavailableLocalBackups } from './fixtures/local-backup-status';
import { test, expect, type Page, type Route } from '@playwright/test';

// API traffic is a local, synthetic GET-only fixture. No normal account or DB is used.
const apiBase = process.env.ZENTRA_REAL_API_URL || 'http://127.0.0.1:4100/api';
const apiUrl = new URL(apiBase), consoleOrigin = `http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT || 3000}`;
const id = (kind: number) => `${kind}0000000-0000-4000-8000-000000000001`;
const variantId = id(1), asOf = '2026-10-03T12:00:00.000000Z';
const region = (page: Page) => page.getByRole('region', { name: 'Seçili varyantın stok hareketleri', exact: true });
const refreshButton = (page: Page) => region(page).getByRole('button', { name: 'Hareketleri yenile', exact: true });
const kindSelect = (page: Page) => region(page).getByRole('combobox', { name: 'Hareket türü', exact: true });
const reason = 'GET-only sentetik hareket';
const product = {
  id: id(0), name: 'TEST / SENTETİK — SKU klavye devamlılığı', description: 'Local fixture', brand: 'ZN', category: 'Fixture',
  modelCode: 'FOCUS-FIXTURE', status: 'active', websitePublished: false, images: [], version: 3,
  variants: [{ id: variantId, sku: 'SENTETIK-FOCUS-001', barcode: '000-FOCUS-001', options: { size: 'M', color: 'Siyah' },
    priceCents: 10000, listPriceCents: 12000, vatRate: 10, origin: 'TR', balance: 20, reserved: 1, allocated: 2,
    safety: 1, available: 16, version: 4, suspended: false }],
};
const movement = { id: id(5), variantId, sku: product.variants[0].sku, productName: product.name, kind: 'receipt_in',
  delta: 2, balanceAfter: 20, reservedDelta: 0, allocatedDelta: 0, reference: null, reason, createdAt: '2026-10-03T10:00:00.000Z' };
const paged = (items: unknown[]) => ({ items, total: items.length, pageCursor: 'synthetic.focus.first', nextCursor: null, asOf });

async function fixture(page: Page) {
  const reads: Array<{ path: string; variantId: string | null; kind: string | null }> = [], writes: string[] = [], unexpected: string[] = [], pageErrors: string[] = [];
  const pending: Array<() => Promise<unknown>> = [];
  const state = { holdNext: false, rejectNext: false };
  page.on('pageerror', error => pageErrors.push(error.message));
  const headers = { 'access-control-allow-origin': consoleOrigin, 'access-control-allow-credentials': 'true',
    'access-control-allow-headers': 'content-type,x-csrf-token,idempotency-key', 'access-control-allow-methods': 'GET,OPTIONS' };
  const reply = (route: Route, json: unknown, status = 200) => route.fulfill({ status, headers, contentType: 'application/json', body: JSON.stringify(json) });
  await page.route('**/*', async route => {
    if (await unavailableLocalBackups(route, apiBase, new URL(page.url()).origin)) return;
    if (await syntheticCompanyProfile(route, apiBase, new URL(page.url()).origin)) return;
    const request = route.request(), url = new URL(request.url());
    if (url.origin === apiUrl.origin && url.pathname.startsWith(`${apiUrl.pathname}/`)) {
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (request.method() !== 'GET') { writes.push(`${request.method()} ${url.pathname}`); return route.abort('blockedbyclient'); }
      const path = url.pathname.slice(apiUrl.pathname.length), scoped = url.searchParams.get('variantId');
      reads.push({ path, variantId: scoped, kind: url.searchParams.get('kind') });
      if (request.headers()['idempotency-key'] || request.headers()['x-csrf-token']) unexpected.push('mutation header on a GET');
      if (path === '/auth/me') return reply(route, { user: { id: id(9), name: 'Synthetic operator', email: 'fixture@example.invalid', role: 'operator', active: true }, csrfToken: 'synthetic-only' });
      if (path === '/auth/status') return reply(route, { setupRequired: false });
      if (path === '/dashboard') return reply(route, { products: 1, variants: 1, stockUnits: 20, availableUnits: 16, openIssues: 0, pendingJobs: 0 });
      if (path === '/settings/status') return reply(route, { environment: 'local', payment: { mode: 'test' }, trendyol: { configured: false, writesEnabled: false } });
      if (path === '/sync/jobs' || path === '/users') return reply(route, { items: [] });
      if (path === '/products') return reply(route, paged([product]));
      if (path === '/inventory/stock') return reply(route, { ...paged([]), summary: { variants: 0, unavailable: 0, suspended: 0, deficit: 0 } });
      if (path === '/orders/review') return reply(route, { ...paged([]), summary: { sales: 0, statuses: [] } });
      if (path === '/inventory/movements') {
        if (scoped !== null && scoped !== variantId) { unexpected.push('foreign variant'); return route.abort('blockedbyclient'); }
        if (scoped === variantId && state.rejectNext) { state.rejectNext = false; return reply(route, { message: 'Sentetik geçici okuma hatası' }, 503); }
        if (scoped === variantId && state.holdNext) { state.holdNext = false; pending.push(() => reply(route, paged([movement]))); return; }
        return reply(route, paged([movement]));
      }
      if (['/inventory/issues', '/audit', '/orders'].includes(path)) return reply(route, paged([]));
      unexpected.push(path); return route.abort('blockedbyclient');
    }
    if (url.origin === consoleOrigin && request.method() === 'GET') return route.continue();
    unexpected.push(`${request.method()} ${url.origin}${url.pathname}`); return route.abort('blockedbyclient');
  });
  return { reads, writes, unexpected, pageErrors, pending, state };
}
async function openHistory(page: Page) {
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Ana menü', exact: true }).getByRole('button', { name: 'Stok & hareketler', exact: true }).click();
  await page.locator(`button[data-stock-history-variant="${variantId}"]`).click();
  await expect(region(page).getByText(reason, { exact: true })).toBeVisible();
}
async function settleEvents(page: Page) {
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}
function assertReadOnly(state: Awaited<ReturnType<typeof fixture>>) {
  expect(state.writes).toEqual([]); expect(state.unexpected).toEqual([]); expect(state.pageErrors).toEqual([]);
  expect(state.reads.filter(read => read.path === '/inventory/movements' && read.variantId !== null).every(read => read.variantId === variantId)).toBe(true);
}

test('seçili SKU yenilemesi beklerken ve tamamlanınca klavye odağı korunur; tekrar etkinleştirme yeni GET oluşturmaz', async ({ page }) => {
  const state = await fixture(page); await page.setViewportSize({ width: 360, height: 800 }); await openHistory(page);
  const refresh = refreshButton(page); state.state.holdNext = true;
  await refresh.focus(); await page.keyboard.press('Enter'); await expect.poll(() => state.pending.length).toBe(1);
  await expect(region(page).getByText('Seçili varyantın stok hareketleri yükleniyor…', { exact: true })).toBeVisible();
  await expect(refresh).toBeFocused(); await expect(refresh).toHaveAttribute('aria-disabled', 'true');
  expect(await refresh.evaluate(button => button.matches(':disabled'))).toBe(false);
  const count = state.reads.length;
  await page.keyboard.press('Enter'); await page.keyboard.press('Space'); await settleEvents(page);
  expect(state.reads).toHaveLength(count); expect(state.pending).toHaveLength(1);
  await state.pending.shift()!(); await expect(region(page).getByText(reason, { exact: true })).toBeVisible();
  await expect(refresh).toBeFocused(); await expect(refresh).toHaveAttribute('aria-disabled', 'false'); assertReadOnly(state);
});

test('seçili SKU filtrelerini klavyeyle temizleme odağı korur ve pasif kontrol yeni okuma göndermez', async ({ page }) => {
  const state = await fixture(page); await openHistory(page); await kindSelect(page).selectOption('receipt_in');
  await expect.poll(() => state.reads.filter(read => read.variantId === variantId).at(-1)?.kind).toBe('receipt_in');
  await expect(region(page).getByText(reason, { exact: true })).toBeVisible();
  const clear = region(page).getByRole('button', { name: 'Filtreleri temizle', exact: true });
  await clear.focus(); await page.keyboard.press('Enter'); await expect(kindSelect(page)).toHaveValue('');
  await expect(region(page).getByText(reason, { exact: true })).toBeVisible();
  await expect(clear).toBeFocused(); await expect(clear).toHaveAttribute('aria-disabled', 'true');
  expect(await clear.evaluate(button => button.matches(':disabled'))).toBe(false);
  const count = state.reads.length;
  await page.keyboard.press('Enter'); await page.keyboard.press('Space'); await settleEvents(page); expect(state.reads).toHaveLength(count);
  // The existing named scroll region is intentionally keyboard reachable before its pager.
  await page.keyboard.press('Tab'); await expect(region(page).getByRole('region', { name: 'Stok hareket tablosu', exact: true })).toBeFocused();
  await page.keyboard.press('Tab'); await expect(region(page).getByRole('button', { name: 'Seçili varyantın stok hareketleri: önceki sayfa', exact: true })).toBeFocused();
  expect(state.reads).toHaveLength(count);
  assertReadOnly(state);
});

test('tamamlanan SKU okuması kullanıcının başka kontrole taşıdığı odağı geri çalmaz', async ({ page }) => {
  const state = await fixture(page); await openHistory(page); state.state.holdNext = true;
  await refreshButton(page).focus(); await page.keyboard.press('Enter'); await expect.poll(() => state.pending.length).toBe(1);
  await kindSelect(page).focus(); await state.pending.shift()!(); await expect(region(page).getByText(reason, { exact: true })).toBeVisible();
  await expect(kindSelect(page)).toBeFocused(); assertReadOnly(state);
});

test('seçili SKU geçici GET hatasından sonra aynı odaklı yenile kontrolü klavyeyle kurtarılır', async ({ page }) => {
  const state = await fixture(page); await openHistory(page); state.state.rejectNext = true;
  const refresh = refreshButton(page); await refresh.focus(); await page.keyboard.press('Enter');
  await expect(region(page).getByRole('alert')).toContainText('Sentetik geçici okuma hatası'); await expect(refresh).toBeFocused();
  await page.keyboard.press('Enter'); await expect(region(page).getByText(reason, { exact: true })).toBeVisible();
  await expect(region(page).getByRole('alert')).toHaveCount(0); await expect(refresh).toBeFocused(); assertReadOnly(state);
});
