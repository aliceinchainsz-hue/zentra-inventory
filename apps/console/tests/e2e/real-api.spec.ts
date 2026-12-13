import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { fillProductWizard, productWizard, wizardStep } from './fixtures/product-wizard';
const apiBase = process.env.ZENTRA_REAL_API_URL || 'http://127.0.0.1:4101/api';

test.describe('İzole gerçek PostgreSQL ve API doğrulaması', () => {
  test.skip(process.env.ZENTRA_REAL_API_E2E !== 'true', 'Yalnız açıkça etkinleştirilen izole 4101 API testinde çalışır.');
  test.beforeEach(() => {
    expect(['127.0.0.1', 'localhost', '[::1]']).toContain(new URL(apiBase).hostname);
    expect(new URL(apiBase).port).toBe(process.env.ZENTRA_TEST_API_PORT || '4101');
  });
  async function login(page: Page, email: string, password: string) {
    await page.goto('/');
    await page.getByLabel('E-posta adresi').fill(email);
    await page.getByLabel('Parola', { exact: true }).fill(password);
    const responsePromise = page.waitForResponse(response => response.url() === `${apiBase}/auth/login`);
    await page.getByRole('button', { name: 'Giriş yap', exact: true }).click();
    expect((await responsePromise).status()).toBe(201);
    await expect(page.getByRole('heading', { name: 'Her şey bir arada.' })).toBeVisible();
  }
  const config = () => JSON.parse(readFileSync(resolve(process.cwd(), '../../.local/test-env.json'), 'utf8')) as { adminPassword: string };

  test('Gerçek oturumla ürün oluşturulur ve sürüm kontrollü düzenlenir', async ({ page }) => {
    await login(page, 'test@zentra.local', config().adminPassword);
    const suffix = randomUUID().slice(0, 8); const name = `Tarayıcı Test Ürünü ${suffix}`;
    await page.getByRole('button', { name: 'Yeni ürün', exact: true }).click();
    await fillProductWizard(page,{name,brand:'ZENTRA',category:'Test ürünleri',modelCode:`UI-${suffix}`,sku:`UI-${suffix}-S`,barcode:`000${suffix}`,price:'149,90',stock:'4'});
    await page.getByRole('button', { name: 'Ürünü oluştur', exact: true }).click();
    await expect(page.getByText('Ürün ve varyantları oluşturuldu.')).toBeVisible();
    await page.getByRole('navigation', { name: 'Ana menü' }).getByRole('button', { name: 'Ürünler', exact: true }).click();
    await page.getByRole('button', { name, exact: true }).click();
    await page.getByRole('button', { name: 'Bilgileri düzenle', exact: true }).click();
    await page.getByLabel('Ürün adı *').fill(`${name} Güncel`);
    await page.getByLabel('Açıklama', { exact: true }).fill('Gerçek PostgreSQL bağlantısıyla düzenleme doğrulaması.');
    await page.getByRole('button', { name: 'Değişiklikleri kaydet', exact: true }).click();
    await expect(page.getByText('Ürün bilgileri güncellendi.')).toBeVisible();
    await expect(page.getByRole('button', { name: `${name} Güncel`, exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Her şey bir arada.' })).toBeVisible();
    await page.getByRole('navigation', { name: 'Ana menü' }).getByRole('button', { name: 'Ürünler', exact: true }).click();
    await expect(page.getByRole('button', { name: `${name} Güncel`, exact: true })).toBeVisible();
  });

  test('Gerçek operatör ürün yönetimini görür, stok ve kullanıcı yönetimini göremez', async ({ page }) => {
    await login(page, 'test@zentra.local', config().adminPassword);
    const suffix = randomUUID().slice(0, 8); const email = `operator-${suffix}@example.test`; const password = randomUUID();
    await page.getByRole('navigation', { name: 'Ana menü' }).getByRole('button', { name: 'Ayarlar', exact: true }).click();
    await page.getByRole('button', { name: 'Kullanıcı ekle', exact: true }).click();
    await page.getByLabel('Ad soyad *').fill(`Test Operatör ${suffix}`);
    await page.getByLabel('E-posta *', { exact: true }).fill(email);
    await page.getByLabel('İlk parola *').fill(password);
    await page.getByRole('button', { name: 'Hesabı oluştur', exact: true }).click();
    await expect(page.getByText('Kullanıcı hesabı oluşturuldu.')).toBeVisible();
    await page.getByRole('button', { name: 'Çıkış', exact: true }).click();
    await login(page, email, password);
    await expect(page.getByRole('button', { name: 'Yeni ürün', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Yeni ürün', exact: true }).click();
    await expect(page.getByLabel('Başlangıç stoğu *')).toHaveAttribute('readonly');
    await page.getByRole('dialog', { name: 'Yeni ürün', exact: true }).getByRole('button', { name: 'Kapat', exact: true }).click();
    await page.getByRole('navigation', { name: 'Ana menü' }).getByRole('button', { name: 'Stok & hareketler', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Düzelt', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Tahsis', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Güvenlik payı', exact: true })).toHaveCount(0);
    await page.getByRole('navigation', { name: 'Ana menü' }).getByRole('button', { name: 'Ayarlar', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Kullanıcı ekle', exact: true })).toHaveCount(0);
  });

  test('Yanıtı kaybolan stok düzeltmesi F5 sonrasında aynı anahtarla yalnız bir kez uygulanır', async ({ page }) => {
    await login(page, 'test@zentra.local', config().adminPassword);
    const session = await (await page.request.get(`${apiBase}/auth/me`)).json();
    const suffix = randomUUID().slice(0, 8), name = `Kurtarma Testi ${suffix}`;
    const created = await page.request.post(`${apiBase}/products`, { headers: { 'X-CSRF-Token': session.csrfToken, 'Idempotency-Key': randomUUID() }, data: { name, brand: 'ZENTRA', category: 'Kabul', modelCode: suffix, variants: [{ sku: suffix, barcode: suffix, priceCents: 12990, initialStock: 4 }] } });
    expect(created.ok()).toBeTruthy();
    const product = await created.json(), variantId = product.variants[0].id;
    const keys: string[] = [];
    await page.route(`${apiBase}/inventory/${variantId}/adjust`, async route => {
      if (route.request().method() !== 'POST') return route.continue();
      keys.push(route.request().headers()['idempotency-key']);
      if (keys.length === 1) { const response = await route.fetch(); expect(response.ok()).toBeTruthy(); await route.abort('failed'); }
      else await route.continue();
    });
    async function adjust() {
      await page.getByRole('button', { name: 'Stok & hareketler', exact: true }).click();
      await page.getByRole('row').filter({ hasText: name }).getByRole('button', { name: 'Düzelt', exact: true }).click();
      await page.getByLabel('Değişim adedi').fill('5');
      await page.getByLabel('İşlem nedeni *').fill('Sayımda doğrulanan beş adet');
      await page.getByRole('button', { name: 'Kaydet', exact: true }).click();
    }
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Her şey bir arada.' })).toBeVisible();
    await adjust();
    await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Aynı işlemi yeniden deneyin');
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Her şey bir arada.' })).toBeVisible();
    await adjust();
    await expect(page.getByText('Stok hareketi kaydedildi.')).toBeVisible();
    expect(keys).toHaveLength(2); expect(keys[0]).toBe(keys[1]);
    const after = await (await page.request.get(`${apiBase}/products/${product.id}`)).json();
    expect(after.variants[0].balance).toBe(9);
    const ledger = await (await page.request.get(`${apiBase}/inventory/movements?variantId=${variantId}`)).json();
    expect(ledger.items.filter((item: { kind: string }) => item.kind === 'adjustment')).toHaveLength(1);
  });

  test('Siteye seçilen yerel ürünün fotoğraf ve varyantları WhatsApp talebine taşınır; tıklama sipariş veya stok hareketi oluşturmaz', async ({ page }) => {
    test.setTimeout(60000);
    test.skip(!process.env.ZENTRA_E2E_STORE_PORT, 'Bütünleşik kabul koşumu ayrı WhatsApp mağaza portu gerektirir.');
    await login(page, 'test@zentra.local', config().adminPassword);
    const suffix = randomUUID().slice(0, 8), name = `SENTETİK WhatsApp Kabul ${suffix}`, modelCode = `INQUIRY-${suffix}`;
    // Generated solid-color PNG is a synthetic test fixture, not a real product photograph.
    const crc32 = (bytes: Buffer) => { let value = 0xffffffff; for (const byte of bytes) { value ^= byte; for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1; } return (value ^ 0xffffffff) >>> 0; };
    const chunk = (type: string, data: Buffer) => { const name = Buffer.from(type), header = Buffer.alloc(4), crc = Buffer.alloc(4); header.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(Buffer.concat([name, data]))); return Buffer.concat([header, name, data, crc]); };
    const width = 64, height = 64, header = Buffer.alloc(13), pixels = Buffer.alloc((width * 4 + 1) * height);
    header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 6;
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) { const offset = y * (width * 4 + 1) + 1 + x * 4; pixels[offset] = 95; pixels[offset + 1] = 46; pixels[offset + 2] = 127; pixels[offset + 3] = 255; }
    const photo = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
    const photoHash = createHash('sha256').update(photo).digest('hex');
    await page.getByRole('button', { name: 'Yeni ürün', exact: true }).click();
    await fillProductWizard(page, { name, brand: 'Zentra Inventory', category: 'Kabul', modelCode, sku: `INQUIRY-${suffix}`, barcode: `000${suffix}`, price: '149,90', stock: '4' });
    await wizardStep(page, 0);
    const uploadPromise = page.waitForResponse(response => response.url() === `${apiBase}/media/images` && response.request().method() === 'POST');
    await productWizard(page).locator('input[type="file"]').setInputFiles({ name: 'synthetic-inquiry.png', mimeType: 'image/png', buffer: photo });
    const upload = await uploadPromise; expect(upload.ok()).toBe(true);
    expect(await upload.json()).toMatchObject({ url: `/images/${photoHash}.png`, sha256: photoHash, bytes: photo.length, contentType: 'image/png' });
    await expect(productWizard(page).getByRole('img', { name: 'Ürün görseli 1', exact: true })).toBeVisible();
    await wizardStep(page, 2);
    await productWizard(page).getByLabel('Trendyol satış fiyatı (₺)', { exact: true }).fill('199,90');
    const createdPromise = page.waitForResponse(response => response.url() === `${apiBase}/products` && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Ürünü oluştur', exact: true }).click();
    const created = await createdPromise; expect(created.ok()).toBe(true); const product = await created.json();
    expect(product.websitePublished).toBe(false); expect(product.trendyolDesired).toBe(false); expect(product.images).toEqual([`/images/${photoHash}.png`]);
    expect(product.variants).toHaveLength(1); expect(product.variants[0]).toMatchObject({ priceCents: 14990, trendyolPriceCents: 19990, balance: 4, reserved: 0, allocated: 0, available: 4 });
    await expect(page.getByText('Ürün ve varyantları oluşturuldu.')).toBeVisible();
    await page.getByRole('navigation', { name: 'Ana menü' }).getByRole('button', { name: 'Ürünler', exact: true }).click();
    await page.getByRole('button', { name, exact: true }).click();
    await page.getByRole('button', { name: 'Kanal tercihini gözden geçir', exact: true }).click();
    const publication = page.getByRole('region', { name: 'Kanal aktarımı', exact: true });
    const publicationChoice = publication.getByRole('combobox', { name: 'Yayın tercihi', exact: true });
    await expect(publicationChoice).toBeEnabled();
    await publicationChoice.selectOption('website');
    await expect(publicationChoice).toHaveValue('website');
    const previewPromise = page.waitForResponse(response => response.url() === `${apiBase}/products/publication/preview` && response.request().method() === 'POST');
    await publication.getByRole('button', { name: 'Aktarımı gözden geçir', exact: true }).click();
    const previewResponse = await previewPromise; expect(previewResponse.ok()).toBe(true); const preview = await previewResponse.json();
    expect(preview.selection).toEqual({ mode: 'selected', count: 1 }); expect(preview.eligibleCount).toBe(1); expect(preview.blockedCount).toBe(0); expect(preview.items.map((item: { id: string }) => item.id)).toEqual([product.id]);
    expect(preview.items[0].variants[0]).toMatchObject({ webPriceCents: 14990, trendyolPriceCents: 19990, available: 4, balance: 4 });
    const publicationPromise = page.waitForResponse(response => response.url() === `${apiBase}/products/publication/commit` && response.request().method() === 'POST');
    await publication.getByRole('button', { name: 'İncelenen 1 ürünün aktarımını onayla', exact: true }).click();
    const publicationResponse = await publicationPromise; expect(publicationResponse.ok()).toBe(true);
    const publicationResult = await publicationResponse.json();
    expect(publicationResult).toMatchObject({ reviewToken: preview.reviewToken, idempotencyKey: publicationResponse.request().headers()['idempotency-key'], submitted: 1, pending: 1, failed: 0, state: 'queued' });
    await expect(publication.getByText('Yerel aktarım işlemi doğrulandı.')).toBeVisible();
    const operationResponse = await page.request.get(`${apiBase}/products/publication/operations/${publicationResult.operationId}`); expect(operationResponse.ok()).toBe(true);
    const operation = await operationResponse.json();
    expect(operation).toMatchObject({ operationId: publicationResult.operationId, companyId: publicationResult.companyId, actorId: publicationResult.actorId, publication: { website: true, trendyol: false }, providerPublicationMustBeObserved: true,
      counts: { submitted: 1, pending: 1, succeeded: 0, failed: 0, uncertain: 0, cancelled: 0, localSaved: 0, noChange: 0, notSubmitted: 0 } });
    expect(operation.items).toHaveLength(1);
    // The operation projects the actual product cause onto its global website job without exposing a private payload.
    expect(operation.items[0]).toMatchObject({ productId: product.id, name, modelCode, state: 'pending', issues: [] }); expect(operation.items[0].jobs).toHaveLength(1);
    const websiteJob = operation.items[0].jobs[0];
    expect(websiteJob).toMatchObject({ kind: 'catalog_snapshot', status: 'pending', phase: 'prepare', attempts: 0, lastError: null, batchId: null, finishedAt: null });
    const jobsResponse = await page.request.get(`${apiBase}/sync/jobs`); expect(jobsResponse.ok()).toBe(true);
    const jobs = (await jobsResponse.json()).items.filter((job: { id: string }) => job.id === websiteJob.id); expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ id: websiteJob.id, channel: 'website', kind: 'catalog_snapshot', productId: null, variantId: null, status: 'pending', phase: 'prepare', attempts: 0 }); expect(Number.isSafeInteger(jobs[0].targetVersion)).toBe(true); expect(jobs[0].targetVersion).toBeGreaterThan(0);
    const readinessResponse = await page.request.get(`${apiBase}/website/publication/status`); expect(readinessResponse.ok()).toBe(true);
    const readiness = await readinessResponse.json();
    expect(readiness).toMatchObject({ configurationPresent: false, configured: false, authorityAllowed: false, publishingAllowed: false, reason: 'WEBSITE_PUBLICATION_UNCONFIGURED', providerContacted: false, stockFresh: false, lastSuccess: null }); expect(readiness.pendingCount).toBeGreaterThanOrEqual(1); expect(readiness.counts.pending).toBeGreaterThanOrEqual(1);
    const beforeProduct = await (await page.request.get(`${apiBase}/products/${product.id}`)).json();
    const beforeLedger = await (await page.request.get(`${apiBase}/inventory/movements?variantId=${product.variants[0].id}`)).json();
    const beforeOrders = await (await page.request.get(`${apiBase}/orders`)).json();
    expect(beforeProduct.websitePublished).toBe(true); expect(beforeProduct.trendyolDesired).toBe(false);
    const publicResponse = await page.request.get(`${apiBase}/store/products/${product.id}`); expect(publicResponse.ok()).toBe(true);
    const publicProduct = (await publicResponse.json()).item; expect(publicProduct.images).toEqual([`/images/${photoHash}.png`]); expect(publicProduct.variants[0]).toMatchObject({ priceCents: 14990, available: 4 }); expect(publicProduct.variants[0]).not.toHaveProperty('trendyolPriceCents');
    const mediaResponse = await page.request.get(`${new URL(apiBase).origin}/images/${photoHash}.png`); expect(mediaResponse.ok()).toBe(true); expect(createHash('sha256').update(await mediaResponse.body()).digest('hex')).toBe(photoHash);
    const policy = await (await page.request.get(`${apiBase}/store/policy`)).json(); expect(policy).toMatchObject({ contactMode: 'whatsapp', contactEnabled: true, onlinePaymentEnabled: false, salesEnabled: false, whatsapp: { number: '900000000000' } }); expect(policy.whatsapp.publicBaseUrl ?? '').toBe('');
    const siteWrites: string[] = [], popupUrls: string[] = []; let automaticPopups = 0;
    page.on('request', request => { if (new URL(request.url()).origin === new URL(apiBase).origin && !['GET', 'HEAD', 'OPTIONS'].includes(request.method())) siteWrites.push(request.method() + ' ' + new URL(request.url()).pathname); });
    page.on('popup', () => automaticPopups++);
    await page.context().route('https://wa.me/**', route => { popupUrls.push(route.request().url()); return route.fulfill({ contentType: 'text/plain', body: 'SYNTHETIC INTERCEPT: no WhatsApp message was sent.' }); });
    await page.goto(`http://127.0.0.1:${process.env.ZENTRA_E2E_STORE_PORT}/magaza?q=${encodeURIComponent(name)}`);
    await page.getByTestId(`store-product-${product.id}`).getByRole('button', { name: `${name} ürününü incele`, exact: true }).click();
    const detail = page.getByRole('dialog'), inquiry = detail.getByRole('link', { name: 'WhatsApp’ta ürün hakkında sor', exact: true });
    await expect(inquiry).toBeVisible(); expect(automaticPopups).toBe(0); expect(popupUrls).toEqual([]);
    await expect(detail.getByRole('button', { name: 'Sepete ekle', exact: true })).toHaveCount(0);
    await expect(detail.getByRole('img', { name: `${name} fotoğraf 1`, exact: true })).toBeVisible();
    await expect.poll(() => detail.getByRole('img', { name: `${name} fotoğraf 1`, exact: true }).evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(64);
    const message = async () => new URL((await inquiry.getAttribute('href'))!).searchParams.get('text')!;
    expect(await message()).toContain(name); expect(await message()).toContain(modelCode); expect(await message()).not.toMatch(/Renk:|Beden:/); expect(await message()).toContain(`product=${product.id}`); expect(await message()).toContain('yalnız yerel önizleme'); await expect(detail.locator('.co-local-link-note')).toBeVisible();
    await detail.getByRole('group', { name: 'Renk Seçiniz', exact: true }).getByRole('button', { name: 'Beyaz', exact: true }).click();
    expect(await message()).toContain('Renk: Beyaz'); expect(await message()).not.toContain('Beden:');
    await detail.getByRole('button', { name: 'Seçenekleri sıfırla' }).click();
    await detail.getByRole('group', { name: 'Beden Seçiniz', exact: true }).getByRole('button', { name: 'M', exact: true }).click();
    expect(await message()).toContain('Beden: M'); expect(await message()).not.toContain('Renk:');
    await detail.getByRole('group', { name: 'Renk Seçiniz', exact: true }).getByRole('button', { name: 'Beyaz', exact: true }).click();
    expect(await message()).toContain('Renk: Beyaz'); expect(await message()).toContain('Beden: M'); expect(await message()).toContain(`variant=${product.variants[0].id}`);
    await page.reload(); await expect(inquiry).toBeVisible(); expect(await message()).toContain(`variant=${product.variants[0].id}`);
    const originalUrl = page.url(), expectedHref = await inquiry.getAttribute('href'), popupPromise = page.waitForEvent('popup');
    await inquiry.click(); const popup = await popupPromise; await popup.waitForLoadState('domcontentloaded');
    expect(popupUrls).toEqual([expectedHref]); expect(new URL(popup.url()).origin).toBe('https://wa.me'); expect(new URL(popup.url()).pathname).toBe('/900000000000'); expect(page.url()).toBe(originalUrl); expect(automaticPopups).toBe(1);
    await expect(popup.getByText('SYNTHETIC INTERCEPT', { exact: false })).toBeVisible(); await popup.close();
    expect(siteWrites).toEqual([]);
    const afterProduct = await (await page.request.get(`${apiBase}/products/${product.id}`)).json();
    const afterLedger = await (await page.request.get(`${apiBase}/inventory/movements?variantId=${product.variants[0].id}`)).json();
    const afterOrders = await (await page.request.get(`${apiBase}/orders`)).json();
    expect(afterProduct.variants).toEqual(beforeProduct.variants); expect(afterLedger.items).toEqual(beforeLedger.items); expect(afterOrders.total).toBe(beforeOrders.total); expect(afterOrders.items.map((item: { id: string }) => item.id)).toEqual(beforeOrders.items.map((item: { id: string }) => item.id));
  });
});
