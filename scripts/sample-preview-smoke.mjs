import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { readConfig, connectedClient, assertSampleDatabase, fingerprint, assertFingerprint } from './sample-preview-database.mjs';
import { assertServiceIdentity } from './sample-preview-guard.mjs';

// Explicit root-run integration: real local synthetic writes only, through authenticated/test-payment APIs.
const index = process.argv.indexOf('--repo'), repoRoot = path.resolve(index < 0 ? process.cwd() : process.argv[index + 1]), config = await readConfig(repoRoot);
const { chromium, expect } = createRequire(path.join(repoRoot, 'package.json'))('@playwright/test');
const sample = await connectedClient(repoRoot, config.databaseUrl), owned = await assertSampleDatabase(sample, config, repoRoot);
const normalUrl = new URL(config.databaseUrl); normalUrl.pathname = '/zentra';
const normal = await connectedClient(repoRoot, normalUrl.href), before = await fingerprint(normal);
const evidence = path.join(config.sampleRoot, `smoke-${Date.now()}-${randomUUID()}`); await fs.mkdir(evidence, { mode: 0o700 });
const result = { status: 'running', scope: 'isolated-synthetic', environmentId: config.environmentId, buildRunId: config.buildRunId, assertions: [], screenshotFiles: [], externalRequests: [] };
const browser = await chromium.launch({ headless: true }), context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
let csrf;
async function check(name, action) { result.activeAssertion = name; await action(); result.assertions.push(name); delete result.activeAssertion; }
async function api(route, { method = 'GET', data, idempotent = false, expectedStatus = 200 } = {}) {
  const headers = {}; if (method !== 'GET' && csrf) headers['X-CSRF-Token'] = csrf; if (idempotent) headers['Idempotency-Key'] = randomUUID();
  const response = await context.request.fetch(config.apiUrl + route, { method, data, headers });
  assert.equal(response.status(), expectedStatus, `Unexpected HTTP status for ${route}`); return response.json();
}
async function screenshot(page, name) { await page.screenshot({ path: path.join(evidence, name), fullPage: true }); result.screenshotFiles.push(name); }

try {
  const health = await api('/health');
  assertServiceIdentity(health, { ok: true, app: 'zentra-api', paymentMode: 'test', databaseScope: 'isolated-synthetic', sampleEnvironmentId: config.environmentId, sampleBuildRunId: config.buildRunId });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) { result.externalRequests.push({ host: url.hostname, path: url.pathname }); return route.abort(); }
    return route.continue();
  });
  const sentinel = randomUUID();
  await context.addCookies([{ name: 'zn_session', value: sentinel, domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Lax' }]);
  const page = await context.newPage();
  await check('manual sample login keeps the normal hostname cookie unchanged', async () => {
    const account = JSON.parse(await fs.readFile(config.accountFile, 'utf8')).admin;
    await page.goto(config.consoleUrl); await page.locator('input[name="email"]').fill(account.email); await page.locator('input[name="password"]').fill(account.password);
    await page.getByRole('button', { name: 'Giriş yap', exact: true }).click();
    await expect(page.locator('.app-shell')).toBeVisible();
    const cookies = await context.cookies(), normalCookie = cookies.find(cookie => cookie.name === 'zn_session' && cookie.domain === '127.0.0.1'), sampleCookie = cookies.find(cookie => cookie.name === 'zn_session' && cookie.domain === 'localhost');
    assert.equal(normalCookie?.value, sentinel); assert.ok(sampleCookie?.value && sampleCookie.value !== sentinel);
    csrf = (await api('/auth/me')).csrfToken; assert.equal(typeof csrf, 'string');
    result.normalHostnameCookiePreserved = true;
  });
  await screenshot(page, 'sample-console-dashboard.png');
  const items = (await api('/store/products')).items, ids = new Set(owned.seedManifest.products.map(product => product.id));
  await check('four photo-backed products and twenty-four synthetic variants are published', async () => {
    const seeded = items.filter(product => ids.has(product.id)); assert.equal(seeded.length, 4); assert.equal(seeded.reduce((count, product) => count + product.variants.length, 0), 24);
    for (const product of seeded) { assert.match(product.name, /^TEST\/SENTETİK/); assert.match(product.description, /^TEST\/SENTETİK/); assert.ok(product.images.length); }
  });
  const kadife = items.find(product => product.modelCode === 'SYNTHETIC-KADIFE'), saten = items.find(product => product.modelCode === 'SYNTHETIC-SATEN'), soldOut = items.find(product => product.modelCode === 'SYNTHETIC-TRANSPARAN');
  assert.ok(kadife && saten && soldOut);
  const stockVariant = kadife.variants.find(variant => variant.sku === 'SYNTHETIC-KADIFE-1-36'); assert.ok(stockVariant?.available > 0);
  await page.goto(config.storeUrl + '/magaza');
  await expect(page.locator('.co-card')).toHaveCount(items.length);
  await check('stock filtering hides the whole zero-stock product', async () => {
    assert.ok(soldOut.variants.every(variant => variant.available === 0));
    await page.getByLabel('Stokta olanlar', { exact: true }).check();
    await expect(page.getByTestId(`store-product-${soldOut.id}`)).toHaveCount(0);
    await expect(page.getByTestId(`store-product-${kadife.id}`)).toBeVisible();
    assert.equal(new URL(page.url()).searchParams.get('inStock'), '1');
  });
  await check('size and color filters compose and persist on reload', async () => {
    await page.getByRole('combobox', { name: 'Beden', exact: true }).selectOption('38'); await page.getByRole('combobox', { name: 'Renk', exact: true }).selectOption('Açık mavi');
    await expect(page.locator('.co-card')).toHaveCount(1); await expect(page.getByTestId(`store-product-${kadife.id}`)).toBeVisible();
    await page.reload(); await expect(page.getByRole('combobox', { name: 'Beden', exact: true })).toHaveValue('38'); await expect(page.getByRole('combobox', { name: 'Renk', exact: true })).toHaveValue('Açık mavi');
  });
  await check('price sort uses actual variant price order', async () => {
    await page.getByRole('button', { name: 'Seçimleri temizle', exact: true }).first().click(); await page.getByRole('combobox', { name: 'Sırala', exact: true }).selectOption('price-asc');
    const expected = items.slice().sort((a, b) => Math.min(...a.variants.map(variant => variant.priceCents)) - Math.min(...b.variants.map(variant => variant.priceCents))).map(product => `store-product-${product.id}`);
    await expect.poll(() => page.locator('.co-card').evaluateAll(cards => cards.map(card => card.getAttribute('data-testid'))), { timeout: 15000 }).toEqual(expected);
  });
  await screenshot(page, 'sample-store-catalog.png');
  await check('product URL survives reload and navigation; variant options select in the open panel', async () => {
    await page.getByTestId(`store-product-${kadife.id}`).locator('button.co-card-photo').click(); await expect(page.getByRole('dialog')).toBeVisible();
    assert.equal(new URL(page.url()).searchParams.get('product'), kadife.id);
    const href = page.url(); await page.reload(); await expect(page.getByRole('dialog')).toBeVisible(); assert.equal(page.url(), href);
    await page.getByRole('dialog').getByRole('button', { name: 'Açık mavi', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '38', exact: true }).click();
    await expect(page.getByRole('dialog').getByRole('button', { name: '38', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('dialog').getByRole('button', { name: 'Açık mavi', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: 'Ürün incelemesini kapat', exact: true }).click(); await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.goBack(); await expect(page.getByRole('dialog')).toBeVisible(); assert.equal(new URL(page.url()).searchParams.get('product'), kadife.id);
  });
  await screenshot(page, 'sample-product-detail.png');
  await check('local test checkout reserves and failure releases stock through the public API', async () => {
    const beforeProduct = await api(`/products/${kadife.id}`), beforeVariant = beforeProduct.variants.find(variant => variant.id === stockVariant.id);
    const checkout = await api('/store/checkout', { method: 'POST', data: { items: [{ variantId: stockVariant.id, quantity: 1 }] }, idempotent: true, expectedStatus: 201 });
    assert.equal(checkout.paymentMode, 'test'); assert.equal(checkout.status, 'pending');
    const reservedProduct = await api(`/products/${kadife.id}`), reserved = reservedProduct.variants.find(variant => variant.id === stockVariant.id);
    assert.equal(reserved.reserved, beforeVariant.reserved + 1); assert.equal(reserved.available, beforeVariant.available - 1); assert.equal(reserved.balance, beforeVariant.balance);
    await api(`/store/checkout/${checkout.id}/test-complete`, { method: 'POST', data: { token: checkout.token, outcome: 'failure' }, idempotent: true, expectedStatus: 201 });
    const afterProduct = await api(`/products/${kadife.id}`), afterVariant = afterProduct.variants.find(variant => variant.id === stockVariant.id);
    assert.equal(afterVariant.reserved, beforeVariant.reserved); assert.equal(afterVariant.available, beforeVariant.available); assert.equal(afterVariant.balance, beforeVariant.balance);
    const order = await api(`/orders/${checkout.id}`); assert.equal(order.status, 'failed'); assert.deepEqual(order.movements.map(movement => movement.kind), ['web_reserve', 'web_release']);
    result.testCheckout = { id: checkout.id, status: 'failed', reservationReleased: true, paymentMode: 'test' };
  });
  await check('seeded paid and failed orders keep their inventory history', async () => {
    for (const seedOrder of owned.seedManifest.orders.filter(order => order.status !== 'pending')) {
      const order = await api(`/orders/${seedOrder.id}`); assert.equal(order.status, seedOrder.status); assert.ok(order.movements.some(movement => movement.kind === 'web_reserve'));
      assert.ok(order.movements.some(movement => movement.kind === (seedOrder.status === 'paid' ? 'website_sale' : 'web_release')));
    }
    const movements = (await api('/inventory/movements')).items;
    for (const kind of ['opening', 'allocation_hold', 'adjustment', 'web_reserve', 'website_sale', 'web_release']) assert.ok(movements.some(movement => movement.kind === kind), `Missing synthetic ledger kind ${kind}`);
  });
  await page.goto(config.consoleUrl); await expect(page.locator('.app-shell')).toBeVisible();
  const inventory = page.locator('.sidebar nav button').filter({ hasText: /Stok|Depo/ }).first();
  await inventory.click(); await expect(page.locator('.inventory-table, table').first()).toBeVisible(); await screenshot(page, 'sample-console-stock.png');
  await api('/auth/logout', { method: 'POST', data: {}, expectedStatus: 201 }); csrf = undefined;
  const normalAfterLogout = (await context.cookies()).find(cookie => cookie.name === 'zn_session' && cookie.domain === '127.0.0.1'); assert.equal(normalAfterLogout?.value, sentinel);
  assert.equal(result.externalRequests.length, 0, 'Browser attempted an external request.');
  await assertSampleDatabase(sample, config, repoRoot); assertFingerprint(before, await fingerprint(normal)); result.normalDatabaseUnchanged = true; result.status = 'passed';
} catch (error) {
  // Browser error call logs can include fill values. Persist only the assertion and error type.
  result.status = 'failed'; result.failure = { assertion: result.activeAssertion ?? 'startup or cleanup', type: error instanceof Error ? error.name : 'Unknown' }; process.exitCode = 1;
} finally {
  if (csrf) await api('/auth/logout', { method: 'POST', data: {}, expectedStatus: 201 }).catch(() => {});
  try { assertFingerprint(before, await fingerprint(normal)); } catch { result.normalDatabaseUnchanged = false; result.status = 'failed'; process.exitCode = 1; }
  result.completedAt = new Date().toISOString(); await fs.writeFile(path.join(evidence, 'summary.json'), JSON.stringify(result, null, 2), { mode: 0o600 });
  await context.close(); await browser.close(); await sample.end(); await normal.end();
  console.log(`Synthetic browser integration ${result.status}: ${path.join(evidence, 'summary.json')}`);
}
