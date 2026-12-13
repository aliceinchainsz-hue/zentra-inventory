import { unavailableLocalBackups } from './fixtures/local-backup-status';
import { test, expect, type Page, type Route, type TestInfo } from '@playwright/test';

// Synthetic intercepted console only: no API listener, real auth, profile or database.
const apiBase = process.env.ZENTRA_REAL_API_URL || 'http://127.0.0.1:4100/api';
const consoleOrigin = `http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT || 3000}`;
const endpoints = ['/dashboard', '/sync/jobs', '/settings/status'] as const;
type Endpoint = typeof endpoints[number];
type Plan = { hold?: boolean; status?: number; network?: boolean };
type Held = { path: string; route: Route; body: unknown };
const id = (n: number) => `90000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const journalKeys = ['zentra.console.operations.v1', 'zentra.console.receipts.v1', 'zentra.console.prices.v1'];
const preservedJournal = JSON.stringify({ ['a'.repeat(64)]: { key: id(80) } });
const menu = (page: Page, name: string) => page.getByRole('navigation', { name: 'Ana menü', exact: true }).getByRole('button').filter({ has: page.getByText(name, { exact: true }) });
const refresh = (page: Page) => page.locator('.page-heading').getByRole('button', { name: 'Yenile', exact: true });
const guards = new WeakMap<Page, Awaited<ReturnType<typeof fixture>>>();

async function fixture(page: Page) {
  const actor = { id: id(1), name: 'Synthetic summary staff', email: 'summary@example.invalid', role: 'admin', capabilities:['catalog.edit','price.edit','stock.adjust','channel.publish'] };
  const reads: { path: string; actor: string; role: string; key?: string; csrf?: string }[] = [];
  const writes: { path: string; method: string; key?: string; csrf?: string; body: unknown }[] = [];
  const external: string[] = [], unexpected: string[] = [], pageErrors: string[] = [], held: Held[] = [];
  const plans = new Map<string, Plan[]>();
  let marker = 1, emptyJobs = false, configured = true;
  const headers = { 'access-control-allow-origin': consoleOrigin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'Content-Type, X-CSRF-Token, Idempotency-Key', 'access-control-allow-methods': 'GET,POST,OPTIONS' };
  const reply = (route: Route, body: unknown, status = 200) => route.fulfill({ status, json: body, headers });
  const bodies = () => ({
    '/dashboard': { products: 11100 + marker, variants: 22200 + marker, stockUnits: 33300 + marker, availableUnits: 44400 + marker, openIssues: 70 + marker, pendingJobs: 80 + marker },
    '/sync/jobs': { items: emptyJobs ? [] : [{ id: id(100 + marker), kind: 'PUBLISH', channel: 'TRENDYOL', status: 'FAILED', attempts: marker, createdAt: '2026-10-06T08:00:00.000Z', lastError: `SUMMARY-JOB-${marker}` }] },
    '/settings/status': { environment: `synthetic-environment-${marker}`, payment: { mode: `synthetic-payment-${marker}` }, trendyol: { configured, writesEnabled: false } },
  });
  await page.addInitScript(({ journalKeys, preservedJournal }) => {
    if (sessionStorage.getItem(journalKeys[0]) === null) sessionStorage.setItem(journalKeys[0], preservedJournal);
    for (const key of journalKeys.slice(1)) if (sessionStorage.getItem(key) === null) sessionStorage.setItem(key, '{}');
  }, { journalKeys, preservedJournal });
  page.on('pageerror', error => pageErrors.push(error.message));
  const apiUrl = new URL(apiBase);
  await page.route('**/*', async route => {
    if (await unavailableLocalBackups(route, apiBase, new URL(page.url()).origin)) return;
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== apiUrl.origin || !url.pathname.startsWith(apiUrl.pathname + '/')) {
      if (url.origin === consoleOrigin && ['GET', 'HEAD'].includes(request.method())) return route.continue();
      external.push(request.url()); return route.abort('blockedbyclient');
    }
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const path = url.pathname.slice(apiUrl.pathname.length), key = request.headers()['idempotency-key'], csrf = request.headers()['x-csrf-token'];
    if (request.method() !== 'GET') {
      writes.push({ path, method: request.method(), key, csrf, body: request.postDataJSON() });
      if (path === '/auth/logout' && request.method() === 'POST') return reply(route, { ok: true });
      unexpected.push(`${request.method()} ${path}`); return route.abort('blockedbyclient');
    }
    reads.push({ path, actor: actor.id, role: actor.role, key, csrf });
    let body: unknown;
    if (path === '/auth/me') body = { user: structuredClone(actor), csrfToken: `synthetic-csrf-${actor.id}-${actor.role}` };
    else if (path === '/auth/status') body = { setupRequired: false };
    else if (path === '/company/profile') body = { productName: 'Zentra Inventory', company: { id: id(300), slug: 'default-company', displayName: 'Default Company', accountKind: 'owner-free' } };
    else if (path === '/settings/trendyol/credential-entry') body = { available: false, companyId: id(300), reason: 'SECURE_ENTRY_NOT_CONFIGURED' };
    else if (endpoints.includes(path as Endpoint)) body = bodies()[path as Endpoint];
    else if (path === '/products') body = { items: [{ id: id(20), name: 'Summary fixture product', description: '', brand: 'ZN', category: 'Elbise', modelCode: 'SUMMARY', status: 'active', websitePublished: false, images: [], version: 1, variants: [] }], total: 1, pageCursor: 'synthetic.products.one', nextCursor: null, asOf: '2026-10-06T08:00:00.000001Z' };
    else if (path === '/inventory/movements' || path === '/audit') body = { items: [], total: 0, pageCursor: 'synthetic.empty.one', nextCursor: null, asOf: '2026-10-06T08:00:00.000001Z' };
    else if (path === '/users') body = { items: [] };
    else { unexpected.push(`GET ${path}`); return route.abort('blockedbyclient'); }
    const plan = plans.get(path)?.shift();
    if (plan?.hold) { held.push({ path, route, body: structuredClone(body) }); return; }
    if (plan?.network) return route.abort('failed');
    return reply(route, plan?.status && plan.status !== 200 ? { message: `Synthetic ${path} unavailable` } : body, plan?.status ?? 200);
  });
  const state = { actor, reads, writes, external, unexpected, pageErrors, held,
    next: (path: string, plan: Plan) => { const queue = plans.get(path) ?? []; queue.push(plan); plans.set(path, queue); },
    data: (nextMarker: number, options: { emptyJobs?: boolean; configured?: boolean } = {}) => { marker = nextMarker; emptyJobs = options.emptyJobs ?? false; configured = options.configured ?? true; },
    holdBootstrap: () => { for (const path of endpoints) state.next(path, { hold: true }); },
    release: async (index: number, status = 200) => { const item = held[index]; await reply(item.route, status === 200 ? item.body : { message: `Synthetic ${item.path} unavailable` }, status); },
  };
  guards.set(page, state); return state;
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function journals(page: Page) { return page.evaluate(keys => keys.map(key => sessionStorage.getItem(key)), journalKeys); }
async function loaded(page: Page) { await expect(page.locator('.stats-grid')).toBeVisible(); await expect(refresh(page)).toBeEnabled(); }
async function expire(page: Page, state: Fixture) {
  state.next('/dashboard', { status: 401 }); await refresh(page).click();
  await expect(page.getByRole('button', { name: 'Giriş yap', exact: true })).toBeVisible();
}
async function admit(page: Page) { await page.getByRole('button', { name: 'Bağlantı durumunu yeniden kontrol et', exact: true }).click(); await expect(page.locator('.app-shell')).toBeVisible(); }
async function overview(page: Page, marker: number) {
  await menu(page, 'Genel bakış').click();
  await expect(page.locator('.stat-card strong').first()).toHaveText((11100 + marker).toLocaleString('tr'));
  await expect(menu(page, 'Senkronizasyon').locator('b')).toHaveText(String(70 + marker));
}
async function snapshot(page: Page, marker: number, canPublish = true, canRetry = canPublish) {
  await overview(page, marker);
  await menu(page, 'Senkronizasyon').click(); await expect(page.getByText(`SUMMARY-JOB-${marker}`, { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Yeniden dene', exact: true })).toHaveCount(canRetry ? 1 : 0);
  await menu(page, 'Ayarlar').click(); await expect(page.getByText(`synthetic-environment-${marker}`, { exact: true })).toBeVisible();
  await expect(page.getByText(`synthetic-payment-${marker}`, { exact: true })).toBeVisible();
  await menu(page, 'Ürünler').click(); const product = page.getByRole('button', { name: 'Summary fixture product', exact: true }); if (await product.getAttribute('aria-expanded') !== 'true') await product.click();
  const review=page.getByRole('button', { name: 'Kanal tercihini gözden geçir', exact: true });
  if(canPublish)await expect(review).toBeEnabled();else await expect(review).toBeDisabled();
  await menu(page, 'Genel bakış').click();
}
async function noSnapshot(page: Page, pending: boolean) {
  for (const name of ['Senkronizasyon', 'Ayarlar', 'Ürünler', 'Genel bakış', 'Ayarlar', 'Senkronizasyon']) {
    await menu(page, name).click();
    if (pending) await expect(page.getByRole('status', { name: '', exact: true }).filter({ hasText: 'Merkezi veriler yükleniyor…' })).toBeVisible();
    else await expect(page.getByRole('region', { name: 'Merkezi veriler kullanılamıyor', exact: true })).toBeVisible();
    await expect(page.locator('.stats-grid, .settings-grid, .job-error')).toHaveCount(0);
    await expect(menu(page, 'Senkronizasyon').locator('b')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Yeniden dene', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Kanal tercihini gözden geçir', exact: true })).toHaveCount(0);
    await expect(page.getByText('Henüz senkronizasyon işlemi yok.', { exact: true })).toHaveCount(0);
    await expect(page.getByText('Tanımlanmadı', { exact: true })).toHaveCount(0);
  }
}
async function flush(page: Page) { await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))); }

test.afterEach(async ({ page }, info: TestInfo) => {
  const state = guards.get(page); if (!state) return;
  await info.attach('synthetic-request-guard', { body: JSON.stringify({ reads: state.reads, writes: state.writes, foreign: state.external, unexpected: state.unexpected, pageErrors: state.pageErrors }, null, 2), contentType: 'application/json' });
  expect(state.external).toEqual([]); expect(state.unexpected).toEqual([]); expect(state.pageErrors).toEqual([]);
  expect(state.reads.every(read => read.key === undefined && read.csrf === undefined)).toBe(true);
  for (const write of state.writes) { expect(write.path).toBe('/auth/logout'); expect(write.method).toBe('POST'); expect(write.body).toEqual({}); expect(write.key).toMatch(/^[\da-f-]{36}$/i); expect(write.csrf).toMatch(/^synthetic-csrf-/); }
});

for (const transition of ['same-account', 'different-actor', 'role-change', 'capability-loss'] as const) test(`${transition}: held admission hides all previous summaries and targets until a complete new snapshot`, async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await loaded(page); await snapshot(page, 1); const original = await journals(page);
  await expire(page, state);
  if (transition === 'different-actor') state.actor.id = id(2);
  if (transition === 'role-change') {state.actor.role = 'operator';state.actor.capabilities=['catalog.edit','price.edit','channel.publish'];}
  if (transition === 'capability-loss') state.actor.capabilities=['catalog.edit','price.edit','stock.adjust'];
  state.data(2); state.holdBootstrap(); await admit(page); await expect.poll(() => state.held.length).toBe(3); await noSnapshot(page, true);
  await state.release(0); await state.release(1); await noSnapshot(page, true); await state.release(2);
  await menu(page, 'Genel bakış').click(); await loaded(page); await snapshot(page, 2, transition !== 'capability-loss', transition !== 'role-change' && transition !== 'capability-loss');
  await expect(page.getByText('SUMMARY-JOB-1', { exact: true })).toHaveCount(0); expect(await journals(page)).toEqual(original); expect(state.writes).toEqual([]);
});

for (const path of endpoints) for (const failure of ['http', 'network'] as const) test(`${path}/${failure}: failed new bootstrap stays unavailable; keyboard read retry accepts genuine empty/unconfigured data`, async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await loaded(page); const original = await journals(page); await expire(page, state);
  state.data(2); state.next(path, failure === 'http' ? { status: 503 } : { network: true }); await admit(page);
  await expect(page.getByRole('region', { name: 'Merkezi veriler kullanılamıyor', exact: true })).toBeVisible(); await noSnapshot(page, false);
  await expect(page.locator('main.main-content > .notice.error')).toBeVisible();
  state.data(3, { emptyJobs: true, configured: false });
  const retry = page.getByRole('button', { name: 'Merkezi verileri yeniden yükle', exact: true }); await retry.focus(); await page.keyboard.press('Enter');
  await expect(refresh(page)).toBeEnabled(); await overview(page, 3);
  await menu(page, 'Senkronizasyon').click(); await expect(page.getByText('Henüz senkronizasyon işlemi yok.', { exact: true })).toBeVisible();
  await menu(page, 'Ayarlar').click(); await expect(page.getByText('synthetic-environment-3', { exact: true })).toBeVisible(); await expect(page.getByText('Tanımlanmadı', { exact: true })).toBeVisible();
  await menu(page, 'Ürünler').click(); await page.getByRole('button', { name: 'Summary fixture product', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Kanal tercihini gözden geçir', exact: true })).toBeEnabled();
  await expect(page.getByText('Trendyol yayını için bağlantı bilgilerinin tanımlanması gerekir.',{exact:true})).toBeVisible();
  expect(await journals(page)).toEqual(original); expect(state.writes).toEqual([]);
});

for (const oldStatus of [200, 401]) test(`A/B/A old ${oldStatus}: held previous read cannot replace accepted summaries, pending state, failure or auth`, async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await loaded(page); const original = await journals(page);
  // Finish the initial list read before arming the next refresh's synthetic 401.
  await menu(page, 'Ürünler').click(); await expect(page.getByRole('button', { name: 'Summary fixture product', exact: true })).toBeVisible(); await menu(page, 'Genel bakış').click();
  state.next('/dashboard', { hold: true }); state.next('/products', { status: 401 }); await refresh(page).click();
  await expect.poll(() => state.held.length).toBe(1); await expect(page.getByRole('button', { name: 'Giriş yap', exact: true })).toBeVisible();
  state.actor.id = id(2); state.data(2); await admit(page); await loaded(page); await expire(page, state);
  state.actor.id = id(1); state.data(3); await admit(page); await loaded(page); await snapshot(page, 3);
  state.next('/sync/jobs', { hold: true }); await refresh(page).click(); await expect.poll(() => state.held.length).toBe(2);
  if (oldStatus === 401) { await state.release(1, 503); await expect(page.locator('main.main-content > .notice.error')).toHaveText(/Synthetic \/sync\/jobs unavailable/); }
  const notices = await page.locator('main.main-content > .notice').allTextContents(); await state.release(0, oldStatus); await flush(page);
  await expect(page.locator('.app-shell')).toBeVisible(); await expect(page.getByRole('button', { name: 'Giriş yap', exact: true })).toHaveCount(0);
  await expect(page.locator('.stat-card strong').first()).toHaveText('11.103'); expect(await page.locator('main.main-content > .notice').allTextContents()).toEqual(notices);
  if (oldStatus === 200) { await expect(page.locator('.page-heading').getByRole('button', { name: 'Yükleniyor…', exact: true })).toBeDisabled(); await state.release(1, 503); }
  await expect(refresh(page)).toBeEnabled(); await snapshot(page, 3); expect(await journals(page)).toEqual(original); expect(state.writes).toEqual([]);
  expect(state.reads.filter(read => read.path === '/auth/me').map(read => read.actor)).toEqual([id(1), id(2), id(1)]);
});

test('logout retires accepted summaries before same-account admission and rejects an old pending success', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await loaded(page); const original = await journals(page);
  state.next('/dashboard', { hold: true }); await refresh(page).click(); await expect.poll(() => state.held.length).toBe(1);
  const beforeLogout = state.reads.filter(read => endpoints.includes(read.path as Endpoint)).length;
  await page.getByRole('button', { name: 'Çıkış', exact: true }).click(); await expect(page.getByRole('button', { name: 'Giriş yap', exact: true })).toBeVisible();
  expect(state.reads.filter(read => endpoints.includes(read.path as Endpoint))).toHaveLength(beforeLogout); await expect(page.locator('.stats-grid, .job-error, .settings-grid')).toHaveCount(0);
  state.data(2); state.holdBootstrap(); await admit(page); await expect.poll(() => state.held.length).toBe(4); await noSnapshot(page, true);
  await state.release(0); await flush(page); await noSnapshot(page, true);
  for (let index = 1; index < 4; ++index) await state.release(index);
  await menu(page, 'Genel bakış').click(); await loaded(page); await snapshot(page, 2); expect(state.writes).toHaveLength(1); expect(await journals(page)).toEqual(original);
});

test('ordinary refresh preserves its accepted snapshot and draft on failure; repeated refresh replaces only current summaries', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await loaded(page); const original = await journals(page);
  state.next('/dashboard', { hold: true }); await refresh(page).click(); await expect.poll(() => state.held.length).toBe(1);
  await page.getByRole('button', { name: 'Yeni ürün', exact: true }).click(); const dialog = page.getByRole('dialog', { name: 'Yeni ürün', exact: true });
  await dialog.getByRole('textbox', { name: 'Ürün adı *', exact: true }).fill('PRESERVED-SUMMARY-DRAFT'); await state.release(0, 503);
  await expect(dialog.getByRole('textbox', { name: 'Ürün adı *', exact: true })).toHaveValue('PRESERVED-SUMMARY-DRAFT'); await expect(page.locator('.stat-card strong').first()).toHaveText('11.101');
  await expect(page.locator('main.main-content > .notice.error')).toBeVisible();
  // Closing this existing dialog deliberately clears its shared error; inspect it before close.
  page.once('dialog', prompt => prompt.accept());await page.keyboard.press('Escape'); await expect(dialog).toHaveCount(0);
  for (const marker of [2, 3]) { state.data(marker); await refresh(page).click(); await loaded(page); await snapshot(page, marker); }
  expect(await journals(page)).toEqual(original); expect(state.writes).toEqual([]);
});

test('390px keyboard navigation and retry keep held/failed admission honest across existing menu views', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); const state = await fixture(page); await page.goto('/'); await loaded(page); await expire(page, state);
  state.data(2); state.holdBootstrap(); await admit(page); await expect.poll(() => state.held.length).toBe(3);
  for (const name of ['Ayarlar', 'Senkronizasyon', 'Genel bakış', 'Senkronizasyon', 'Ayarlar']) { const button = menu(page, name); await button.focus(); await page.keyboard.press('Enter'); await expect(button).toBeFocused(); await expect(button).toHaveAttribute('aria-current', 'page'); await expect(page.locator('.settings-grid, .stats-grid, .job-error')).toHaveCount(0); }
  await state.release(0); await state.release(1); await state.release(2, 503); const retry = page.getByRole('button', { name: 'Merkezi verileri yeniden yükle', exact: true }); await expect(retry).toBeVisible(); await retry.focus(); await page.keyboard.press('Enter');
  await expect(refresh(page)).toBeEnabled(); await expect(page.getByText('synthetic-environment-2', { exact: true })).toBeVisible();
  const bounds = await retry.count(); expect(bounds).toBe(0); expect(state.writes).toEqual([]);
});
