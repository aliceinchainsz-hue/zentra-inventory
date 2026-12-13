import { unavailableLocalBackups } from './fixtures/local-backup-status';
import { test, expect, type Page, type Route } from '@playwright/test';
const apiBase = process.env.ZENTRA_REAL_API_URL || 'http://127.0.0.1:4100/api';
const consoleOrigin = `http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT || 3000}`;
const company = { id: 'a7cb1858-1e5d-4a1d-a682-9d3f5d9cd3dd', slug: 'default-company', displayName: 'Default Company', accountKind: 'owner-free' };
async function fixture(page: Page) {
  const api = new URL(apiBase), unexpected: string[] = [], held: Route[] = [], errors: string[] = [];
  let profile: 'valid' | 'hold' | 'invalid' | 'unauthorized' = 'valid';
  const headers = { 'access-control-allow-origin': consoleOrigin, 'access-control-allow-credentials': 'true',
    'access-control-allow-headers': 'Content-Type, X-CSRF-Token, Idempotency-Key', 'access-control-allow-methods': 'GET,POST,OPTIONS' };
  const reply = (route: Route, body: unknown, status = 200) => route.fulfill({ status, json: body, headers });
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    if (await unavailableLocalBackups(route, apiBase, new URL(page.url()).origin)) return;
    const request = route.request(), url = new URL(request.url());
    if (url.origin === consoleOrigin && ['GET', 'HEAD'].includes(request.method())) return route.continue();
    if (url.origin !== api.origin || !url.pathname.startsWith(api.pathname + '/')) { unexpected.push('external'); return route.abort(); }
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const path = url.pathname.slice(api.pathname.length);
    if (path === '/auth/logout' && request.method() === 'POST') return reply(route, { ok: true });
    if (request.method() !== 'GET') { unexpected.push(request.method() + ' ' + path); return route.abort(); }
    if (path === '/auth/me') return reply(route, { user: { id: 'fd41e773-5d28-4d2e-974c-4a50e4a8f756', name: 'Synthetic owner', email: 'synthetic@example.invalid', role: 'admin' }, csrfToken: 'synthetic-csrf' });
    if (path === '/company/profile') {
      if (profile === 'hold') { held.push(route); return; }
      if (profile === 'unauthorized') return reply(route, { message: 'Synthetic session expired' }, 401);
      return reply(route, profile === 'invalid' ? { productName: 'Zentra Inventory', company: { ...company, accountKind: 'paid' } } : { productName: 'Zentra Inventory', company });
    }
    if (path === '/auth/status') return reply(route, { setupRequired: false });
    if (path === '/dashboard') return reply(route, { products: 0, variants: 0, stockUnits: 0, availableUnits: 0, openIssues: 0, pendingJobs: 0 });
    if (path === '/settings/status') return reply(route, { environment: 'synthetic', payment: { mode: 'test' }, trendyol: { configured: false, writesEnabled: false } });
    if (path === '/sync/jobs') return reply(route, { items: [] });
    if (path === '/products' || path === '/inventory/movements') return reply(route, { items: [], total: 0, pageCursor: 'synthetic.empty.one', nextCursor: null, asOf: '2026-10-08T16:00:00.000001Z' });
    unexpected.push('GET ' + path); return route.abort();
  });
  return { held, unexpected, errors, mode: (next: typeof profile) => { profile = next; },
    release: async (index: number) => { await reply(held[index], { productName: 'Zentra Inventory', company: { ...company, displayName: 'OLD-PROFILE-MUST-NOT-APPEAR' } }).catch(() => {}); } };
}
test('390px management identifies the product and the ZN company separately', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); const state = await fixture(page); await page.goto('/');
  await expect(page).toHaveTitle('Zentra Inventory · Yönetim');
  const profile = page.getByRole('region', { name: 'Firma profili' });
  await expect(profile.getByText('Default Company', { exact: true })).toBeVisible();
  await expect(profile.getByText('Firma hesabı · Ücretsiz')).toBeVisible();
  await expect(page.locator('.sidebar .wordmark')).toContainText('Zentra Inventory');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(state.unexpected).toEqual([]); expect(state.errors).toEqual([]);
});
test('malformed company replies show no invented firm; retry is a read only', async ({ page }) => {
  const state = await fixture(page); state.mode('invalid'); await page.goto('/');
  const profile = page.getByRole('region', { name: 'Firma profili' });
  await expect(profile.getByRole('alert')).toHaveText('Firma bilgisi yüklenemedi.');
  await expect(profile.getByText('Default Company', { exact: true })).toHaveCount(0);
  await expect(page.locator('.sidebar').getByText('ZENTRA', { exact: true })).toHaveCount(0);
  state.mode('valid'); await profile.getByRole('button', { name: 'Firma bilgisini yeniden oku' }).click();
  await expect(profile.getByText('Default Company', { exact: true })).toBeVisible();
  expect(state.unexpected).toEqual([]); expect(state.errors).toEqual([]);
});
test('held profile cannot survive logout and same-account reauthentication', async ({ page }) => {
  const state = await fixture(page); state.mode('hold'); await page.goto('/');
  await expect.poll(() => state.held.length).toBe(1);
  await page.getByRole('button', { name: 'Çıkış' }).click();
  await expect(page.getByRole('button', { name: 'Giriş yap', exact: true })).toBeVisible();
  state.mode('valid'); await page.getByRole('button', { name: 'Bağlantı durumunu yeniden kontrol et' }).click();
  await expect(page.getByRole('region', { name: 'Firma profili' }).getByText('Default Company', { exact: true })).toBeVisible();
  await state.release(0); await expect(page.getByText('OLD-PROFILE-MUST-NOT-APPEAR')).toHaveCount(0);
  expect(state.unexpected).toEqual([]); expect(state.errors).toEqual([]);
});
test('unauthorized company read retires the current admission', async ({ page }) => {
  const state = await fixture(page); state.mode('unauthorized'); await page.goto('/');
  await expect(page.getByRole('button', { name: 'Giriş yap', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Firma profili' })).toHaveCount(0);
  expect(state.unexpected).toEqual([]); expect(state.errors).toEqual([]);
});
