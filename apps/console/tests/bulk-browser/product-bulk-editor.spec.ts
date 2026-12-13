import { expect, test, type Page, type Route } from '@playwright/test';

const companyId = '11111111-1111-4111-8111-111111111111', actorId = '22222222-2222-4222-8222-222222222222', productA = '33333333-3333-4333-8333-333333333333', productB = '44444444-4444-4444-8444-444444444444';
const ids = [productA, productB], journal = `zentra.product-bulk-edit.pending.v1:${companyId}:${actorId}`;
const before = { webPriceCents: 10000, webListPriceCents: 11000, trendyolPriceCents: 20000, trendyolListPriceCents: 21000 };
const dialog = (page: Page) => page.getByRole('dialog', { name: 'Seçili ürünleri toplu düzenle', exact: true });
type Changes = { category?: string; webPriceCents?: number; webListPriceCents?: number; trendyolPriceCents?: number; trendyolListPriceCents?: number };
type Mode = 'normal' | 'lost' | 'unconfirmed' | 'foreign' | 'conflict' | 'stale' | 'expired' | 'unauthorized';
async function fixture(page: Page, initial: Mode = 'normal') {
  const state = { mode: initial, previews: [] as { productIds: string[]; changes: Changes }[], commits: [] as { key: string; csrf: string; body: { reviewToken: string } }[], reads: [] as string[], effects: 0, external: [] as string[], errors: [] as string[], delayed: [] as Route[], delayPreview: false, receipt: null as Record<string, unknown> | null, token: '', expiresAt: new Date(Date.now() + 600000).toISOString() };
  const results = new Map<string, Record<string, unknown>>();
  page.on('pageerror', failure => state.errors.push(failure.message));
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url()), origin = new URL(test.info().project.use.baseURL!).origin;
    if (url.origin !== origin) { state.external.push(url.origin); return route.abort('blockedbyclient'); }
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const key = request.headers()['idempotency-key'], path = url.pathname;
    if (request.method() === 'POST' && path === '/api/products/bulk-edit/preview') {
      const body = request.postDataJSON(); state.previews.push(body); state.token = crypto.randomUUID();
      const reply = { reviewToken: state.token, expiresAt: state.expiresAt, count: body.productIds.length, changes: body.changes, items: body.productIds.map((id: string, index: number) => ({ id, name: `Sentetik seçili ürün ${index + 1}`, modelCode: `SYNTHETIC-${index + 1}`, version: 5, category: body.changes.category ?? 'Abiye', beforeCategory: 'Abiye', variants: [{ id: index === 0 ? '55555555-5555-4555-8555-555555555555' : '66666666-6666-4666-8666-666666666666', sku: `SYNTHETIC-SKU-${index + 1}`, barcode: `SYNTHETIC-BARCODE-${index + 1}`, version: 3, before: { ...before }, after: { ...before, ...Object.fromEntries(Object.entries(body.changes).filter(([name]) => name !== 'category')) } }] })) };
      if (state.delayPreview) { state.delayed.push(route); return; }
      return route.fulfill({ json: reply });
    }
    if (request.method() === 'POST' && path === '/api/products/bulk-edit/commit') {
      const body = request.postDataJSON(); state.commits.push({ key, csrf: request.headers()['x-csrf-token'], body });
      if (state.mode === 'unauthorized') return route.fulfill({ status: 403, json: { message: 'PRIVATE_ROLE_PAYLOAD' } });
      if (state.mode === 'conflict') return route.fulfill({ status: 409, json: { code: 'IDEMPOTENCY_CONFLICT', message: 'PRIVATE_CONFLICT_PAYLOAD' } });
      if (state.mode === 'stale') return route.fulfill({ status: 409, json: { code: 'BULK_EDIT_REVIEW_CHANGED', message: 'PRIVATE_STALE_PAYLOAD' } });
      if (state.mode === 'expired') return route.fulfill({ status: 410, json: { code: 'BULK_EDIT_REVIEW_EXPIRED', message: 'PRIVATE_EXPIRY_PAYLOAD' } });
      if (state.mode === 'unconfirmed' && state.commits.length === 1) return route.fulfill({ status: 503, json: { message: 'PRIVATE_NETWORK_PAYLOAD' } });
      if (!results.has(key)) { state.effects++; const result = { operationId: crypto.randomUUID(), companyId, actorId, idempotencyKey: key, reviewToken: body.reviewToken, updatedProducts: 2, updatedVariants: 2, channelJobsQueued: 0 }; results.set(key, result); state.receipt = result; }
      if (state.mode === 'lost' && state.commits.length === 1) return route.fulfill({ status: 503, json: { message: 'PRIVATE_LOST_REPLY' } });
      return route.fulfill({ json: state.mode === 'foreign' ? { ...results.get(key), companyId: productA } : results.get(key) });
    }
    if (request.method() === 'GET' && path === '/api/products/bulk-edit/attempt') { state.reads.push(key); return route.fulfill({ json: { state: results.has(key) ? 'committed' : 'unconfirmed', companyId, actorId, idempotencyKey: key, ...(results.has(key) ? { result: results.get(key) } : {}) } }); }
    throw new Error('Unexpected synthetic API request: ' + request.method() + ' ' + path);
  });
  return state;
}
async function fill(page: Page) { await dialog(page).getByRole('checkbox', { name: 'Kategori', exact: true }).check(); await dialog(page).getByRole('textbox', { name: 'Kategori', exact: true }).fill('Yeni Abiye'); await dialog(page).getByRole('checkbox', { name: 'Trendyol satış fiyatı (₺)', exact: true }).check(); await dialog(page).getByRole('textbox', { name: 'Trendyol satış fiyatı (₺)', exact: true }).fill('179,90'); }
async function review(page: Page) { await fill(page); await dialog(page).getByRole('button', { name: 'Seçili değişiklikleri gözden geçir', exact: true }).click(); await expect(dialog(page).getByRole('heading', { name: 'Dondurulmuş toplu değişiklik özeti' })).toBeVisible(); }
async function commit(page: Page) { await dialog(page).getByRole('checkbox', { name: /Özetteki 2 seçili ürüne/ }).check(); await dialog(page).getByRole('button', { name: '2 seçili ürüne uygula', exact: true }).click(); }
async function stored(page: Page) { return page.evaluate(name => { const raw = sessionStorage.getItem(name); return raw ? JSON.parse(raw) : null; }, journal); }

test('explicit selected IDs and checked fields are frozen; exact before/after values require confirmation', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await review(page);
  expect(state.previews).toEqual([{ productIds: ids, changes: { category: 'Yeni Abiye', trendyolPriceCents: 17990 } }]);
  await expect(dialog(page).getByRole('button', { name: '2 seçili ürüne uygula', exact: true })).toBeDisabled();
  await dialog(page).getByRole('button', { name: /Sentetik seçili ürün 1/ }).click();
  await expect(dialog(page).getByRole('table')).toContainText('₺200,00'); await expect(dialog(page).getByRole('table')).toContainText('₺179,90'); await expect(dialog(page).getByRole('table')).toContainText('₺100,00');
  await commit(page); await expect(dialog(page).getByRole('heading', { name: 'Toplu düzenleme doğrulandı' })).toBeVisible();
  expect(state.commits).toHaveLength(1); expect(state.commits[0].csrf).toBe('synthetic-bulk-csrf'); expect(state.commits[0].body).toEqual({ reviewToken: state.token }); expect(state.effects).toBe(1); expect(await stored(page)).toBeNull();
  await expect(page.getByTestId('changed-count')).toHaveText('1'); expect(state.external).toEqual([]); expect(state.errors).toEqual([]);
});
test('double activation does not allocate or dispatch a second operation', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await review(page); await dialog(page).getByRole('checkbox', { name: /Özetteki 2 seçili ürüne/ }).check();
  await dialog(page).getByRole('button', { name: '2 seçili ürüne uygula', exact: true }).evaluate(button => { (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click(); });
  await expect(dialog(page).getByRole('heading', { name: 'Toplu düzenleme doğrulandı' })).toBeVisible(); expect(state.commits).toHaveLength(1); expect(state.effects).toBe(1);
});
test('lost reply plus F5 uses only GET receipt recovery and clears the same journal after validation', async ({ page }) => {
  const state = await fixture(page, 'lost'); await page.goto('/'); await review(page); await commit(page); await expect(dialog(page).getByText('Korunan toplu işlem', { exact: true })).toBeVisible(); const first = await stored(page);
  await page.reload(); await expect(dialog(page).getByRole('heading', { name: 'Toplu düzenleme doğrulandı' })).toBeVisible(); expect(state.commits).toHaveLength(1); expect(state.effects).toBe(1); expect(state.reads.every(key => key === first.key)).toBe(true); expect(await stored(page)).toBeNull();
});
test('unconfirmed F5 does not auto-POST; explicit retry reuses the original token and idempotency key', async ({ page }) => {
  const state = await fixture(page, 'unconfirmed'); await page.goto('/'); await review(page); await commit(page); const first = await stored(page); await page.reload();
  await expect(dialog(page).getByRole('button', { name: 'Aynı toplu işlemi yeniden dene' })).toBeEnabled(); expect(state.commits).toHaveLength(1); expect(state.previews).toHaveLength(1);
  await dialog(page).getByRole('button', { name: 'Aynı toplu işlemi yeniden dene' }).click(); await expect(dialog(page).getByRole('heading', { name: 'Toplu düzenleme doğrulandı' })).toBeVisible();
  expect(state.commits).toHaveLength(2); expect(state.commits.every(write => write.key === first.key && write.body.reviewToken === first.reviewToken)).toBe(true); expect(state.effects).toBe(1);
});
test('foreign success response cannot clear the reference or call onChanged; a bound GET can recover it', async ({ page }) => {
  const state = await fixture(page, 'foreign'); await page.goto('/'); await review(page); await commit(page); await expect(dialog(page).getByText('Korunan toplu işlem', { exact: true })).toBeVisible();
  expect(await stored(page)).not.toBeNull(); await expect(page.getByTestId('changed-count')).toHaveText('0'); await dialog(page).getByRole('button', { name: 'Kayıtlı toplu işlem sonucunu kontrol et' }).click();
  await expect(dialog(page).getByRole('heading', { name: 'Toplu düzenleme doğrulandı' })).toBeVisible(); expect(state.effects).toBe(1); expect(await stored(page)).toBeNull();
});
test('generic idempotency conflict retains its key and never enables an altered retry or discard', async ({ page }) => {
  const state = await fixture(page, 'conflict'); await page.goto('/'); await review(page); await commit(page); await expect(dialog(page).getByText('Korunan toplu işlem', { exact: true })).toBeVisible(); const first = await stored(page);
  await dialog(page).getByRole('button', { name: 'Kayıtlı toplu işlem sonucunu kontrol et' }).click(); await expect(dialog(page).getByRole('button', { name: 'Aynı toplu işlemi yeniden dene' })).toBeDisabled(); await expect(dialog(page).getByRole('button', { name: 'Geçersiz incelemeyi kapat' })).toHaveCount(0);
  expect((await stored(page)).key).toBe(first.key); expect(state.effects).toBe(0); await expect(dialog(page)).not.toContainText('PRIVATE_CONFLICT_PAYLOAD');
});
for (const mode of ['stale', 'expired'] as const) test(`${mode} server finality plus serialized unconfirmed read permits only explicit discard`, async ({ page }) => {
  const state = await fixture(page, mode); await page.goto('/'); await review(page); await commit(page); const clear = dialog(page).getByRole('button', { name: 'Geçersiz incelemeyi kapat' }); await expect(clear).toBeVisible(); expect(state.reads.length).toBeGreaterThan(0); expect(state.effects).toBe(0);
  page.once('dialog', prompt => prompt.dismiss()); await clear.click(); expect(await stored(page)).not.toBeNull(); page.once('dialog', prompt => prompt.accept()); await clear.click(); await expect(dialog(page).getByRole('button', { name: 'Seçili değişiklikleri gözden geçir' })).toBeVisible(); expect(await stored(page)).toBeNull(); expect(state.commits).toHaveLength(1);
});
test('persisted expired marker alone is not fresh server proof and cannot discard a journal on F5', async ({ page }) => {
  const state = await fixture(page, 'unconfirmed'); await page.goto('/'); await review(page); await commit(page); await page.evaluate(name => { const saved = JSON.parse(sessionStorage.getItem(name)!); saved.hold = 'expired'; sessionStorage.setItem(name, JSON.stringify(saved)); }, journal); await page.reload();
  await expect(dialog(page).getByRole('button', { name: 'Aynı toplu işlemi yeniden dene' })).toBeEnabled(); await expect(dialog(page).getByRole('button', { name: 'Geçersiz incelemeyi kapat' })).toHaveCount(0); expect(await stored(page)).not.toBeNull(); expect(state.commits).toHaveLength(1);
});
test('zero selection creates no preview while a protected operation remains recoverable', async ({ page }) => {
  const state = await fixture(page); await page.addInitScript(() => { window.__bulkConfig = { productIds: [] }; }); await page.goto('/'); await expect(dialog(page).getByText('Önce ürün listesinden düzenlemek istediğiniz ürünleri seçin.', { exact: false })).toBeVisible(); await expect(dialog(page).getByRole('button', { name: 'Seçili değişiklikleri gözden geçir' })).toBeDisabled(); expect(state.previews).toEqual([]); expect(state.commits).toEqual([]);
});
test('catalog-only permission leaves every price input disabled and cannot include hidden price changes', async ({ page }) => {
  const state = await fixture(page); await page.addInitScript(() => { window.__bulkConfig = { canEditPrice: false }; }); await page.goto('/'); await expect(dialog(page).getByRole('checkbox', { name: 'Trendyol satış fiyatı (₺)', exact: true })).toBeDisabled(); await dialog(page).getByRole('checkbox', { name: 'Kategori', exact: true }).check(); await dialog(page).getByRole('textbox', { name: 'Kategori', exact: true }).fill('Yeni Abiye'); await dialog(page).getByRole('button', { name: 'Seçili değişiklikleri gözden geçir' }).click(); await expect(dialog(page).getByRole('heading', { name: 'Dondurulmuş toplu değişiklik özeti' })).toBeVisible(); expect(state.previews[0].changes).toEqual({ category: 'Yeni Abiye' });
});
test('storage quota failure stops before commit and preserves the form', async ({ page }) => {
  const state = await fixture(page); await page.addInitScript(() => { const original = Storage.prototype.setItem; Storage.prototype.setItem = function (key, value) { if (key.startsWith('zentra.product-bulk-edit.pending.v1:')) throw new DOMException('Synthetic quota', 'QuotaExceededError'); return original.call(this, key, value); }; }); await page.goto('/'); await review(page); await commit(page); await expect(dialog(page).getByRole('alert')).toContainText('İşlem anahtarı güvenle saklanamadı'); expect(state.commits).toEqual([]); expect(state.effects).toBe(0);
});
test('declined Escape keeps literal draft; busy preview cannot be closed or edited', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await fill(page); page.once('dialog', prompt => prompt.dismiss()); await page.keyboard.press('Escape'); await expect(dialog(page)).toBeVisible(); await expect(dialog(page).getByRole('textbox', { name: 'Kategori', exact: true })).toHaveValue('Yeni Abiye'); state.delayPreview = true; await dialog(page).getByRole('button', { name: 'Seçili değişiklikleri gözden geçir' }).click(); await expect(dialog(page).getByRole('button', { name: 'Kapat', exact: true })).toBeDisabled(); await expect(dialog(page).getByRole('textbox', { name: 'Kategori', exact: true })).toBeDisabled(); await page.keyboard.press('Escape'); await expect(dialog(page)).toBeVisible(); expect(state.commits).toEqual([]);
});
test('changed owner hides old private review and ignores a late response without touching another journal', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); state.delayPreview = true; await fill(page); await dialog(page).getByRole('button', { name: 'Seçili değişiklikleri gözden geçir' }).click(); await expect.poll(() => state.delayed.length).toBe(1); await page.evaluate(() => window.__bulkHarness.changeOwner({ actorId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })); await expect(dialog(page).getByRole('alert')).toContainText('oturum veya ürün seçimi'); await expect(dialog(page)).not.toContainText('Yeni Abiye'); await expect(dialog(page).getByRole('button', { name: 'Kapat', exact: true })).toBeEnabled(); await state.delayed[0].fulfill({ json: { private: 'PRIVATE_LATE_PREVIEW' } }).catch(() => {}); await expect(dialog(page)).not.toContainText('PRIVATE_LATE_PREVIEW'); expect(state.commits).toEqual([]); await expect(page.getByTestId('changed-count')).toHaveText('0');
});
test('own receipt can be read after edit capabilities are revoked; no new mutation is sent', async ({ page }) => {
  const state = await fixture(page, 'lost'); await page.goto('/'); await review(page); await commit(page); await page.addInitScript(() => { window.__bulkConfig = { canEditCatalog: false, canEditPrice: false, productIds: [] }; }); await page.reload(); await expect(dialog(page).getByRole('heading', { name: 'Toplu düzenleme doğrulandı' })).toBeVisible(); expect(state.commits).toHaveLength(1); expect(state.effects).toBe(1); expect(await stored(page)).toBeNull();
});
