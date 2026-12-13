import { syntheticCompanyProfile } from './fixtures/company-profile';
import { unavailableLocalBackups } from './fixtures/local-backup-status';
import { test, expect, type Page, type Route } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { historyActor, historyFixture, historyId } from '../receipt-history-fixture';

// Synthetic read-only history fixtures; no real inventory or receipt writes.
const apiBase = process.env.ZENTRA_REAL_API_URL || 'http://127.0.0.1:4100/api';
const consoleOrigin = `http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT || 3000}`;
const receiptA = historyId(6, 1), receiptB = historyId(6, 2), sale = historyId(7, 1);
const modal = (page: Page) => page.getByRole('dialog', { name: 'Mal kabulü geçmişi', exact: true });
const receiptButton = (page: Page, id = receiptA) => page.getByRole('button', { name: `Mal kabulü geçmişini aç: ${id}`, exact: true });

async function fixture(page: Page, role: 'admin' | 'operator' = 'admin') {
  const reads: { path: string; key: string | undefined; csrf: string | undefined; cursor: string | null }[] = [], writes: string[] = [];
  const snapshots = new Map<string, unknown>([[receiptA, historyFixture(receiptA)], [receiptB, historyFixture(receiptB)]]);
  const statuses = new Map<string, number>(), pending: { route: Route; id: string }[] = [];
  let delayedId: string | null = null;
  const headers = { 'access-control-allow-origin': consoleOrigin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'Content-Type, X-CSRF-Token, Idempotency-Key', 'access-control-allow-methods': 'GET,POST,OPTIONS' };
  const reply = (route: Route, json: unknown, status = 200) => route.fulfill({ json, status, headers });
  const movement = (index: number, reference: string, kind = 'receipt_in') => ({ id: historyId(5, index), variantId: historyId(0, index), sku: `CURRENT-SKU-${index}`, productName: `Current renamed dress ${index}`, kind, delta: 2, balanceAfter: 99, reference, reason: 'Current movement summary', createdAt: '2026-10-02T12:34:56.789Z' });
  const first = [movement(1, receiptA), movement(2, receiptA), movement(3, sale, 'website_sale'), movement(4, 'javascript:unsafe')];
  const second = [movement(5, receiptB)];
  const paged = (items: unknown[], cursor: string | null = null, nextCursor: string | null = null, total = items.length) => ({ items, total, pageCursor: cursor ?? 'synthetic.history.page-one', nextCursor, asOf: '2026-10-02T12:34:56.789000Z' });
  await page.route(`${apiBase}/**`, async route => {
    if (await unavailableLocalBackups(route, apiBase, new URL(page.url()).origin)) return;
    if (await syntheticCompanyProfile(route, apiBase, new URL(page.url()).origin)) return;
    const request = route.request(), url = new URL(request.url()), path = url.pathname.replace(/^\/api/, '');
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (request.method() === 'GET' && path === '/orders/review') return reply(route, { items: [], total: 0, pageCursor: 'sales-review-fixture-page-one', nextCursor: null, asOf: '2026-10-02T08:00:00.000000Z', summary: { sales: 0, statuses: [] } });
    if (request.method() === 'GET' && path === '/inventory/stock') return route.fulfill({ status: 200, json: { items: [], total: 0, pageCursor: 'stock-fixture-page-one', nextCursor: null, asOf: '2026-10-02T08:00:00.000000Z', summary: { variants: 0, unavailable: 0, suspended: 0, deficit: 0 } }, headers });
    if (request.method() !== 'GET') { writes.push(path); return reply(route, { message: 'Unexpected synthetic mutation' }, 400); }
    reads.push({ path, key: request.headers()['idempotency-key'], csrf: request.headers()['x-csrf-token'], cursor: url.searchParams.get('cursor') });
    if (path === '/auth/me') return reply(route, { user: { id: historyActor, name: 'Historical staff', email: 'history@example.invalid', role, active: true }, csrfToken: 'synthetic-history-csrf' });
    if (path === '/auth/status') return reply(route, { setupRequired: false });
    if (path === '/dashboard') return reply(route, { products: 0, variants: 0, stockUnits: 0, availableUnits: 0, openIssues: 0, pendingJobs: 0 });
    if (path === '/settings/status') return reply(route, { environment: 'local', payment: { mode: 'test' }, trendyol: { configured: false, writesEnabled: false } });
    if (path === '/sync/jobs' || path === '/users') return reply(route, { items: [] });
    if (path === '/inventory/movements') {
      const cursor = url.searchParams.get('cursor');
      if (cursor === null || cursor === 'synthetic.history.page-one') return reply(route, paged(first, null, 'synthetic.history.page-two', 5));
      if (cursor === 'synthetic.history.page-two') return reply(route, paged(second, 'synthetic.history.page-two', null, 5));
      return reply(route, { message: 'Unknown synthetic movement cursor' }, 400);
    }
    if (path.startsWith('/inventory/receipts/')) {
      const id = path.slice('/inventory/receipts/'.length);
      if (delayedId === id) { delayedId = null; pending.push({ route, id }); return; }
      const status = statuses.get(id) ?? 200;
      return reply(route, status === 200 ? snapshots.get(id) : { message: 'PRIVATE_OPERATION_KEY_MUST_NOT_DISPLAY' }, status);
    }
    if (path === '/inventory/lookup') {
      const line = historyFixture().item.lines[0];
      return reply(route, { item: { variantId: line.variantId, productId: line.productId, productName: line.productName, productStatus: 'active', sku: line.sku, barcode: line.barcode, options: line.options, balance: line.balanceBefore, reserved: line.reserved, allocated: line.allocated, safety: line.safety, suspended: line.suspendedBefore, available: 0, inventoryVersion: line.inventoryVersionBefore, openIssues: line.openIssuesBefore, reviewToken: 'a'.repeat(64) } });
    }
    if (path === `/orders/${sale}`) return reply(route, { id: sale, channel: 'website', externalId: null, orderNumber: 'EXISTING-SALE', status: 'paid', totalCents: 10000, createdAt: '2026-10-02T12:34:56.789Z', lines: [], movements: [] });
    if (['/products', '/orders', '/inventory/issues', '/audit'].includes(path)) return reply(route, paged([]));
    return reply(route, { message: 'Unexpected synthetic read' }, 404);
  });
  return { reads, writes, statuses, snapshots, pending, delayNext: (id: string) => { delayedId = id; }, release: async (index: number, value: unknown) => { await reply(pending[index].route, value).catch(() => {}); } };
}

async function inventory(page: Page) { await page.locator('.sidebar nav').getByRole('button').nth(2).click(); await expect(receiptButton(page).first()).toBeVisible(); }
async function open(page: Page, id = receiptA) { await receiptButton(page, id).first().click(); await expect(modal(page)).toBeVisible(); }

test('receipt movement reopens complete original snapshot as escaped historical text without touching drafts or journals', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await inventory(page);
  await page.getByRole('button', { name: 'Mal kabulü başlat', exact: true }).click();
  const draft = page.locator('.receipt-modal'); await draft.getByLabel('Ortak mal kabulü gerekçesi').fill('Draft remains separate');
  await draft.locator('.receipt-lookup input').fill('000AbC-1'); await draft.locator('.receipt-lookup input').press('Enter');
  await expect(draft.locator('.receipt-line')).toHaveCount(1); await draft.getByRole('button', { name: 'Kapat', exact: true }).click();
  const journals = await page.evaluate(() => ({ receipts: sessionStorage.getItem('zentra.console.receipts.v1'), mutations: sessionStorage.getItem('zentra.console.operations.v1') }));
  expect(await receiptButton(page).count()).toBe(2); await open(page);
  await expect(modal(page)).toContainText('Güncel stok bakiyesini göstermez.');
  await expect(modal(page)).toContainText('2 varyant · 7 gelen adet'); await expect(modal(page)).toContainText('Kaydedilen bakiye -7 → -5'); await expect(modal(page)).toContainText('Kaydedilen bakiye 20 → 25');
  await expect(modal(page)).toContainText('Web rezervasyonu (R)'); await expect(modal(page)).toContainText('Kanal tahsisi (A)'); await expect(modal(page)).toContainText('Güvenlik payı (S)');
  await expect(modal(page)).toContainText('İşlem öncesi açık sorunlar: 1'); await expect(modal(page)).toContainText('İşlem sonrası açık sorunlar: 2');
  await expect(modal(page)).toContainText('Evet → Evet'); await expect(modal(page)).toContainText('__proto__'); await expect(modal(page)).toContainText('literal'); await expect(modal(page)).toContainText('(boş)');
  await expect(modal(page)).toContainText('Original archived dress <img src=x onerror=window.historyInjected=true>'); await expect(modal(page)).toContainText(historyFixture().item.reason);
  await expect(modal(page)).not.toContainText('Current renamed dress'); await expect(modal(page).locator('img, script, input, textarea')).toHaveCount(0);
  expect(await page.evaluate(() => Object.hasOwn(window, 'historyInjected'))).toBe(false);
  await expect(modal(page).getByRole('button')).toHaveCount(1); expect(state.writes).toEqual([]);
  expect(state.reads.filter(read => read.path.startsWith('/inventory/receipts/')).every(read => read.key === undefined && read.csrf === undefined)).toBe(true);
  await page.keyboard.press('Escape'); await expect(modal(page)).toHaveCount(0); await expect(receiptButton(page).first()).toBeFocused();
  expect(await page.evaluate(() => ({ receipts: sessionStorage.getItem('zentra.console.receipts.v1'), mutations: sessionStorage.getItem('zentra.console.operations.v1') }))).toEqual(journals);
  await page.getByRole('button', { name: 'Mal kabulü başlat', exact: true }).click(); await expect(draft.getByLabel('Ortak mal kabulü gerekçesi')).toHaveValue('Draft remains separate'); await expect(draft.locator('.receipt-line')).toHaveCount(1); expect(state.writes).toEqual([]);
});

test('operator can read older receipt pages while sales references retain order links and invalid receipt references remain text', async ({ page }) => {
  const state = await fixture(page, 'operator'); await page.goto('/'); await inventory(page);
  await expect(page.getByRole('button', { name: 'Mal kabulü başlat', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: sale, exact: true })).toBeVisible(); await expect(page.getByRole('button', { name: /javascript:unsafe/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Stok hareketleri: sonraki sayfa', exact: true }).click(); await open(page, receiptB);
  await expect(modal(page)).toContainText(receiptB); await expect(modal(page)).toContainText('2 varyant · 7 gelen adet'); await modal(page).getByRole('button', { name: 'Kapat', exact: true }).click();
  await expect(receiptButton(page, receiptB)).toBeFocused(); expect(state.reads.some(read => read.path === '/inventory/movements' && read.cursor === 'synthetic.history.page-two')).toBe(true);
  await page.getByRole('button', { name: 'Stok hareketleri: önceki sayfa', exact: true }).click(); await page.getByRole('button', { name: sale, exact: true }).click();
  await expect.poll(() => state.reads.some(read => read.path === `/orders/${sale}`)).toBe(true); expect(state.writes).toEqual([]);
});

test('closed A then B then reopened A ignores an older A reply without replacing the fresh snapshot', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await inventory(page); state.delayNext(receiptA); await open(page);
  await expect.poll(() => state.pending.length).toBe(1); await modal(page).getByRole('button', { name: 'Kapat', exact: true }).click();
  await page.getByRole('button', { name: 'Stok hareketleri: sonraki sayfa', exact: true }).click(); await open(page, receiptB); await expect(modal(page)).toContainText(receiptB); await modal(page).getByRole('button', { name: 'Kapat', exact: true }).click();
  const fresh = historyFixture(receiptA); fresh.item.reason = 'Fresh current historical response'; state.snapshots.set(receiptA, fresh);
  await page.getByRole('button', { name: 'Stok hareketleri: önceki sayfa', exact: true }).click(); await open(page); await expect(modal(page)).toContainText(fresh.item.reason);
  const stale = historyFixture(receiptA); stale.item.reason = 'STALE earlier historical response'; await state.release(0, stale);
  await expect(modal(page)).toContainText(fresh.item.reason); await expect(modal(page)).not.toContainText(stale.item.reason); expect(state.writes).toEqual([]);
});

for (const status of [401, 403]) {
  test(`${status}: expired or revoked staff access closes history and erases its snapshot`, async ({ page }) => {
    const state = await fixture(page); await page.goto('/'); await inventory(page); await open(page); await expect(modal(page)).toContainText('Original second dress');
    await modal(page).getByRole('button', { name: 'Kapat', exact: true }).click(); state.statuses.set(receiptA, status); await receiptButton(page).first().click();
    await expect(modal(page)).toHaveCount(0); await expect(page.getByRole('button', { name: 'Giriş yap', exact: true })).toBeVisible();
    await expect(page.getByText('Original second dress', { exact: true })).toHaveCount(0); await expect(page.getByText('PRIVATE_OPERATION_KEY_MUST_NOT_DISPLAY')).toHaveCount(0); expect(state.writes).toEqual([]);
  });
}

for (const mode of ['unknown', 'incomplete', 'foreign'] as const) {
  test(`${mode}: failed history stays explicit and a scoped GET retry cannot send a receipt or complete its journal`, async ({ page }) => {
    const state = await fixture(page);
    const journals = { receipts: JSON.stringify({ version: 1, entries: [{ actorId: historyActor, signature: 'a'.repeat(64), key: historyId(8, 1), reviewRequired: false }] }), mutations: JSON.stringify({ ['b'.repeat(64)]: { key: historyId(8, 2) } }) };
    await page.addInitScript(value => { sessionStorage.setItem('zentra.console.receipts.v1', value.receipts); sessionStorage.setItem('zentra.console.operations.v1', value.mutations); }, journals);
    await page.goto('/'); await inventory(page);
    if (mode === 'foreign') state.snapshots.set(receiptA, historyFixture(receiptB)); else state.statuses.set(receiptA, mode === 'unknown' ? 404 : 409);
    await open(page); await expect(modal(page).getByRole('alert')).toBeVisible(); await expect(modal(page).getByRole('heading', { name: 'Original second dress', exact: true })).toHaveCount(0);
    await expect(modal(page)).not.toContainText('PRIVATE_OPERATION_KEY_MUST_NOT_DISPLAY'); expect(state.writes).toEqual([]);
    state.statuses.delete(receiptA); state.snapshots.set(receiptA, historyFixture()); await modal(page).getByRole('button', { name: 'Kaydı yeniden oku', exact: true }).click(); await expect(modal(page)).toContainText('2 varyant · 7 gelen adet');
    expect(state.reads.filter(read => read.path === `/inventory/receipts/${receiptA}`)).toHaveLength(2); expect(state.writes).toEqual([]);
    expect(await page.evaluate(() => ({ receipts: sessionStorage.getItem('zentra.console.receipts.v1'), mutations: sessionStorage.getItem('zentra.console.operations.v1') }))).toEqual(journals);
    await expect(modal(page)).not.toContainText(historyId(8, 1)); await expect(modal(page)).not.toContainText(historyId(8, 2));
  });
}

test('history is readable at 360px with keyboard focus contained and no accessibility violations', async ({ page }) => {
  const state = await fixture(page, 'operator'); await page.setViewportSize({ width: 360, height: 800 }); await page.goto('/'); await inventory(page); await open(page);
  await expect(modal(page).getByRole('heading', { name: 'Mal kabulü geçmişi', exact: true })).toBeFocused(); await expect(modal(page)).toContainText('2 varyant · 7 gelen adet');
  await page.keyboard.press('Tab'); await expect(modal(page).getByRole('button', { name: 'Kapat', exact: true })).toBeFocused();
  expect(await modal(page).evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect((await new AxeBuilder({ page }).include('.receipt-history-modal').analyze()).violations).toEqual([]); expect(state.writes).toEqual([]);
});
