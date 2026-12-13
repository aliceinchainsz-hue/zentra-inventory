import { unavailableLocalBackups } from './fixtures/local-backup-status';
import { privateListFixture } from './staff-page-fixture';
import { test, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const apiBase = process.env.ZENTRA_REAL_API_URL || 'http://127.0.0.1:4100/api';
const consoleOrigin = `http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT || 3000}`;
const actorId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', productId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', newId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
async function fixture(page: Page, mode: 'normal' | 'malformed' | 'conflict' | 'generic409' | 'truncated409' | 'chain' | 'definitive400' = 'normal', proposalMode: 'valid'|'foreign'='valid',managed=false) {
  const product = { managedNewProduct:managed,id: productId, name: 'Varyant eklenecek ürün', description: '', modelCode: '990338', brand: 'ZN', category: 'Gömlek', images: [], status: 'active', websitePublished: true, version: 2, variants: [{ id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', sku: 'BASE-SKU', barcode: '000BASE', options: { size: 'S', color: 'Siyah' }, priceCents: 10000, listPriceCents: 10000, vatRate: 10, origin: 'TR', balance: 4, reserved: 0, allocated: 0, safety: 0, available: 4, version: 1 }] };
  const proposals:URL[]=[];
  const requests: Array<{ body: Record<string, unknown>; key: string; csrf: string }> = [], results = new Map<string, unknown>();
  await page.route(`${apiBase}/**`, async route => {
    if (await unavailableLocalBackups(route, apiBase, new URL(page.url()).origin)) return;
    const request = route.request(), path = new URL(request.url()).pathname.replace('/api', '');
    const headers = { 'access-control-allow-origin': consoleOrigin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'Content-Type, X-CSRF-Token, Idempotency-Key', 'access-control-allow-methods': 'GET,POST,PATCH,OPTIONS' };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (request.method()==='GET'&&path===`/products/${productId}/variant-identity`) {
      proposals.push(new URL(request.url()));
      return route.fulfill({status:200,json:{productId:proposalMode==='foreign'?newId:productId,modelCode:product.modelCode,policyVersion:1,barcodeKind:'internal-code128',sku:'990338-BYZ-M',barcode:'ZI-85EA854B017D4778B7DDD1373CED1B32'},headers});
    }
    if (request.method() === 'GET' && path === '/inventory/stock') return route.fulfill({ status: 200, json: { items: [], total: 0, pageCursor: 'stock-fixture-page-one', nextCursor: null, asOf: '2026-10-02T08:00:00.000000Z', summary: { variants: 0, unavailable: 0, suspended: 0, deficit: 0 } }, headers });
    if (request.method() === 'POST' && path === `/products/${productId}/variants`) {
      const body = request.postDataJSON(), key = request.headers()['idempotency-key']; requests.push({ body, key, csrf: request.headers()['x-csrf-token'] });
      if (mode === 'conflict') return route.fulfill({ status: 409, json: { message: 'Different intent', code: 'IDEMPOTENCY_CONFLICT' }, headers });
      if ((mode === 'generic409' && requests.length === 1) || (mode === 'chain' && requests.length === 2)) return route.fulfill({ status: 409, json: { message: 'Synthetic unclassified conflict' }, headers });
      if (mode === 'truncated409' && requests.length === 1) return route.fulfill({ status: 409, contentType: 'application/json', body: '{"code":"IDEMPOTENCY_CONFLICT",', headers });
      if (mode === 'definitive400' && requests.length === 1) return route.fulfill({ status: 400, json: { message: 'Synthetic rejected input' }, headers });
      if (!results.has(key)) {
        const variant = { ...body, id: newId, version: 1, balance: 0, reserved: 0, allocated: 0, safety: 0, available: 0, trendyolStatus: 'not_connected' };
        product.variants.push(variant); ++product.version;
        results.set(key, { productId, version: product.version, variant });
      }
      return route.fulfill({ status: 201, json: (mode === 'malformed' || mode === 'chain') && requests.length === 1 ? {} : results.get(key), headers });
    }
    const data: Record<string, unknown> = {
      '/company/profile':{productName:'Zentra Inventory',company:{id:'11111111-1111-4111-8111-111111111111',slug:'default-company',displayName:'Default Company',accountKind:'owner-free'}},
      '/auth/me': { user: { id: actorId, name: 'Operator fixture', email: 'operator@example.invalid', role: 'operator' }, csrfToken: 'fixture-csrf' }, '/auth/status': { setupRequired: false },
      '/products': { items: [product] }, '/dashboard': { products: 1, variants: product.variants.length, stockUnits: 4, availableUnits: 4, openIssues: 0, pendingJobs: 0 },
      '/sync/jobs': { items: [] }, '/orders/review': { items: [] }, '/inventory/movements': { items: [] }, '/inventory/issues': { items: [] }, '/settings/status': { environment: 'local', payment: { mode: 'test' }, trendyol: { configured: false, writesEnabled: false } },
    };
    return route.fulfill({ status: 200, json: privateListFixture(path, data[path]) ?? { ok: true }, headers });
  });
  return { product, requests, proposals };
}
async function openDialog(page: Page, name = 'Varyant eklenecek ürün') {
  await page.getByRole('navigation', { name: 'Ana menü' }).getByRole('button', { name: 'Ürünler', exact: true }).click();
  await page.getByRole('button', { name, exact: true }).click();
  await page.getByRole('button', { name: 'Varyant ekle', exact: true }).click();
}
async function fill(page: Page, sku = 'MiXeD-NEW', barcode = '000AbC-NEW') {
  await page.getByLabel('SKU *', { exact: true }).fill(sku); await page.getByLabel('Barkod *', { exact: true }).fill(barcode);
  await page.getByLabel('Satış fiyatı (₺) *', { exact: true }).fill('149,90');
  await page.getByLabel('Seçenek adı 1', { exact: true }).fill('size'); await page.getByLabel('Seçenek değeri 1', { exact: true }).fill('M');
  await page.getByLabel('Seçenek adı 2', { exact: true }).fill('color'); await page.getByLabel('Seçenek değeri 2', { exact: true }).fill('Mavi');
}

test('Operatör mevcut ürüne sıfır stoklu varyant ekler; kimlikler ve seçenekler korunur', async ({ page }) => {
  const { requests, product } = await fixture(page); await page.goto('/'); await openDialog(page); await fill(page);
  await expect(page.getByLabel('Başlangıç stoğu *')).toHaveCount(0);
  await page.getByRole('button', { name: 'Varyantı oluştur', exact: true }).click();
  await expect(page.getByText('Varyant sıfır stokla oluşturuldu.', { exact: true })).toBeVisible();
  await expect(page.getByText('MiXeD-NEW', { exact: true })).toBeVisible();
  expect(requests).toHaveLength(1); expect(requests[0].csrf).toBe('fixture-csrf'); expect(requests[0].body).toMatchObject({ version: 2, sku: 'MiXeD-NEW', barcode: '000AbC-NEW', options: { size: 'M', color: 'Mavi' }, priceCents: 14990 });
  expect(requests[0].body.initialStock).toBeUndefined(); expect(product.variants[1]).toMatchObject({ balance: 0, allocated: 0, reserved: 0 });
});
test('color-size proposal is an explicit read, preserves old identity and creates zero stock only after submission',async({page})=>{
  const {product,requests,proposals}=await fixture(page);await page.goto('/');await openDialog(page);
  await page.getByLabel('Seçenek değeri 1',{exact:true}).fill('M');await page.getByLabel('Seçenek değeri 2',{exact:true}).fill('Beyaz');
  await page.getByRole('button',{name:'Renk ve beden için kod öner',exact:true}).click();
  await expect(page.getByLabel('SKU *',{exact:true})).toHaveValue('990338-BYZ-M');
  await expect(page.getByLabel('Barkod *',{exact:true})).toHaveValue('ZI-85EA854B017D4778B7DDD1373CED1B32');
  expect(proposals).toHaveLength(1);expect(proposals[0].searchParams.get('color')).toBe('Beyaz');expect(proposals[0].searchParams.get('size')).toBe('M');
  expect(requests).toHaveLength(0);expect(product.variants).toHaveLength(1);
  await page.getByLabel('Satış fiyatı (₺) *',{exact:true}).fill('100');
  await page.getByRole('button',{name:'Varyantı oluştur',exact:true}).click();await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(requests).toHaveLength(1);expect(product.modelCode).toBe('990338');expect(product.variants[0]).toMatchObject({sku:'BASE-SKU',barcode:'000BASE',balance:4});
  expect(product.variants[1]).toMatchObject({sku:'990338-BYZ-M',balance:0});
});
test('foreign proposal is rejected; manually entered SKU and barcode cannot be overwritten',async({page})=>{
  const {requests,proposals}=await fixture(page,'normal','foreign');await page.goto('/');await openDialog(page);
  await page.getByLabel('Seçenek değeri 1',{exact:true}).fill('M');await page.getByLabel('Seçenek değeri 2',{exact:true}).fill('Beyaz');
  const button=page.getByRole('button',{name:'Renk ve beden için kod öner',exact:true});await button.click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('önerisi doğrulanamadı');
  await expect(page.getByLabel('SKU *',{exact:true})).toHaveValue('');await expect(page.getByLabel('Barkod *',{exact:true})).toHaveValue('');
  await page.getByLabel('SKU *',{exact:true}).fill('Opaque-MANUAL');await page.getByLabel('Barkod *',{exact:true}).fill('000Manual');
  await expect(button).toBeDisabled();expect(proposals).toHaveLength(1);expect(requests).toHaveLength(0);
});
test('Bozuk başarılı yanıt anahtarı ve sabit varyant niyetini korur; aynı işlem tek kez doğrulanır', async ({ page }) => {
  const { requests, product } = await fixture(page, 'malformed'); await page.goto('/'); await openDialog(page); await fill(page);
  await page.getByRole('button', { name: 'Varyantı oluştur', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('yanıtı doğrulanamadı'); await expect(page.getByLabel('SKU *', { exact: true })).toBeDisabled();
  await expect(page.getByText('Varyant sıfır stokla oluşturuldu.', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Aynı varyant işlemini yeniden dene', exact: true }).click();
  await expect(page.getByText('Varyant sıfır stokla oluşturuldu.', { exact: true })).toBeVisible();
  expect(requests).toHaveLength(2); expect(requests[0].key).toBe(requests[1].key); expect(product.variants).toHaveLength(2);
});
test('Tipli işlem çakışması yeni varyant niyetini engeller ve yalnız anahtar/hash saklanır', async ({ page }) => {
  const { requests } = await fixture(page, 'conflict'); await page.goto('/'); await openDialog(page); await fill(page);
  await page.getByRole('button', { name: 'Varyantı oluştur', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('anahtar korunuyor'); await expect(page.getByLabel('SKU *', { exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Aynı varyant işlemini yeniden dene', exact: true })).toBeDisabled();
  const journal = await page.evaluate(() => sessionStorage.getItem('zentra.console.operations.v1'));
  expect(journal).toContain(requests[0].key); expect(journal).not.toMatch(/MiXeD-NEW|000AbC-NEW|Mavi/); expect(requests).toHaveLength(1);
});
test('Depolama kapalıysa mevcut ürüne varyant isteği gönderilmez', async ({ page }) => {
  await page.addInitScript(() => { Storage.prototype.setItem = () => { throw new Error('Storage blocked'); }; });
  const { requests } = await fixture(page); await page.goto('/'); await openDialog(page); await fill(page);
  await page.getByRole('button', { name: 'Varyantı oluştur', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('işlem gönderilmedi'); expect(requests).toHaveLength(0);
});

test.describe('İzole gerçek varyant kurtarma kabulü', () => {
  test.skip(process.env.ZENTRA_REAL_API_E2E !== 'true', 'Yalnız izole kabul API koşumunda çalışır.');
  test('Kaybolan varyant yanıtı F5 ve güncel parent sürümünden sonra aynı anahtarla tek kayıt olarak doğrulanır', async ({ page }) => {
    const url = new URL(apiBase); expect(['127.0.0.1', 'localhost', '[::1]']).toContain(url.hostname); expect(url.port).toBe(process.env.ZENTRA_TEST_API_PORT || '4101');
    const health = await (await page.request.get(`${apiBase}/health`)).json(); expect(health.app).toBe('zentra-api'); expect(health.databaseScope).toBe('isolated-test'); expect(health.paymentMode).toBe('test');
    if (process.env.ZENTRA_ACCEPTANCE_RUN_ID) expect(health.acceptanceRunId).toBe(process.env.ZENTRA_ACCEPTANCE_RUN_ID.toLowerCase());
    const config = JSON.parse(readFileSync(resolve(process.cwd(), '../../.local/test-env.json'), 'utf8')) as { adminPassword: string };
    await page.goto('/'); await page.getByLabel('E-posta adresi').fill('test@zentra.local'); await page.getByLabel('Parola', { exact: true }).fill(config.adminPassword); await page.getByRole('button', { name: 'Giriş yap', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Her şey bir arada.' })).toBeVisible();
    const session = await (await page.request.get(`${apiBase}/auth/me`)).json(), suffix = randomUUID().slice(0, 8), name = `Yeni Varyant Kurtarma ${suffix}`;
    const created = await page.request.post(`${apiBase}/products`, { headers: { 'X-CSRF-Token': session.csrfToken, 'Idempotency-Key': randomUUID() }, data: { name, brand: 'ZN', category: 'Kabul', modelCode: suffix, variants: [{ sku: `BASE-${suffix}`, barcode: `000BASE-${suffix}`, options: { size: 'S', color: 'Siyah' }, priceCents: 10000, initialStock: 4 }] } }); expect(created.ok()).toBeTruthy();
    const product = await created.json(), sku = `MiXeD-${suffix}`, barcode = `000AbC-${suffix}`, keys: string[] = [], versions: number[] = [];
    await page.route(`${apiBase}/products/${product.id}/variants`, async route => {
      if (route.request().method() !== 'POST') return route.continue();
      keys.push(route.request().headers()['idempotency-key']); versions.push(route.request().postDataJSON().version);
      if (keys.length === 1) { const response = await route.fetch(); expect(response.status()).toBe(201); await route.abort('failed'); } else await route.continue();
    });
    await page.reload(); await expect(page.getByRole('heading', { name: 'Her şey bir arada.' })).toBeVisible();
    await openDialog(page, name); await fill(page, sku, barcode); await page.getByRole('button', { name: 'Varyantı oluştur', exact: true }).click();
    await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Aynı işlemi yeniden deneyin');
    await page.reload(); await expect(page.getByRole('heading', { name: 'Her şey bir arada.' })).toBeVisible();
    await openDialog(page, name); await fill(page, sku, barcode); await page.getByRole('button', { name: 'Varyantı oluştur', exact: true }).click();
    await expect(page.getByText('Varyant sıfır stokla oluşturuldu.', { exact: true })).toBeVisible();
    expect(keys).toHaveLength(2); expect(keys[0]).toBe(keys[1]); expect(versions[1]).toBe(versions[0] + 1);
    const after = await (await page.request.get(`${apiBase}/products/${product.id}`)).json(), additions = after.variants.filter((variant: { sku: string }) => variant.sku === sku); expect(after.variants).toHaveLength(2); expect(additions).toHaveLength(1); expect(additions[0]).toMatchObject({ barcode, balance: 0, reserved: 0, allocated: 0, available: 0 });
    expect(after.variants.find((variant: { id: string }) => variant.id === product.variants[0].id).balance).toBe(4);
    const ledger = await (await page.request.get(`${apiBase}/inventory/movements?variantId=${additions[0].id}`)).json(); expect(ledger.items).toHaveLength(1); expect(ledger.items[0]).toMatchObject({ kind: 'opening', delta: 0, balanceAfter: 0 });
  });
});

// Synthetic regression cases: no database or normal-preview operation is required.
const variantOperationJournal = (page: Page) => page.evaluate(() => sessionStorage.getItem('zentra.console.operations.v1'));
const variantSubmit = (page: Page) => page.getByRole('dialog').locator('.modal-footer button.primary');
const variantSku = (page: Page) => page.getByRole('dialog').locator('fieldset input').first();
async function assertVariantHeld(page: Page, key: string) {
  await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible();
  await expect(variantSku(page)).toBeDisabled(); await expect(variantSubmit(page)).toBeEnabled();
  const raw = await variantOperationJournal(page), entries = Object.entries(JSON.parse(raw ?? '{}'));
  expect(entries).toHaveLength(1); expect(entries[0][0]).toMatch(/^[a-f0-9]{64}$/); expect(entries[0][1]).toEqual({ key });
  expect(raw).not.toMatch(/MiXeD-NEW|000AbC-NEW|Mavi/); return raw;
}
for (const mode of ['generic409', 'truncated409'] as const) test(`${mode}: ambiguous rejection retains locked intent and F5 reuses the original key`, async ({ page }) => {
  const { requests, product } = await fixture(page, mode); await page.goto('/'); await openDialog(page); await fill(page);
  await variantSubmit(page).click(); await expect.poll(() => requests.length).toBe(1); const retained = await assertVariantHeld(page, requests[0].key);
  expect(requests).toHaveLength(1); expect(product.variants).toHaveLength(1);
  await page.reload(); await openDialog(page); await fill(page); expect(await variantOperationJournal(page)).toBe(retained);
  await variantSubmit(page).click(); await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(requests).toHaveLength(2); expect(requests[1]).toEqual(requests[0]); expect(product.variants).toHaveLength(2);
  expect(JSON.parse(await variantOperationJournal(page) ?? '{}')).toEqual({});
});
test('malformed201 then generic409 then authoritative201 retains exact variant key/body and creates once', async ({ page }) => {
  const { requests, product } = await fixture(page, 'chain'); await page.goto('/'); await openDialog(page); await fill(page);
  await variantSubmit(page).click(); await expect.poll(() => requests.length).toBe(1); const retained = await assertVariantHeld(page, requests[0].key);
  await variantSubmit(page).click(); expect(await assertVariantHeld(page, requests[0].key)).toBe(retained);
  expect(requests).toHaveLength(2); expect(requests[1]).toEqual(requests[0]); expect(product.variants).toHaveLength(2);
  await variantSubmit(page).click(); await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(requests).toHaveLength(3); expect(requests[2]).toEqual(requests[0]); expect(product.variants).toHaveLength(2);
  expect(JSON.parse(await variantOperationJournal(page) ?? '{}')).toEqual({});
});
test('definitive400 keeps existing editable rejection and corrected intent can claim a fresh key', async ({ page }) => {
  const { requests, product } = await fixture(page, 'definitive400'); await page.goto('/'); await openDialog(page); await fill(page);
  await variantSubmit(page).click(); await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible(); await expect(variantSku(page)).toBeEnabled();
  expect(requests).toHaveLength(1); expect(product.variants).toHaveLength(1); expect(JSON.parse(await variantOperationJournal(page) ?? '{}')).toEqual({});
  await variantSku(page).fill('CORRECTED-NEW'); await variantSubmit(page).click(); await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(requests).toHaveLength(2); expect(requests[1].key).not.toBe(requests[0].key); expect(requests[1].body.sku).toBe('CORRECTED-NEW'); expect(product.variants).toHaveLength(2);
});

const catalogVariantDialog=(page:Page)=>page.getByRole('dialog',{name:'Mevcut ürüne varyant ekle',exact:true});
async function catalogVariantState(page:Page,mode:'normal'|'malformed'='normal'){
 const state=await fixture(page,mode),blocked:string[]=[],pageErrors:string[]=[];page.on('pageerror',e=>pageErrors.push(e.message));
 await page.route('**/*',route=>{const url=new URL(route.request().url());if([new URL(apiBase).origin,consoleOrigin].includes(url.origin))return route.fallback();blocked.push(url.origin);return route.abort('blockedbyclient');});
 await page.goto('/');await openDialog(page);return {...state,blocked,pageErrors};
}
async function catalogVariantLeave(page:Page,action:'close'|'cancel'|'escape'){
 if(action==='escape')await page.keyboard.press('Escape');else await catalogVariantDialog(page).getByRole('button',{name:action==='close'?'Pencereyi kapat':'Vazgeç',exact:true}).click();
}
const catalogVariantRaw=(page:Page)=>catalogVariantDialog(page).locator('input,select').evaluateAll(cs=>cs.map(c=>(c as HTMLInputElement).value));
for(const action of ['close','cancel','escape']as const)test(`catalog-close/variant/${action}: asks, preserves exact raw draft on dismissal and discards only explicitly`,async({page})=>{
 const state=await catalogVariantState(page);await fill(page);const raw=await catalogVariantRaw(page),before=await variantOperationJournal(page);let prompts=0,accept=false;page.on('dialog',async p=>{expect(p.type()).toBe('confirm');++prompts;if(accept)await p.accept();else await p.dismiss();});
 await catalogVariantLeave(page,action);expect(prompts).toBe(1);await expect(catalogVariantDialog(page)).toBeVisible();expect(await catalogVariantRaw(page)).toEqual(raw);expect(await variantOperationJournal(page)).toEqual(before);expect(state.requests).toHaveLength(0);
 accept=true;await catalogVariantLeave(page,action);await expect(catalogVariantDialog(page)).toHaveCount(0);expect(prompts).toBe(2);await page.getByRole('button',{name:'Varyant ekle',exact:true}).click();await expect(page.getByLabel('SKU *',{exact:true})).toHaveValue('');expect(await variantOperationJournal(page)).toEqual(before);expect(state.requests).toHaveLength(0);expect(state.blocked).toEqual([]);expect(state.pageErrors).toEqual([]);
});
test('catalog-close/variant/raw: raw input, VAT and option changes prompt; restoring initial values permits clean Escape',async({page})=>{
 const state=await catalogVariantState(page),controls=catalogVariantDialog(page).locator('input,select');let prompts=0;page.on('dialog',async p=>{++prompts;await p.dismiss();});
 const count=await controls.count();for(let i=0;i<count;++i){const c=controls.nth(i),before=await c.inputValue(),select=await c.evaluate(e=>e.tagName==='SELECT'),max=Number(await c.getAttribute('maxlength')),changed=max>0&&before.length>=max?before.slice(0,-1)+' ':before+' ';if(select)await c.selectOption('20');else await c.fill(changed);await catalogVariantLeave(page,'close');expect(prompts).toBe(i+1);if(select)await c.selectOption(before);else{await expect(c).toHaveValue(changed);await c.fill(before);}}
 await catalogVariantLeave(page,'escape');await expect(catalogVariantDialog(page)).toHaveCount(0);expect(prompts).toBe(count);expect(state.requests).toHaveLength(0);expect(state.blocked).toEqual([]);expect(state.pageErrors).toEqual([]);
});
test('catalog-close/variant/structure: even an empty added option prompts; removing it restores a clean form',async({page})=>{
 const state=await catalogVariantState(page);let prompts=0;page.on('dialog',async p=>{++prompts;await p.dismiss();});await catalogVariantDialog(page).getByRole('button',{name:'Seçenek alanı ekle',exact:true}).click();await catalogVariantLeave(page,'cancel');expect(prompts).toBe(1);await catalogVariantDialog(page).getByRole('button',{name:'3. seçenek alanını kaldır',exact:true}).click();await catalogVariantLeave(page,'close');await expect(catalogVariantDialog(page)).toHaveCount(0);expect(prompts).toBe(1);expect(state.requests).toHaveLength(0);expect(state.blocked).toEqual([]);expect(state.pageErrors).toEqual([]);
});
test('catalog-close/variant/uncertain: original locked intent cannot be abandoned; same key and body replay completes once',async({page})=>{
 const state=await catalogVariantState(page,'malformed');await fill(page);const raw=await catalogVariantRaw(page);let prompts=0;page.on('dialog',async p=>{++prompts;await p.dismiss();});await variantSubmit(page).click();await expect(catalogVariantDialog(page).getByRole('alert')).toBeVisible();const pending=await variantOperationJournal(page);await expect(catalogVariantDialog(page).getByRole('button',{name:'Pencereyi kapat',exact:true})).toBeDisabled();await expect(catalogVariantDialog(page).getByRole('button',{name:'Vazgeç',exact:true})).toBeDisabled();await page.keyboard.press('Escape');await expect(catalogVariantDialog(page)).toBeVisible();expect(prompts).toBe(0);expect(await catalogVariantRaw(page)).toEqual(raw);expect(await variantOperationJournal(page)).toEqual(pending);
 await variantSubmit(page).click();await expect(catalogVariantDialog(page)).toHaveCount(0);expect(prompts).toBe(0);expect(state.requests).toHaveLength(2);expect(state.requests[1]).toEqual(state.requests[0]);expect(state.product.variants).toHaveLength(2);expect(state.blocked).toEqual([]);expect(state.pageErrors).toEqual([]);
});


test('managed variant has a permanent automatic barcode while color/size change and save posts the selected identity',async({page})=>{
  const {requests,product,proposals}=await fixture(page,'normal','valid',true);await page.goto('/');await openDialog(page);
  const barcode=page.getByLabel('Barkod (otomatik)',{exact:true}),sku=page.getByLabel('SKU (otomatik)',{exact:true});
  await expect(barcode).toHaveAttribute('readonly','');const saved=await barcode.inputValue();expect(saved).toMatch(/^ZI-[A-F0-9]{32}$/);
  await page.getByLabel('Seçenek değeri 1',{exact:true}).fill('M');await page.getByLabel('Seçenek değeri 2',{exact:true}).fill('Mavi');
  await expect(sku).toHaveValue('990338-MAVI-M');await expect(barcode).toHaveValue(saved);await expect(page.getByRole('button',{name:'Renk ve beden için kod öner',exact:true})).toHaveCount(0);
  await page.getByLabel('Satış fiyatı (₺) *',{exact:true}).fill('149,90');await page.getByRole('button',{name:'Varyantı oluştur',exact:true}).click();await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(requests).toHaveLength(1);expect(proposals).toHaveLength(0);expect(requests[0].body).toMatchObject({barcode:saved,sku:'990338-MAVI-M',priceCents:14990,options:{size:'M',color:'Mavi'}});expect(product.variants[0].barcode).toBe('000BASE');
});

test('managed lost response draft survives F5 with the same generated barcode and idempotency key, without automatic resubmission',async({page})=>{
  const {requests,product}=await fixture(page,'malformed','valid',true);await page.goto('/');await openDialog(page);
  await page.getByLabel('Seçenek değeri 1',{exact:true}).fill('M');await page.getByLabel('Seçenek değeri 2',{exact:true}).fill('Mavi');await page.getByLabel('Satış fiyatı (₺) *',{exact:true}).fill('149,90');
  const barcode=await page.getByLabel('Barkod (otomatik)',{exact:true}).inputValue();await page.getByRole('button',{name:'Varyantı oluştur',exact:true}).click();await expect(page.getByRole('dialog').getByRole('alert')).toContainText('yanıtı doğrulanamadı');
  expect(requests).toHaveLength(1);await page.reload();await openDialog(page);await expect(page.getByLabel('Barkod (otomatik)',{exact:true})).toHaveValue(barcode);await expect(page.getByLabel('Satış fiyatı (₺) *',{exact:true})).toHaveValue('149,90');expect(requests).toHaveLength(1);
  await page.getByRole('button',{name:'Varyantı oluştur',exact:true}).click();await expect(page.getByRole('dialog')).toHaveCount(0);expect(requests).toHaveLength(2);expect(requests[1].key).toBe(requests[0].key);expect(product.variants).toHaveLength(2);
  expect(await page.evaluate(()=>Object.keys(sessionStorage).filter(key=>key.startsWith('zentra.managed-variant-draft.v1:')))).toEqual([]);
});

test('managed draft storage failure blocks creation while leaving a safe close action',async({page})=>{
  await page.addInitScript(()=>{Storage.prototype.setItem=()=>{throw Error('Synthetic unavailable storage');};});const {requests}=await fixture(page,'normal','valid',true);await page.goto('/');await openDialog(page);
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('taslak saklanamadı');await expect(page.getByRole('button',{name:'Varyantı oluştur',exact:true})).toBeDisabled();expect(requests).toHaveLength(0);
  page.once('dialog',prompt=>prompt.accept());await page.getByRole('button',{name:'Pencereyi kapat',exact:true}).click();await expect(page.getByRole('dialog')).toHaveCount(0);
});
