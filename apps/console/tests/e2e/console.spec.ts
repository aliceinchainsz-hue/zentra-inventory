import { syntheticCompanyProfile } from './fixtures/company-profile';
import { unavailableLocalBackups } from './fixtures/local-backup-status';
import { privateListFixture } from './staff-page-fixture';
import { expect, test, type Page } from '@playwright/test';
import { fillProductWizard } from './fixtures/product-wizard';
const apiBase = process.env.ZENTRA_REAL_API_URL || 'http://127.0.0.1:4100/api';
const consoleOrigin = `http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT || 3000}`;

const product = { id: 'product-1', name: 'Beyaz Keten Gömlek', description: 'Doğal dokulu günlük gömlek.', brand: 'ZENTRA', category: 'Gömlek', modelCode: 'KETEN-01', status: 'DRAFT', websitePublished: false, images: [], version: 1, variants: [{ id: 'variant-1', sku: 'GOMLEK-S', barcode: '0000123456', options: { size: 'S', color: 'Beyaz' }, priceCents: 199900, listPriceCents: null, vatRate: 10, origin: 'TR', balance: 20, reserved: 0, safety: 0, allocated: 8, available: 12, version: 1 }] };
const session = { user: { id: '00000000-0000-4000-8000-000000000099', name: 'Yerel Test', email: 'test@example.test', role: 'ADMIN' }, csrfToken: 'ui-contract-test-csrf' };

async function mockBackend(page: Page, authenticated = true) {
  const requests: { path: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
  await page.route(`${apiBase}/**`, async route => {
    if (await unavailableLocalBackups(route, apiBase, new URL(page.url()).origin)) return;
    if (await syntheticCompanyProfile(route, apiBase, new URL(page.url()).origin)) return;
    const request = route.request(); const path = new URL(request.url()).pathname.replace('/api', '');
    const headers = { 'access-control-allow-origin': consoleOrigin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'Content-Type, X-CSRF-Token, Idempotency-Key', 'access-control-allow-methods': 'GET,POST,PATCH,OPTIONS' };
    if (request.method() === 'OPTIONS') { await route.fulfill({ status: 204, headers }); return; }
    if (request.method() === 'POST' && path === '/inventory/variant-1/adjust') {
      const body=request.postDataJSON();requests.push({path,body,headers:request.headers()});
      return route.fulfill({status:200,json:{ok:true,balance:20+body.delta},headers});
    }
    if (request.method() === 'POST' && path === '/products') {
      const body=request.postDataJSON();requests.push({path,body,headers:request.headers()});
      return route.fulfill({status:201,json:{...body,id:'00000000-0000-4000-8000-000000000001',status:'draft',websitePublished:false,version:1,variants:body.variants.map((item:Record<string,unknown>,index:number)=>{const {initialStock,...variant}=item;return {...variant,id:'00000000-0000-4000-8000-'+String(index+2).padStart(12,'0'),balance:initialStock,reserved:0,safety:0,allocated:0,available:initialStock,version:1};})},headers});
    }
    if (request.method() === 'GET' && path === '/inventory/stock') return route.fulfill({ status: 200, json: { items: [], total: 0, pageCursor: 'stock-fixture-page-one', nextCursor: null, asOf: '2026-10-02T08:00:00.000000Z', summary: { variants: 0, unavailable: 0, suspended: 0, deficit: 0 } }, headers });
    if (request.method() !== 'GET') requests.push({ path, body: request.postDataJSON(), headers: request.headers() });
    if (path === '/auth/me' && !authenticated) { await route.fulfill({ status: 401, json: { message: 'Giriş gerekli.' }, headers }); return; }
    const responses: Record<string, unknown> = {
      '/auth/me': session, '/auth/status': { setupRequired: false }, '/auth/login': session,
      '/products': { items: [product] }, '/dashboard': { products: 1, variants: 1, stockUnits: 20, availableUnits: 12, openIssues: 0, pendingJobs: 0 },
      '/sync/jobs': { items: [] }, '/inventory/movements': { items: [{ id: 'move-1', productName: product.name, sku: 'GOMLEK-S', kind: 'OPENING', delta: 20, balanceAfter: 20, reason: 'İlk sayım', createdAt: '2026-10-01T12:00:00Z' }] },
      '/settings/status': { trendyol: { configured: false, writesEnabled: false }, payment: { mode: 'test' }, environment: 'development' },
      '/inventory/issues': { items: [] }, '/users': { items: [{ ...session.user, active: true }] }, '/audit': { items: [] },
      '/variants/variant-1/trendyol-mapping': { mapping: {}, externalIds: {}, observedState: 'not_connected' }, '/sync/taxonomy': { items: [] }, '/orders': { items: [] }, '/orders/review': { items: [] },
    };
    await route.fulfill({ status: 200, json: privateListFixture(path, responses[path]) ?? { ok: true }, headers });
  });
  return requests;
}

test('Oturum açılır, merkezi stok ve tanımlanmamış Trendyol bağlantısı görünür', async ({ page }) => {
  const requests = await mockBackend(page, false);
  await page.goto('/');
  await page.getByLabel('E-posta adresi').fill('test@example.test');
  await page.getByLabel('Parola', { exact: true }).fill('not-a-real-password');
  await page.getByRole('button', { name: 'Giriş yap', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Her şey bir arada.' })).toBeVisible();
  await expect(page.locator('.channel-status-badge').getByText('Trendyol kimliği tanımlı değil',{exact:true})).toBeVisible();
  await expect(page.getByText('20', { exact: true }).first()).toBeVisible();
  expect(requests[0].body.email).toBe('test@example.test');
  await page.screenshot({ path: 'test-results/console-overview.png', fullPage: true });
});

test('Stok düzeltmesi gerekçe, CSRF ve tek işlem anahtarıyla gider', async ({ page }) => {
  const requests = await mockBackend(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Stok & hareketler', exact: true }).click();
  await page.getByRole('button', { name: 'Düzelt', exact: true }).click();
  await page.getByLabel('Değişim adedi').fill('-2');
  await page.getByLabel('İşlem nedeni *').fill('Sayım farkı');
  await page.getByRole('button', { name: 'Kaydet', exact: true }).click();
  await expect(page.getByText('Stok hareketi kaydedildi.')).toBeVisible();
  const sent = requests.find(item => item.path.endsWith('/adjust'))!;
  expect(sent.body).toEqual({ delta: -2, reason: 'Sayım farkı' });
  expect(sent.headers['x-csrf-token']).toBe(session.csrfToken);
  expect(sent.headers['idempotency-key']).toMatch(/^[\da-f-]{36}$/);
});

test('Ürün oluşturma barkod sıfırlarını ve fiyat kuruşlarını korur', async ({ page }) => {
  const requests = await mockBackend(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Yeni ürün', exact: true }).click();
  await fillProductWizard(page,{name:'Pamuk T-shirt',brand:'ZENTRA',category:'T-shirt',modelCode:'TSHIRT-01',sku:'TSHIRT-S',barcode:'0000987654',stock:'12',price:'799,90'});
  await page.getByRole('button', { name: 'Ürünü oluştur', exact: true }).click();
  await expect(page.getByText('Ürün ve varyantları oluşturuldu.')).toBeVisible();
  const sent = requests.find(item => item.path === '/products')!;
  const variants = sent.body.variants as { barcode: string; priceCents: number; initialStock: number }[];
  expect(variants[0]).toMatchObject({ barcode: '0000987654', priceCents: 79990, initialStock: 12 });
  expect(sent.headers['x-csrf-token']).toBe(session.csrfToken);expect(sent.headers['idempotency-key']).toMatch(/^[\da-f-]{36}$/i);
});

test('Dar ekranda gezinme ve stok erişimi taşmadan çalışır', async ({ page }) => {
  await mockBackend(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Her şey bir arada.' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.getByRole('button', { name: 'Ürünler', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Beyaz Keten Gömlek', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: 'test-results/console-mobile.png', fullPage: true });
});

test('Başarısız stok talebi sahte başarı göstermez ve tekrarında aynı anahtarı kullanır', async ({ page }) => {
  await mockBackend(page);
  const keys: string[] = [];
  await page.route(`${apiBase}/inventory/variant-1/adjust`, async route => {
    if (route.request().method() === 'OPTIONS') { await route.fallback(); return; }
    keys.push(route.request().headers()['idempotency-key']);
    await route.fulfill({ status: keys.length === 1 ? 503 : 200, json: keys.length === 1 ? { message: 'İşlem sonucu henüz doğrulanamadı.' } : { ok: true, balance:25 }, headers: { 'access-control-allow-origin': consoleOrigin, 'access-control-allow-credentials': 'true' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Stok & hareketler', exact: true }).click();
  await page.getByRole('button', { name: 'Düzelt', exact: true }).click();
  await page.getByLabel('Değişim adedi').fill('5');
  await page.getByLabel('İşlem nedeni *').fill('Yeni ürün girişi');
  await page.getByRole('button', { name: 'Kaydet', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toHaveText('İşlem sonucu henüz doğrulanamadı.');
  await expect(page.getByText('Stok hareketi kaydedildi.')).toHaveCount(0);
  await page.getByRole('button', { name: 'Kaydet', exact: true }).click();
  await expect(page.getByText('Stok hareketi kaydedildi.')).toBeVisible();
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBe(keys[1]);
});

test('Tahsis azaltımı stok açıldı gibi sunulmaz', async ({ page }) => {
  await mockBackend(page);
  await page.route(`${apiBase}/inventory/variant-1/allocate`, async route => {
    if (route.request().method() === 'OPTIONS') { await route.fallback(); return; }
    await route.fulfill({ json: { ok: true, state: 'reconciliation_required', allocated: 8 }, headers: { 'access-control-allow-origin': consoleOrigin, 'access-control-allow-credentials': 'true' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Stok & hareketler', exact: true }).click();
  await page.getByRole('button', { name: 'Tahsis', exact: true }).click();
  await page.getByLabel('Yeni toplam tahsis').fill('3');
  await page.getByLabel('İşlem nedeni *').fill('Web kanalına aktarım talebi');
  await page.getByRole('button', { name: 'Kaydet', exact: true }).click();
  await expect(page.getByText('Azaltma talebi kaydedildi. Kanal uzlaştırması tamamlanana kadar kapasite korunur.')).toBeVisible();
});

test('Yönetici operatör hesabı oluşturabilir; parola yalnız istek gövdesindedir', async ({ page }) => {
  const requests = await mockBackend(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Ana menü' }).getByRole('button', { name: 'Ayarlar', exact: true }).click();
  await page.getByRole('button', { name: 'Kullanıcı ekle', exact: true }).click();
  await page.getByLabel('Ad soyad *').fill('Depo Operatörü');
  await page.getByLabel('E-posta *', { exact: true }).fill('operator@example.test');
  await page.getByLabel('İlk parola *').fill('only-contract-test-123');
  await page.getByRole('button', { name: 'Hesabı oluştur', exact: true }).click();
  await expect(page.getByText('Kullanıcı hesabı oluşturuldu.')).toBeVisible();
  expect(requests.find(item => item.path === '/users')?.body).toMatchObject({ role: 'operator', email: 'operator@example.test' });
  expect(await page.evaluate(() => Object.values(localStorage).join(''))).not.toContain('only-contract-test-123');
});

test('Trendyol sözlüğü yokken eşleme kaydedilemez', async ({ page }) => {
  await mockBackend(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Ana menü' }).getByRole('button', { name: 'Ürünler', exact: true }).click();
  await page.getByRole('button', { name: product.name, exact: true }).click();
  await page.getByRole('button', { name: 'Trendyol eşlemesi', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Trendyol sözlüğü henüz yok.' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Eşlemeyi kaydet', exact: true })).toBeDisabled();
});

test('Trendyol formu yaprak kategori ve tekli, çoklu, serbest değerlerden oluşur', async ({ page }) => {
  const requests = await mockBackend(page);
  const entry = (key: string, payload: unknown) => ({ key, payload, refreshedAt: new Date().toISOString() });
  await page.route(`${apiBase}/sync/taxonomy`, route => route.fulfill({ json: { items: [
    entry('categories', { categories: [{ id: 1, name: 'Giyim', subCategories: [{ id: 2, name: 'Gömlek', subCategories: [] }] }] }),
    entry('brands:0', { brands: [{ id: 5, name: 'ZENTRA' }] }),
    entry('attributes:2', { categoryAttributes: [
      { attribute: { id: 10, name: 'Beden' }, required: true, allowCustom: false, allowMultipleAttributeValues: false, varianter: true },
      { attribute: { id: 20, name: 'Materyal' }, required: false, allowCustom: false, allowMultipleAttributeValues: true },
      { attribute: { id: 30, name: 'Model açıklaması' }, required: true, allowCustom: true, allowMultipleAttributeValues: false },
    ] }),
    entry('values:2:10:0', { content: [{ attributeValueId: 100, attributeValue: 'S' }], page: 0, totalPages: 1 }),
    entry('values:2:20:0', { content: [{ attributeValueId: 200, attributeValue: 'Keten' }, { attributeValueId: 201, attributeValue: 'Pamuk' }], page: 0, totalPages: 1 }),
  ] }, headers: { 'access-control-allow-origin': consoleOrigin, 'access-control-allow-credentials': 'true' } }));
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Ana menü' }).getByRole('button', { name: 'Ürünler', exact: true }).click();
  await page.getByRole('button', { name: product.name, exact: true }).click();
  await page.getByRole('button', { name: 'Trendyol eşlemesi', exact: true }).click();
  await page.getByRole('combobox', { name: 'Trendyol alt kategorisi', exact: true }).selectOption('2');
  await page.getByRole('combobox', { name: 'Trendyol markası', exact: true }).selectOption('5');
  await page.getByRole('combobox', { name: 'Beden', exact: true }).selectOption('100');
  await page.getByRole('checkbox', { name: 'Keten', exact: true }).check();
  await page.getByRole('checkbox', { name: 'Pamuk', exact: true }).check();
  await page.getByRole('textbox', { name: 'Model açıklaması', exact: true }).fill('Rahat kesim');
  await page.getByRole('button', { name: 'Eşlemeyi kaydet', exact: true }).click();
  await expect(page.getByText('Trendyol eşlemesi kaydedildi. Ürün ayrıca yayınlanmalıdır.')).toBeVisible();
  expect(requests.find(item => item.path.endsWith('/trendyol-mapping'))?.body).toEqual({ mapping: { categoryId: 2, brandId: 5, attributes: [{ attributeId: 10, attributeValueId: 100 }, { attributeId: 20, attributeValueIds: [200, 201] }, { attributeId: 30, customAttributeValue: 'Rahat kesim' }] }, version: 1 });
});

test('Trendyol tutarı bilinmiyorsa sıfır yerine bilinmiyor gösterilir', async ({ page }) => {
  await mockBackend(page);
  await page.route(`${apiBase}/auth/me`, route => route.fulfill({ json: { ...session, user: { ...session.user, id: '90000000-0000-4000-8000-000000000001' } }, headers: { 'access-control-allow-origin': consoleOrigin, 'access-control-allow-credentials': 'true' } }));
  await page.route(`${apiBase}/orders/review?**`, route => route.fulfill({ json: privateListFixture('/orders/review', { items: [{ id: '20000000-0000-4000-8000-000000000001', channel: 'trendyol', externalId: 'TY-123', status: 'confirmed', totalCents: null, createdAt: new Date().toISOString() }] }), headers: { 'access-control-allow-origin': consoleOrigin, 'access-control-allow-credentials': 'true' } }));
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Ana menü' }).getByRole('button', { name: 'Satışlar', exact: true }).click();
  await expect(page.getByRole('cell', { name: 'Bilinmiyor', exact: true })).toBeVisible();
  await expect(page.getByRole('cell', { name: '₺0,00', exact: true })).toHaveCount(0);
});

test('Hub visual: glass tokens, real moving selection, reduced motion and narrow layout', async ({ page }, testInfo) => {
  await mockBackend(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Her şey bir arada.' })).toBeVisible();
  await expect(page.locator('.panel').first()).toBeVisible();
  await expect(page.locator('.panel').first()).toHaveCSS('backdrop-filter', 'blur(27px) saturate(1.16)');
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(21, 26, 32)');
  await expect(page.locator('.sidebar')).toHaveCSS('backdrop-filter', 'blur(20px) saturate(1.12)');
  expect(await page.evaluate(() => getComputedStyle(document.body, '::before').backgroundImage)).toContain('zentra-hub-light.svg');
  const lens = page.locator('.hub-nav-lens');
  await expect(lens).toHaveCount(1);
  await expect(lens).toHaveAttribute('aria-hidden', 'true');
  await expect(lens).toHaveAttribute('data-motion', 'true');
  await expect(lens).toHaveCSS('pointer-events', 'none');
  await expect(lens).toHaveCSS('transition-duration', '0.335s, 0.335s, 0.335s, 0.13s');
  await page.screenshot({ path: testInfo.outputPath('inventory-hub-overview-1440x900.png'), animations: 'disabled' });
  const before = (await lens.boundingBox())!;
  await page.getByRole('button', { name: 'Ürünler', exact: true }).click();
  const inFlight = await lens.evaluate(async node => {
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    return node.getAnimations().some(animation => animation instanceof CSSTransition && animation.transitionProperty === 'translate');
  });
  expect(inFlight).toBe(true);
  await expect(page.getByRole('button', { name: 'Beyaz Keten Gömlek', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Ürünler', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.publication-panel')).toHaveCSS('background-image', /linear-gradient/);
  await expect(page.locator('.catalog-filters')).toHaveCSS('background-color', 'rgba(15, 21, 33, 0.49)');
  await expect.poll(async () => {
    const a = await lens.boundingBox();
    const b = await page.locator('.nav-item[aria-current="page"]').boundingBox();
    return !!a && !!b && Math.abs(a.y - b.y) < 1 && Math.abs(a.x - b.x) < 1 && Math.abs(a.width - b.width) < 1;
  }).toBe(true);
  expect((await lens.boundingBox())!.y).toBeGreaterThan(before.y + 10);
  await page.screenshot({ path: testInfo.outputPath('inventory-hub-products-1440x900.png'), animations: 'disabled' });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(lens).toHaveCSS('transition-duration', '0s');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: testInfo.outputPath('inventory-hub-products-390x844.png'), animations: 'disabled' });
  await page.locator('.catalog-photo-grid .product-row').first().scrollIntoViewIfNeeded();
  await expect(page.locator('.catalog-photo-grid .product-row').first()).toHaveCSS('background-image', /linear-gradient/);
  await expect(page.locator('.catalog-photo-grid .product-thumb').first()).toHaveCSS('background-color', 'rgba(15, 21, 33, 0.49)');
  await page.screenshot({ path: testInfo.outputPath('inventory-hub-product-card-390x844.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole('button', { name: 'Yeni ürün', exact: true }).click();
  await expect(page.locator('.product-wizard')).toBeVisible();
  await expect(page.locator('.product-wizard .wizard-card').first()).toHaveCSS('background-image', /linear-gradient/);
  await page.screenshot({ path: testInfo.outputPath('inventory-hub-wizard-1440x900.png'), animations: 'disabled' });
});
