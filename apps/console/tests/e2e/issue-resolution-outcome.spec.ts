import { syntheticCompanyProfile } from './fixtures/company-profile';
import { unavailableLocalBackups } from './fixtures/local-backup-status';
import { test, expect, type Page } from '@playwright/test';

const apiBase = process.env.ZENTRA_REAL_API_URL || 'http://127.0.0.1:4100/api';
const origin = `http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT || 3000}`;
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
async function fixture(page: Page, first: unknown, status = 200) {
  const writes: { key: string; body: unknown }[] = [], blocked: string[] = [];
  let resolved = false;
  const issue = { id: id(10), variant_id: id(2), productId: id(1), productName: 'Synthetic issue product', sku: 'SYN-ISSUE', reference: 'SYN-COUNT', kind: 'count_shortfall', detail: 'Synthetic only', resolved_at: null, created_at: '2026-10-08T00:00:00.000Z' };
  const variant = { id: id(2), sku: 'SYN-ISSUE', barcode: '000Synthetic', options: {}, priceCents: 10000, listPriceCents: 10000, vatRate: 10, origin: 'TR', balance: 20, reserved: 0, allocated: 0, safety: 0, available: 20, version: 2 };
  const product = { id: id(1), name: issue.productName, description: 'Synthetic only', brand: 'ZN', category: 'Elbise', modelCode: 'SYN', status: 'active', websitePublished: false, images: [], version: 3, variants: [variant] };
  const list = (items: unknown[]) => ({ items, total: items.length, pageCursor: 'synthetic-one', nextCursor: null, asOf: '2026-10-08T00:00:00.000000Z' });
  const headers = { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'Content-Type, X-CSRF-Token, Idempotency-Key', 'access-control-allow-methods': 'GET,POST,OPTIONS' };
  await page.route('**/*', async route => {
    if (await unavailableLocalBackups(route, apiBase, new URL(page.url()).origin)) return;
    if (await syntheticCompanyProfile(route, apiBase, new URL(page.url()).origin)) return;
    const request = route.request(), url = new URL(request.url()), method = request.method();
    if (url.origin === origin && ['GET', 'HEAD'].includes(method)) return route.continue();
    if (url.origin !== new URL(apiBase).origin || !url.pathname.startsWith('/api/')) { blocked.push(method + ' ' + url.pathname); return route.abort(); }
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const path = url.pathname.slice(4), send = (json: unknown, code = 200) => route.fulfill({ status: code, json, headers });
    if (method === 'POST' && path === `/inventory/issues/${issue.id}/resolve`) {
      writes.push({ key: request.headers()['idempotency-key'], body: request.postDataJSON() });
      expect(writes.length).toBeLessThanOrEqual(2);
      if (writes.length === 1) return send(first, status);
      resolved = true; return send({ ok: true });
    }
    if (method !== 'GET') { blocked.push(method + ' ' + path); return route.abort(); }
    if (path === '/auth/me') return send({ user: { id: id(9), name: 'Synthetic staff', email: 'staff@synthetic.invalid', role: 'admin', active: true }, csrfToken: 'synthetic-issue-only' });
    if (path === '/auth/status') return send({ setupRequired: false });
    if (path === '/dashboard') return send({ products: 1, variants: 1, stockUnits: 20, availableUnits: 20, openIssues: resolved ? 0 : 1, pendingJobs: 0 });
    if (path === '/settings/status') return send({ environment: 'local', payment: { mode: 'test' }, trendyol: { configured: false, writesEnabled: false } });
    if (path === '/products') return send(list([product]));
    if (path === '/inventory/issues') return send(list(resolved ? [] : [issue]));
    if (path === '/inventory/stock') return send({ ...list([]), summary: { variants: 0, unavailable: 0, suspended: 0, deficit: 0 } });
    if (['/inventory/movements', '/audit', '/orders'].includes(path)) return send(list([]));
    if (['/sync/jobs', '/users'].includes(path)) return send({ items: [] });
    blocked.push(method + ' ' + path); return route.abort();
  });
  await page.goto('/'); await expect(page.getByRole('heading', { name: 'Her şey bir arada.' })).toBeVisible();
  await page.getByRole('navigation', { name: 'Ana menü', exact: true }).getByRole('button', { name: 'Stok & hareketler', exact: true }).click();
  await page.getByRole('button', { name: 'Çözümü kaydet', exact: true }).click();
  return { writes, blocked, form: page.getByRole('form', { name: 'Stok sorunu çözümü', exact: true }) };
}

for (const [label, value] of [['negative', { ok: false }], ['missing', {}], ['array', []], ['text', { ok: 'true' }], ['envelope', { result: { ok: true } }]] as const)
  test(`issue ${label}200 preserves raw draft and exact explicit retry`, async ({ page }) => {
    const state = await fixture(page, value), draft = '  Synthetic count and capacity checked  ';
    await state.form.getByLabel('Nasıl çözüldü? *').fill(draft);
    await state.form.getByRole('button', { name: 'Kontrol et ve kapat', exact: true }).click();
    await expect(page.locator('main.main-content > .notice.error')).toContainText('yanıtı doğrulanamadı');
    await expect(state.form.getByLabel('Nasıl çözüldü? *')).toHaveValue(draft);
    await expect(state.form.getByRole('button', { name: 'Kontrol et ve kapat', exact: true })).toBeEnabled();
    await expect(page.locator('main.main-content > .notice.success')).toHaveCount(0); expect(state.writes).toHaveLength(1);
    await state.form.getByRole('button', { name: 'Kontrol et ve kapat', exact: true }).click();
    await expect(state.form).toHaveCount(0); expect(state.writes).toHaveLength(2);
    expect(state.writes[0].key).toBeTruthy(); expect(state.writes[1]).toEqual(state.writes[0]);
    expect(state.writes[0].body).toEqual({ reason: draft.trim() });
    await expect(page.getByText('Stok sorunu gerekçenizle kapatıldı.', { exact: true })).toBeVisible(); expect(state.blocked).toEqual([]);
  });

test('a definite unresolved-capacity conflict keeps the issue form open without a success notice', async ({ page }) => {
  const state = await fixture(page, { message: 'Synthetic capacity remains unresolved', code: 'STOCK_DEFICIT' }, 409);
  await state.form.getByLabel('Nasıl çözüldü? *').fill('Synthetic resolution needs capacity review');
  await state.form.getByRole('button', { name: 'Kontrol et ve kapat', exact: true }).click();
  await expect(page.locator('main.main-content > .notice.error')).toContainText('Synthetic capacity remains unresolved');
  await expect(state.form.getByLabel('Nasıl çözüldü? *')).toHaveValue('Synthetic resolution needs capacity review');
  await expect(page.locator('main.main-content > .notice.success')).toHaveCount(0); expect(state.writes).toHaveLength(1); expect(state.blocked).toEqual([]);
});
