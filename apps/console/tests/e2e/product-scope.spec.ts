import { syntheticCompanyProfile } from './fixtures/company-profile';
import { unavailableLocalBackups } from './fixtures/local-backup-status';
import { privateListFixture } from './staff-page-fixture';
import { test, expect, type Page } from '@playwright/test';

const apiBase = process.env.ZENTRA_REAL_API_URL || 'http://127.0.0.1:4100/api';
const consoleOrigin = `http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT || 3000}`;
const actorId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const targetId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const saleId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const productId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

async function fixture(page: Page, mode: 'normal' | 'malformed' | 'conflict' | 'self' = 'normal') {
  const actor = { id: actorId, name: 'Fixture yönetici', email: 'admin@example.invalid', role: 'admin', active: true };
  const users = [actor, { id: targetId, name: 'Fixture personel', email: 'operator@example.invalid', role: mode === 'self' ? 'admin' : 'operator', active: true }];
  const product = { id: productId, name: 'Fotoğrafı düzenlenecek ürün', description: 'Synthetic fixture', brand: 'ZN', category: 'Elbise', modelCode: 'FIXTURE', images: ['/images/kadife-1.jpg'], status: 'active', websitePublished: true, version: 3, variants: [{ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', sku: 'SKU-GUNCEL', barcode: '000001', options: { size: 'M', color: 'Siyah' }, priceCents: 199900, listPriceCents: 199900, vatRate: 10, origin: 'TR', balance: 4, reserved: 1, allocated: 0, safety: 0, available: 3, version: 1 }] };
  const order = { id: saleId, channel: 'website', externalId: null, status: 'pending', totalCents: 125000, createdAt: '2026-10-01T12:00:00Z', expiresAt: '2026-10-01T12:15:00Z' };
  const requests: { path: string; body: Record<string, unknown>; key?: string; csrf?: string }[] = [];
  let accessCalls = 0, authenticated = true;
  await page.route(`${apiBase}/**`, async route => {
    if (await unavailableLocalBackups(route, apiBase, new URL(page.url()).origin)) return;
    if (await syntheticCompanyProfile(route, apiBase, new URL(page.url()).origin)) return;
    const request = route.request(), path = new URL(request.url()).pathname.replace('/api', '');
    const headers = { 'access-control-allow-origin': consoleOrigin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'Content-Type, X-CSRF-Token, Idempotency-Key', 'access-control-allow-methods': 'GET,POST,PATCH,OPTIONS' };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (request.method() === 'GET' && path === '/inventory/stock') return route.fulfill({ status: 200, json: { items: [], total: 0, pageCursor: 'stock-fixture-page-one', nextCursor: null, asOf: '2026-10-02T08:00:00.000000Z', summary: { variants: 0, unavailable: 0, suspended: 0, deficit: 0 } }, headers });
    if (path === '/auth/me' && !authenticated) return route.fulfill({ status: 401, json: { message: 'Oturum kapandı.' }, headers });
    if (request.method() === 'PATCH') {
      const body = request.postDataJSON();
      requests.push({ path, body, key: request.headers()['idempotency-key'], csrf: request.headers()['x-csrf-token'] });
      if (path === `/products/${productId}`) { const { version, ...intent } = body; product.images = body.images; ++product.version; return route.fulfill({ status: 200, json: { ok: true, actorId, productId, idempotencyKey: request.headers()['idempotency-key'], intent, beforeVersion: version, afterVersion: product.version, contentJobId: null }, headers }); }
      if (path.endsWith('/access')) {
        ++accessCalls;
        if (mode === 'conflict') return route.fulfill({ status: 409, json: { message: 'Aynı anahtar farklı istek.', code: 'IDEMPOTENCY_CONFLICT' }, headers });
        const user = users.find(item => path === `/users/${item.id}/access`)!;
        Object.assign(user, body);
        if (mode === 'malformed' && accessCalls === 1) return route.fulfill({ status: 200, json: {}, headers });
        if (user.id === actorId) authenticated = false;
        return route.fulfill({ status: 200, json: { user, changed: true, revokedSessions: 2 }, headers });
      }
    }
    const responses: Record<string, unknown> = {
      '/auth/me': { user: actor, csrfToken: 'fixture-csrf' }, '/auth/status': { setupRequired: false },
      '/products': { items: [product] }, '/dashboard': { products: 1, variants: 1, stockUnits: 4, availableUnits: 3, openIssues: 0, pendingJobs: 0 },
      '/sync/jobs': { items: [] }, '/inventory/movements': { items: [] }, '/inventory/issues': { items: [] },
      '/settings/status': { environment: 'local', payment: { mode: 'test' }, trendyol: { configured: false, writesEnabled: false } },
      '/users': { items: users }, '/audit': { items: [] }, '/orders': { items: [order] }, '/orders/review': { items: [order] },
      [`/orders/${saleId}`]: { ...order, lines: [{ id: '10000000-0000-4000-8000-000000000001', variantId: product.variants[0].id, externalLineId: null, productName: product.name, sku: 'SKU-GUNCEL', barcode: '000001', options: { size: 'M', color: 'Siyah' }, quantity: 1, unitPriceCents: 125000, appliedQuantity: 0, awaitingQuantity: 0, reservation: { quantity: 1, status: 'pending', expiresAt: order.expiresAt } }], movements: [{ id: '30000000-0000-4000-8000-000000000001', productName: product.name, sku: 'SKU-GUNCEL', kind: 'web_reserve', delta: 0, reservedDelta: 1, allocatedDelta: 0, balanceAfter: 4, reference: saleId, reason: 'Test reservation', createdAt: order.createdAt }] },
    };
    return route.fulfill({ status: 200, json: privateListFixture(path, responses[path]) ?? { ok: true }, headers });
  });
  return { requests, users };
}

test('Mevcut ürün fotoğrafları korunur ve sürümle düzenlenir', async ({ page }) => {
  const { requests } = await fixture(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Ana menü' }).getByRole('button', { name: 'Ürünler', exact: true }).click();
  await page.getByRole('button', { name: 'Fotoğrafı düzenlenecek ürün', exact: true }).click();
  await page.getByRole('button', { name: 'Bilgileri düzenle', exact: true }).click();
  const images = page.getByRole('textbox', { name: 'Görsel adresleri Her satıra bir HTTPS adresi veya /images/ dosya yolu. En fazla sekiz görsel.', exact: true });
  await expect(images).toHaveValue('/images/kadife-1.jpg');
  await images.fill('/images/kadife-1.jpg\n/images/kadife-2.jpg');
  await page.getByRole('button', { name: 'Değişiklikleri kaydet', exact: true }).click();
  await expect(page.getByText('Ürün bilgileri güncellendi.')).toBeVisible();
  const sent = requests.find(item => item.path === `/products/${productId}`)!;
  expect(sent.body.images).toEqual(['/images/kadife-1.jpg', '/images/kadife-2.jpg']);
  expect(sent.body.version).toBe(3);
});

test('Satış ayrıntısı orijinal fiyat, rezervasyon ve ortak stok referansını gösterir', async ({ page }) => {
  await fixture(page); await page.goto('/');
  await page.getByRole('navigation', { name: 'Ana menü' }).getByRole('button', { name: 'Satışlar', exact: true }).click();
  await page.getByRole('button', { name: `${saleId} satış ayrıntısını aç`, exact: true }).click();
  const detail = page.getByRole('region', { name: 'Satış ayrıntısı', exact: true });
  await expect(detail.getByRole('heading', { name: 'Satış ayrıntısı', exact: true })).toBeVisible();
  await expect(detail.getByText('SKU-GUNCEL').first()).toBeVisible();
  await expect(detail.getByRole('cell', { name: '₺1.250,00', exact: true })).toBeVisible();
  await expect(detail.getByText('Bekliyor · 1 adet', { exact: true })).toBeVisible();
  await expect(detail.getByText(saleId, { exact: true }).last()).toBeVisible();
});

test('Bozuk başarılı erişim yanıtı aynı anahtarı korur ve son yönetici arayüzde korunur', async ({ page }) => {
  const { requests, users } = await fixture(page, 'malformed'); await page.goto('/');
  await page.getByRole('navigation', { name: 'Ana menü' }).getByRole('button', { name: 'Ayarlar', exact: true }).click();
  await page.getByRole('button', { name: 'Fixture personel erişimini düzenle', exact: true }).click();
  await page.getByRole('combobox', { name: 'Hesap durumu', exact: true }).selectOption('closed');
  await page.getByRole('button', { name: 'Erişimi kaydet ve oturumları kapat', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Aynı işlemi yeniden dene', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Yenile', exact: true }).last().click();
  await expect(page.getByRole('button', { name: 'Aynı işlemi yeniden dene', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Aynı işlemi yeniden dene', exact: true }).click();
  await expect(page.getByText('Erişim güncellendi. Kullanıcının bütün açık oturumları kapatıldı.', { exact: true })).toBeVisible();
  const access = requests.filter(item => item.path.endsWith('/access'));
  expect(access).toHaveLength(2); expect(access[0].key).toBeTruthy(); expect(access[1].key).toBe(access[0].key); expect(access[1].body).toEqual(access[0].body); expect(access[0].csrf).toBe('fixture-csrf');
  expect(users[1].active).toBe(false);
  await page.getByRole('button', { name: 'Fixture yönetici erişimini düzenle', exact: true }).click();
  await page.getByRole('combobox', { name: 'Yetki', exact: true }).selectOption('operator');
  await expect(page.getByText(/Son aktif yönetici kapatılamaz/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Erişimi kaydet ve oturumları kapat', exact: true })).toBeDisabled();
});

test('Kendi rolünü değiştiren yönetici iptal edilen oturuma ait ekranı kullanmaya devam edemez', async ({ page }) => {
  await fixture(page, 'self'); await page.goto('/');
  await page.getByRole('navigation', { name: 'Ana menü' }).getByRole('button', { name: 'Ayarlar', exact: true }).click();
  await page.getByRole('button', { name: 'Fixture yönetici erişimini düzenle', exact: true }).click();
  await page.getByRole('combobox', { name: 'Yetki', exact: true }).selectOption('operator');
  await page.getByRole('button', { name: 'Erişimi kaydet ve oturumları kapat', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Giriş yap', exact: true })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Ana menü' })).toHaveCount(0);
});

test('Erişim anahtarı çelişkisi yeni bir işlem açmadan inceleme durumunu korur', async ({ page }) => {
  const { requests } = await fixture(page, 'conflict'); await page.goto('/');
  await page.getByRole('navigation', { name: 'Ana menü' }).getByRole('button', { name: 'Ayarlar', exact: true }).click();
  await page.getByRole('button', { name: 'Fixture personel erişimini düzenle', exact: true }).click();
  await page.getByRole('combobox', { name: 'Hesap durumu', exact: true }).selectOption('closed');
  await page.getByRole('button', { name: 'Erişimi kaydet ve oturumları kapat', exact: true }).click();
  await expect(page.getByText(/incele/i).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Fixture yönetici erişimini düzenle', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Aynı işlemi yeniden dene', exact: true })).toHaveCount(0);
  expect(requests.filter(item => item.path.endsWith('/access'))).toHaveLength(1);
});
