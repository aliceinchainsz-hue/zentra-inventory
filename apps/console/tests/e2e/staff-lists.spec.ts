import { syntheticCompanyProfile } from './fixtures/company-profile';
import { unavailableLocalBackups } from './fixtures/local-backup-status';
import { test, expect, type Page, type Route } from '@playwright/test';

// Entirely synthetic API responses. No normal database, credentials or writes are used.
const apiBase = process.env.ZENTRA_REAL_API_URL || 'http://127.0.0.1:4100/api';
const consoleOrigin = `http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT || 3000}`;
const asOf = '2026-10-01T12:00:00.000001Z';
const uuid = (kind: number, index: number) => `${kind}0000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const product = (index: number) => ({
  id: uuid(0, index), name: index === 602 ? 'Product 602 İpek %_  ' : `Product ${String(index).padStart(3, '0')}`,
  description: 'Synthetic staff paging fixture', brand: 'ZN', category: 'Fixture', modelCode: `MODEL-${index}`, status: 'active', websitePublished: false, images: [], version: 1,
  variants: [{ id: uuid(1, index), sku: `SKU-${index}`, barcode: `000${index}`, options: {}, priceCents: 10000, listPriceCents: null, vatRate: 10, origin: 'TR', balance: 20, reserved: 0, allocated: 0, safety: 0, available: 20, version: 1 }],
});
type Read = { path: string; search: string | null; cursor: string | null; limit: string | null };
type Write = { path: string; key: string | undefined; body: Record<string, unknown> };
type Mode = 'normal' | 'issue-conflict' | 'access-uncertain' | 'expired-products' | 'forbidden-audit' | 'malformed-products';

async function fixture(page: Page, role: 'admin' | 'operator' = 'admin', mode: Mode = 'normal', malformedItem?: { path: string; item: unknown }) {
  const reads: Read[] = [], writes: Write[] = [];
  const actor = { id: uuid(9, 1), name: 'Team actor', email: 'actor@example.invalid', role, active: true };
  const users = [actor, ...Array.from({ length: 250 }, (_, index) => ({ id: uuid(9, index + 2), name: `Team ${String(index + 2).padStart(3, '0')}`, email: `team${index + 2}@example.invalid`, role: 'operator', active: true })), { id: uuid(9, 252), name: 'Older active admin', email: 'older-admin@example.invalid', role: 'admin', active: true }];
  const products = Array.from({ length: 602 }, (_, index) => product(index + 1));
  const orders = Array.from({ length: 251 }, (_, index) => ({ id: uuid(2, index + 1), channel: 'website', externalId: null, orderNumber: `SALE-${String(index + 1).padStart(3, '0')}`, status: 'paid', totalCents: 10000, createdAt: '2026-10-01T12:00:00Z' }));
  const movements = Array.from({ length: 351 }, (_, index) => ({ id: uuid(3, index + 1), productName: `Movement product ${index + 1}`, sku: `MOVE-${index + 1}`, kind: 'opening', delta: 1, balanceAfter: 20, reason: 'Synthetic receipt', createdAt: '2026-10-01T12:00:00Z' }));
  const issues = Array.from({ length: 251 }, (_, index) => ({ id: uuid(4, index + 1), variant_id: uuid(1, 602), productId: uuid(0, 602), productName: 'Product outside current page', sku: 'OLDER-SKU-602', reference: `ISSUE-${index + 1}`, kind: 'count_shortfall', detail: `Issue detail ${index + 1}`, resolved_at: null, created_at: '2026-10-01T12:00:00Z' }));
  const audit = Array.from({ length: 351 }, (_, index) => ({ id: uuid(5, index + 1), action: 'product.edit', actorName: `Audit actor ${index + 1}`, entityId: uuid(0, 602), detail: { fixture: index + 1 }, createdAt: '2026-10-01T12:00:00Z' }));
  let issueConflictSent = false;
  let slowRoute: Route | null = null;
  const headers = { 'access-control-allow-origin': consoleOrigin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'Content-Type, X-CSRF-Token, Idempotency-Key', 'access-control-allow-methods': 'GET,POST,PATCH,OPTIONS' };
  const reply = (route: Route, json: unknown, status = 200) => route.fulfill({ status, json, headers });
  const paged = (path: string, items: unknown[], cursor: string | null, limit: number) => {
    const offset = cursor ? Number(cursor.split('.').at(-1)) : 0;
    return { items: items.slice(offset, offset + limit), total: items.length, pageCursor: `synthetic.${path}.${offset}`, nextCursor: offset + limit < items.length ? `synthetic.${path}.${offset + limit}` : null, asOf };
  };
  await page.route(`${apiBase}/**`, async route => {
    if (await unavailableLocalBackups(route, apiBase, new URL(page.url()).origin)) return;
    if (await syntheticCompanyProfile(route, apiBase, new URL(page.url()).origin)) return;
    const request = route.request(), url = new URL(request.url()), path = url.pathname.replace('/api', '');
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (request.method() === 'GET' && path === '/inventory/stock') return route.fulfill({ status: 200, json: { items: [], total: 0, pageCursor: 'stock-fixture-page-one', nextCursor: null, asOf: '2026-10-02T08:00:00.000000Z', summary: { variants: 0, unavailable: 0, suspended: 0, deficit: 0 } }, headers });
    if (request.method() !== 'GET') {
      const body = request.postDataJSON(); writes.push({ path, key: request.headers()['idempotency-key'], body });
      if (path.endsWith('/access')) {
        if (mode === 'access-uncertain' && writes.length === 1) return reply(route, {}, 200);
        const user = users.find(user => path === `/users/${user.id}/access`)!;
        Object.assign(user, body); return reply(route, { user, changed: true, revokedSessions: 1 });
      }
      return reply(route, { ok: true });
    }
    const search = url.searchParams.get('search'), cursor = url.searchParams.get('cursor'), limitText = url.searchParams.get('limit');
    reads.push({ path, search, cursor, limit: limitText });
    if (path === '/auth/me') return reply(route, { user: actor, csrfToken: 'synthetic-paging-csrf' });
    if (path === '/auth/status') return reply(route, { setupRequired: false });
    if (path === '/dashboard') return reply(route, { products: 1002, variants: 2004, stockUnits: 5000, availableUnits: 4000, openIssues: 251, pendingJobs: 0 });
    if (path === '/settings/status') return reply(route, { environment: 'local', payment: { mode: 'test' }, trendyol: { configured: false, writesEnabled: false } });
    if (path === '/sync/jobs') return reply(route, { items: [] });
    if (path === '/users') return reply(route, { items: users });
    if (path === '/orders/review') {
      const needle = search?.toLocaleLowerCase('tr') ?? '';
      const filtered = orders.filter(item => [item.id, item.orderNumber, item.channel].some(value => value.toLocaleLowerCase('tr').includes(needle)));
      const source = path === malformedItem?.path ? [malformedItem.item] : filtered;
      const page = paged(path, source, cursor, Number(limitText ?? '50'));
      return reply(route, { ...page, summary: { sales: source.length, statuses: source.length ? [{ status: 'paid', count: source.length }] : [] } });
    }
    if (path.startsWith('/orders/')) { const order = orders.find(item => path === `/orders/${item.id}`)!; return reply(route, { ...order, lines: [], movements: [] }); }
    if (path === '/products' && mode === 'expired-products') return reply(route, { message: 'Synthetic session expired', code: 'UNAUTHORIZED' }, 401);
    if (path === '/products' && mode === 'malformed-products') return reply(route, { items: [] });
    if (path === '/audit' && mode === 'forbidden-audit') return reply(route, { message: 'Synthetic audit forbidden', code: 'FORBIDDEN' }, 403);
    if (path === '/inventory/issues' && cursor && mode === 'issue-conflict' && !issueConflictSent) {
      issueConflictSent = true; return reply(route, { message: 'Issue membership changed', code: 'STAFF_LIST_CHANGED' }, 409);
    }
    const limit = Number(limitText ?? '50');
    if (path === malformedItem?.path) return reply(route, paged(path, [malformedItem.item], cursor, limit));
    const needle = search?.toLocaleLowerCase('tr') ?? '';
    if (path === '/products' && search === 'slow') { slowRoute = route; return; }
    if (path === '/products' && search === 'fast') return reply(route, paged(path, [{ ...product(1), name: 'Fast current result' }], cursor, limit));
    if (path === '/products') return reply(route, paged(path, products.filter(item => [item.name, item.category, item.brand, ...item.variants.flatMap(variant => [variant.sku, variant.barcode])].some(value => value.toLocaleLowerCase('tr').includes(needle))), cursor, limit));
    if (path === '/orders') return reply(route, paged(path, orders.filter(item => [item.id, item.orderNumber, item.channel].some(value => value.toLocaleLowerCase('tr').includes(needle))), cursor, limit));
    if (path === '/inventory/movements') return reply(route, paged(path, movements, cursor, limit));
    if (path === '/inventory/issues') return reply(route, paged(path, issues, cursor, limit));
    if (path === '/audit') return reply(route, paged(path, audit, cursor, limit));
    return reply(route, { message: 'Unexpected synthetic request: ' + path }, 404);
  });
  return { reads, writes, releaseSlow: async () => { if (slowRoute) await reply(slowRoute, paged('/products', [{ ...product(1), name: 'Stale slow result' }], null, 50)).catch(() => {}); } };
}

const menu = (page: Page, index: number) => page.locator('.sidebar nav').getByRole('button').nth(index);
const productSearch = (page: Page) => page.locator('.list-toolbar input');

for (const role of ['admin', 'operator'] as const) {
  test(`${role}: server pages and older product/order search retain global overview totals`, async ({ page }) => {
    const { reads } = await fixture(page, role); await page.goto('/');
    await expect(page.locator('.stats-grid')).toContainText('1.002');
    await menu(page, 1).click();
    await expect(page.getByRole('button', { name: 'Product 001', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Product 051', exact: true })).toHaveCount(0);
    await expect(page.getByRole('navigation', { name: 'Ürünler sayfalama' })).toContainText('Sonraki');
    await page.getByRole('button', { name: 'Ürünler: sonraki sayfa', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Product 051', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Ürünler: önceki sayfa', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Product 001', exact: true })).toBeVisible();
    expect(reads.filter(item => item.path === '/products').at(-1)?.cursor).toBe('synthetic./products.0');
    const raw = ' İpek %_  '; await productSearch(page).fill(raw);
    await expect(page.getByRole('button', { name: /^Product 602 İpek %_$/ })).toBeVisible();
    const searchRead = reads.filter(item => item.path === '/products').at(-1)!;
    expect(searchRead.search).toBe(raw); expect(searchRead.cursor).toBeNull(); expect(searchRead.limit).toBe('50');
    await menu(page, 3).click();
    await expect(page.getByRole('button', { name: /SALE-001/ })).toBeVisible();
    await page.getByRole('button', { name: 'Satışlar: sonraki sayfa', exact: true }).click();
    await expect(page.getByRole('button', { name: /SALE-051/ })).toBeVisible();
    await page.getByRole('button', { name: 'Satışlar: önceki sayfa', exact: true }).click();
    await expect(page.getByRole('button', { name: /SALE-001/ })).toBeVisible();
    expect(reads.filter(item => item.path === '/orders/review').at(-1)?.cursor).toBe('synthetic./orders/review.0');
    await productSearch(page).fill('SALE-251');
    await expect(page.getByRole('button', { name: /SALE-251/ })).toBeVisible();
    expect(reads.filter(item => item.path === '/orders/review').at(-1)?.search).toBe('SALE-251');
    await page.getByRole('button', { name: /SALE-251/ }).click();
    const detail = page.getByRole('region', { name: 'Satış ayrıntısı', exact: true });
    await expect(detail).toContainText(uuid(2, 251));
    await productSearch(page).fill(''); await expect(page.getByRole('button', { name: /SALE-001/ })).toBeVisible();
    await page.getByRole('button', { name: 'Satışlar: sonraki sayfa', exact: true }).click();
    await expect(page.getByRole('button', { name: /SALE-051/ })).toBeVisible();
    await expect(detail).toContainText(uuid(2, 251));
    await menu(page, 5).click();
    if (role === 'operator') expect(reads.some(item => item.path === '/audit' || item.path === '/users')).toBe(false);
    await menu(page, 0).click(); await expect(page.locator('.stats-grid')).toContainText('1.002');
  });
}

test('debounced literal search cancels a delayed old response and keeps the newest result', async ({ page }) => {
  const { reads, releaseSlow } = await fixture(page); await page.goto('/'); await menu(page, 1).click();
  await expect(page.getByRole('button', { name: 'Product 001', exact: true })).toBeVisible();
  await productSearch(page).fill('slow');
  await expect.poll(() => reads.some(item => item.search === 'slow')).toBe(true);
  await productSearch(page).fill('f'); await productSearch(page).fill('fa'); await productSearch(page).fill('fast');
  await expect(page.getByRole('button', { name: 'Fast current result', exact: true })).toBeVisible();
  await releaseSlow(); await expect(page.getByRole('button', { name: 'Fast current result', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stale slow result', exact: true })).toHaveCount(0);
  expect(reads.filter(item => item.search === 'f' || item.search === 'fa')).toHaveLength(0);
});

test('movement and issue pages refresh independently while the product page remains selected', async ({ page }) => {
  const { reads, writes } = await fixture(page, 'operator'); await page.goto('/'); await menu(page, 2).click();
  await page.getByRole('button', { name: 'Ürünler: sonraki sayfa', exact: true }).click();
  await expect(page.getByText('Product 051', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Stok hareketleri: sonraki sayfa', exact: true }).click();
  await expect(page.getByRole('cell', { name: /Movement product 51/ })).toBeVisible();
  await page.getByRole('button', { name: 'Stok sorunları: sonraki sayfa', exact: true }).click();
  await expect(page.getByText('ISSUE-51', { exact: true })).toBeVisible();
  const productReads = reads.filter(item => item.path === '/products').length;
  const issueReads = reads.filter(item => item.path === '/inventory/issues').length;
  await page.getByRole('button', { name: 'Stok hareketleri: listeyi yenile', exact: true }).click();
  await expect(page.getByRole('cell', { name: 'Movement product 1 MOVE-1', exact: true })).toBeVisible();
  expect(reads.filter(item => item.path === '/inventory/movements').at(-1)?.cursor).toBeNull();
  await expect(page.getByText('ISSUE-51', { exact: true })).toBeVisible(); await expect(page.getByText('Product 051', { exact: true })).toBeVisible();
  expect(reads.filter(item => item.path === '/products')).toHaveLength(productReads);
  expect(reads.filter(item => item.path === '/inventory/issues')).toHaveLength(issueReads);
  await page.getByRole('button', { name: 'Stok sorunları: önceki sayfa', exact: true }).click();
  await expect(page.getByText('ISSUE-1', { exact: true })).toBeVisible();
  expect(reads.filter(item => item.path === '/inventory/issues').at(-1)?.cursor).toBe('synthetic./inventory/issues.0');
  await expect(page.getByRole('button', { name: 'Çözümü kaydet', exact: true })).toHaveCount(0);
  expect(writes).toHaveLength(0);
});

test('issue identity is independent of the product page and a 409 restart retains the resolution target/draft', async ({ page }) => {
  const { reads, writes } = await fixture(page, 'admin', 'issue-conflict');
  const initialReads = Promise.all(['/products', '/dashboard'].map(resource => page.waitForResponse(response =>
    response.request().method() === 'GET' && response.status() === 200 &&
    new URL(response.url()).pathname === new URL(`${apiBase}${resource}`).pathname,
  )));
  await page.goto('/');
  for (const response of await initialReads) expect(await response.finished()).toBeNull();
  await menu(page, 2).click();
  const issues = page.getByRole('region', { name: 'Stok güvenliği sorunları', exact: true });
  await expect(issues.getByText('Product outside current page · OLDER-SKU-602').first()).toBeVisible();
  await issues.getByRole('button', { name: 'Çözümü kaydet', exact: true }).first().click();
  const form = page.getByRole('form', { name: 'Stok sorunu çözümü', exact: true });
  const draft = 'Checked stock and retained resolution draft';
  await form.getByRole('textbox').fill(draft);
  await expect(form.getByRole('textbox')).toBeFocused();
  const productReads = reads.filter(item => item.path === '/products').length;
  const dashboardReads = reads.filter(item => item.path === '/dashboard').length;
  await page.getByRole('button', { name: 'Stok sorunları: sonraki sayfa', exact: true }).click();
  await expect(issues.getByText('Liste değişti. Güncel kayıtlarla ilk sayfa açılıyor.')).toBeVisible();
  await expect(form.getByRole('textbox')).toHaveValue(draft); await expect(form).toContainText('ISSUE-1');
  await expect(page.getByRole('button', { name: 'Stok sorunları: önceki sayfa', exact: true })).toBeDisabled();
  expect(reads.filter(item => item.path === '/inventory/issues').at(-1)?.cursor).toBeNull();
  expect(reads.filter(item => item.path === '/products')).toHaveLength(productReads);
  expect(reads.filter(item => item.path === '/dashboard')).toHaveLength(dashboardReads);
  expect(writes).toHaveLength(0);
  await form.getByRole('button', { name: 'Vazgeç', exact: true }).click();
  await expect(issues.getByRole('button', { name: 'Çözümü kaydet', exact: true }).first()).toBeFocused();
});

test('full team keeps the older active admin and audit paging preserves an uncertain access retry key', async ({ page }) => {
  const { reads, writes } = await fixture(page, 'admin', 'access-uncertain'); await page.goto('/'); await menu(page, 5).click();
  const team = page.locator('.user-access');
  await expect(team.getByText('Older active admin', { exact: true })).toBeVisible();
  await team.getByRole('row').filter({ hasText: 'Team actor' }).getByRole('button').click();
  let form = team.locator('form'); await form.getByRole('combobox').first().selectOption('operator');
  await expect(form.locator('.user-access-actions .primary')).toBeEnabled();
  await form.locator('.user-access-actions .secondary').click();
  await team.getByRole('row').filter({ hasText: 'Team 002' }).getByRole('button').click();
  form = team.locator('form'); await form.getByRole('combobox').nth(1).selectOption('closed'); await form.locator('.user-access-actions .primary').click();
  const retry = team.locator('.user-access-retry button'); await expect(retry).toBeEnabled();
  const before = await page.evaluate(() => sessionStorage.getItem('zentra.console.operations.v1'));
  const userReads = reads.filter(item => item.path === '/users').length;
  await page.getByRole('button', { name: 'Denetim kayıtları: sonraki sayfa', exact: true }).click();
  await expect(page.getByRole('cell', { name: 'Audit actor 51', exact: true })).toBeVisible();
  await expect(retry).toBeEnabled(); expect(reads.filter(item => item.path === '/users')).toHaveLength(userReads);
  expect(await page.evaluate(() => sessionStorage.getItem('zentra.console.operations.v1'))).toBe(before);
  await retry.click(); await expect.poll(() => writes.length).toBe(2);
  expect(writes[0].key).toMatch(/^[\da-f-]{36}$/); expect(writes[1].key).toBe(writes[0].key); expect(writes[1].body).toEqual(writes[0].body);
  expect(reads.filter(item => item.path === '/users').every(item => item.cursor === null && item.limit === null)).toBe(true);
});

test('mobile paging is keyboard usable, keeps focus, bounds rows and avoids horizontal overflow', async ({ page }) => {
  await fixture(page, 'operator'); await page.setViewportSize({ width: 360, height: 640 }); await page.goto('/'); await menu(page, 1).click();
  const next = page.getByRole('button', { name: 'Ürünler: sonraki sayfa', exact: true });
  await expect(next).toBeEnabled(); await next.focus(); await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Product 051', exact: true })).toBeVisible(); await expect(next).toBeFocused();
  expect(await next.evaluate(element => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
  expect(await page.locator('.product-row').count()).toBe(50);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  const previous = page.getByRole('button', { name: 'Ürünler: önceki sayfa', exact: true }); await page.keyboard.press('Shift+Tab'); await expect(previous).toBeFocused();
  await page.keyboard.press('Enter'); await expect(page.getByRole('button', { name: 'Product 001', exact: true })).toBeVisible();
  await menu(page, 2).click(); await page.getByRole('button', { name: 'Stok hareketleri: sonraki sayfa', exact: true }).click();
  await expect(page.getByRole('cell', { name: /Movement product 51/ })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});

test('expired private-list session returns to login without an empty-list success', async ({ page }) => {
  await fixture(page, 'admin', 'expired-products'); await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Hoş geldiniz', exact: true })).toBeVisible();
  const email = page.getByRole('textbox', { name: 'E-posta adresi', exact: true });
  await expect(email).toBeVisible(); await expect(email).toHaveAttribute('type', 'email');
  await expect(page.locator('.app-shell')).toHaveCount(0);
});

test('forbidden audit and malformed successful product lists display errors rather than empty states', async ({ page }) => {
  await fixture(page, 'admin', 'forbidden-audit'); await page.goto('/'); await menu(page, 5).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Synthetic audit forbidden' })).toBeVisible();
  await page.unrouteAll({ behavior: 'wait' });
  await fixture(page, 'admin', 'malformed-products'); await page.reload(); await menu(page, 1).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Liste yanıtı doğrulanamadı' })).toBeVisible();
  await expect(page.locator('.product-list')).toHaveCount(0);
});

const malformedItemCases = [
  { title: 'null product', path: '/products', item: null, menu: 1, pager: 'Ürünler sayfalama' },
  { title: 'empty product', path: '/products', item: {}, menu: 1, pager: 'Ürünler sayfalama' },
  { title: 'product with null variants', path: '/products', item: { ...product(1), variants: null }, menu: 1, pager: 'Ürünler sayfalama' },
  { title: 'sale with invalid date', path: '/orders/review', item: { id: uuid(2, 1), channel: 'trendyol', externalId: null, totalCents: null, status: 'paid', createdAt: 'not-a-date' }, menu: 3, pager: 'Satışlar sayfalama' },
  { title: 'malformed movement', path: '/inventory/movements', item: {}, menu: 2, pager: 'Stok hareketleri sayfalama' },
  { title: 'malformed audit actor', path: '/audit', item: { id: uuid(5, 1), action: 'product.edit', entityId: null, actorName: {}, detail: null, createdAt: '2026-10-01T12:00:00Z' }, menu: 5, pager: 'Denetim kayıtları sayfalama' },
  { title: 'malformed joined issue identity', path: '/inventory/issues', item: {}, menu: 2, pager: 'Stok sorunları sayfalama' },
];
for (const item of malformedItemCases) {
  test(`malformed 200 item: ${item.title} shows a safe visible error and keeps the app mounted`, async ({ page }) => {
    const { writes } = await fixture(page, 'admin', 'normal', item); await page.goto('/'); await menu(page, item.menu).click();
    const paging = page.getByRole('navigation', { name: item.pager, exact: true }).locator('..');
    await expect(paging.getByRole('alert')).toContainText('Liste yanıtı doğrulanamadı');
    await expect(page.locator('.app-shell')).toBeVisible(); await expect(page.locator('.sidebar nav')).toBeVisible();
    expect(writes).toHaveLength(0);
  });
}
