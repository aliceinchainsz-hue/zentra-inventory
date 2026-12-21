import { unavailableLocalBackups } from './fixtures/local-backup-status';
import { test, expect, type Page, type Route } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { privateListFixture } from './staff-page-fixture';
import { localSignature } from '../../lib/local-operation';
import { priceActor, priceForeign, priceParent, priceProductFixture, priceVariant } from '../price-fixture';

// Every request in these cases is intercepted synthetic data; no real price/stock/channel writes.
const apiBase = process.env.ZENTRA_REAL_API_URL || 'http://127.0.0.1:4100/api';
const consoleOrigin = `http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT || 3000}`;
const priceIntent={websitePriceCents:14990,websiteListPriceCents:15990,trendyolPriceCents:17990,trendyolListPriceCents:18990};
const priceJournal = `zentra.local.pending.v1:prices:${priceActor}:${priceVariant}`, mutationJournal = 'zentra.console.operations.v1', receiptJournal = 'zentra.console.receipts.v1';
const dialog = (page: Page) => page.getByRole('dialog', { name: 'Web ve Trendyol fiyatları', exact: true });
type Mode = 'normal' | 'lost' | 'malformed' | 'foreign' | 'unconfirmed' | 'conflict' | 'PRICE_REVIEW_CHANGED' | 'PRICE_PUBLISH_PENDING' | 'PRICE_LIMIT_EXCEEDED';

async function fixture(page: Page, mode: Mode = 'normal', role: 'admin' | 'operator' = 'operator',managed=false) {
  const product = {...priceProductFixture(),managedNewProduct:managed,variants:priceProductFixture().variants.map(v=>({...v,trendyolPriceCents:10000,trendyolListPriceCents:11000}))}, committed = new Map<string, Record<string, unknown>>();
  const patches: { key: string; csrf: string; body: typeof priceIntent & {version:number} }[] = [];
  const reads: { path: string; key: string | undefined; csrf: string | undefined }[] = [], unexpectedWrites: string[] = [], unexpectedReads: string[] = [], external: string[] = [], delayed: Route[] = [];
  let delayDashboard=false;const dashboards:Route[]=[];let jobs = 0, attemptStatus = 200, delayAttempt = false;
  const headers = { 'access-control-allow-origin': consoleOrigin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'Content-Type, X-CSRF-Token, Idempotency-Key', 'access-control-allow-methods': 'GET,POST,PATCH,OPTIONS' };
  const reply = (route: Route, json: unknown, status = 200) => route.fulfill({ json, status, headers });
  const attempt = (key: string) => committed.has(key) ? { state: 'committed', actorId: priceActor, variantId: priceVariant, idempotencyKey: key, result: committed.get(key) } : { state: 'unconfirmed', actorId: priceActor, variantId: priceVariant, idempotencyKey: key };
  await page.addInitScript(base=>{const original=window.fetch.bind(window);window.fetch=(input,init)=>original(input,typeof input==='string'&&input.startsWith(base+'/variants/')&&input.endsWith('/platform-prices/attempt')?{...init,signal:undefined}:init);},apiBase);
  await page.route('**/*', async route => {
    if (await unavailableLocalBackups(route, apiBase, new URL(page.url()).origin)) return;
    const request = route.request(), url = new URL(request.url()), base = new URL(apiBase), key = request.headers()['idempotency-key'];
    if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname + '/')) {
      if (url.origin === consoleOrigin && ['GET', 'HEAD'].includes(request.method())) return route.continue();
      external.push(url.origin); return route.abort('blockedbyclient');
    }
    const path = url.pathname.slice(base.pathname.length);
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (request.method() === 'GET' && path === '/inventory/stock') return route.fulfill({ status: 200, json: { items: [], total: 0, pageCursor: 'stock-fixture-page-one', nextCursor: null, asOf: '2026-10-02T08:00:00.000000Z', summary: { variants: 0, unavailable: 0, suspended: 0, deficit: 0 } }, headers });
    if (request.method() === 'PATCH' && path === `/variants/${priceVariant}/platform-prices`) {
      const body = request.postDataJSON(); patches.push({ body, key, csrf: request.headers()['x-csrf-token'] });
      if (mode === 'conflict') return reply(route, { code: 'IDEMPOTENCY_CONFLICT', message: 'PRIVATE_PRICE_DETAILS' }, 409);
      if (patches.length === 1 && mode.startsWith('PRICE_')) return reply(route, { code: mode, message: 'PRIVATE_PRICE_DETAILS' }, 409);
      if (patches.length === 1 && mode === 'unconfirmed') return reply(route, { message: 'Synthetic interrupted first attempt' }, 503);
      if (!committed.has(key)) {
        const variant=product.variants[0],before={websitePriceCents:variant.priceCents,websiteListPriceCents:variant.listPriceCents,trendyolPriceCents:variant.trendyolPriceCents,trendyolListPriceCents:variant.trendyolListPriceCents,version:variant.version,productVersion:product.version};
        if(body.version!==before.version)return reply(route,{message:'Synthetic current version changed'},409);
        const intent={websitePriceCents:body.websitePriceCents,websiteListPriceCents:body.websiteListPriceCents,trendyolPriceCents:body.trendyolPriceCents,trendyolListPriceCents:body.trendyolListPriceCents},changed=Object.entries(intent).some(([key,value])=>before[key as keyof typeof before]!==value);
        const channelChanged=variant.trendyolPriceCents!==body.trendyolPriceCents||variant.trendyolListPriceCents!==body.trendyolListPriceCents;
        variant.priceCents=body.websitePriceCents;variant.listPriceCents=body.websiteListPriceCents;variant.trendyolPriceCents=body.trendyolPriceCents;variant.trendyolListPriceCents=body.trendyolListPriceCents;variant.version+=changed?1:0;product.version+=changed?1:0;jobs+=channelChanged?1:0;
        const after={...intent,version:variant.version,productVersion:product.version};
        committed.set(key,{ok:true,actorId:priceActor,variantId:priceVariant,productId:priceParent,idempotencyKey:key,changed,before,after});
      }
      const result = committed.get(key)!;
      if (patches.length === 1 && mode === 'lost') return reply(route, { message: 'Synthetic response lost after commit' }, 503);
      if (patches.length === 1 && mode === 'malformed') return reply(route, { ok: true });
      if (patches.length === 1 && mode === 'foreign') return reply(route, { ...result, actorId: priceForeign });
      return reply(route, result);
    }
    if (request.method() !== 'GET') { unexpectedWrites.push(path); return reply(route, { message: 'Unexpected synthetic mutation' }, 400); }
    reads.push({ path, key, csrf: request.headers()['x-csrf-token'] });
    if (path === `/variants/${priceVariant}/platform-prices/attempt`) {
      if (delayAttempt) { delayAttempt = false; delayed.push(route); return; }
      return reply(route, attemptStatus === 200 ? attempt(key) : { message: 'PRIVATE_PRICE_DETAILS' }, attemptStatus);
    }
    if(path==='/dashboard'&&delayDashboard){delayDashboard=false;dashboards.push(route);return;}
    if (path === `/products/${priceParent}`) return reply(route, product);
    if (path === '/inventory/lookup') return reply(route, { item: { variantId: priceVariant, productId: priceParent, productName: product.name, productStatus: 'active', sku: product.variants[0].sku, barcode: product.variants[0].barcode, options: product.variants[0].options, balance: 4, reserved: 1, allocated: 1, safety: 1, suspended: false, available: 1, inventoryVersion: 2, openIssues: { count: 0, kinds: [] }, reviewToken: 'a'.repeat(64) } });
    const data: Record<string, unknown> = {
      '/auth/me': { user: { id: priceActor, name: 'Synthetic price staff', email: 'price@example.invalid', role }, csrfToken: 'synthetic-price-csrf' }, '/auth/status': { setupRequired: false },
      '/company/profile': { productName: 'Zentra Inventory', company: { id: '11111111-1111-4111-8111-111111111111', slug: 'default-company', displayName: 'Default Company', accountKind: 'owner-free' } },
      '/products': { items: [product] }, '/dashboard': { products: 1, variants: 1, stockUnits: 4, availableUnits: 1, openIssues: 0, pendingJobs: jobs },
      '/sync/jobs': { items: [] }, '/users': { items: [] }, '/inventory/movements': { items: [] }, '/inventory/issues': { items: [] }, '/orders': { items: [] }, '/orders/review': { items: [] }, '/audit': { items: [] },
      '/settings/status': { environment: 'local', payment: { mode: 'test' }, trendyol: { configured: false, writesEnabled: false } },
    };
    if (Object.hasOwn(data, path)) return reply(route, privateListFixture(path, data[path]));
    unexpectedReads.push(path); return reply(route, { message: 'Unexpected synthetic read' }, 404);
  });
  return {dashboards,delayDashboard:()=>{delayDashboard=true;},expireDashboard:()=>reply(dashboards[0],{message:'Synthetic session expired'},401), product, committed, patches, reads, unexpectedWrites, unexpectedReads, external, delayed, jobs: () => jobs, attemptStatus: (status: number) => { attemptStatus = status; }, delayAttempt: () => { delayAttempt = true; }, release: async (value: unknown) => { await reply(delayed[0], value).catch(() => {}); } };
}
async function open(page: Page,recover=true) {
  await page.getByRole('navigation', { name: 'Ana menü' }).getByRole('button', { name: 'Ürünler', exact: true }).click();
  const title = page.getByRole('button', { name: priceProductFixture().name, exact: true }); await expect(title).toBeVisible(); if (await title.getAttribute('aria-expanded') !== 'true') await title.click();
  await page.locator(`button[data-price-variant="${priceVariant}"]`).click(); await expect(dialog(page)).toBeVisible();
  const check=dialog(page).getByRole('button',{name:'Kaydedilmiş fiyat sonucunu kontrol et',exact:true}),stored=await pending(page);if(recover&&stored.length&&Object.keys(stored[0]).sort().join(',')==='key,signature'){await expect(check).toBeVisible();await check.click();await expect(dialog(page).locator('[aria-busy]')).toHaveAttribute('aria-busy','false');}
}
async function fill(page: Page) { await dialog(page).getByLabel('Web satış fiyatı (₺)', { exact: true }).fill('149,90'); await dialog(page).getByLabel('Web liste fiyatı (₺)', { exact: true }).fill('159,90');await dialog(page).getByLabel('Trendyol satış fiyatı (₺)',{exact:true}).fill('179,90');await dialog(page).getByLabel('Trendyol liste fiyatı (₺)',{exact:true}).fill('189,90'); }
async function save(page: Page) { await dialog(page).getByRole('button', { name: /^(Fiyatları kaydet|Aynı fiyat işlemini yeniden dene)$/ }).click(); }
const pending = (page: Page) => page.evaluate(key => sessionStorage.getItem(key)?[JSON.parse(sessionStorage.getItem(key)!)]:[], priceJournal);
const saleInput = (page: Page) => dialog(page).getByLabel('Web satış fiyatı (₺)', { exact: true });
const listInput = (page: Page) => dialog(page).getByLabel('Web liste fiyatı (₺)', { exact: true });
const journalBytes = (page: Page) => page.evaluate(keys => keys.map(key => sessionStorage.getItem(key)), [priceJournal, mutationJournal, receiptJournal]);
async function leavePrice(page: Page, action: 'close' | 'escape') {
  if (action === 'escape') await page.keyboard.press('Escape');
  else await dialog(page).getByRole('button', { name: 'Kapat', exact: true }).click();
}
function cleanPrice(state: Awaited<ReturnType<typeof fixture>>, writes: number) {
  expect(state.patches).toHaveLength(writes); expect(state.unexpectedWrites).toEqual([]); expect(state.unexpectedReads).toEqual([]); expect(state.external).toEqual([]);
}
for (const action of ['close', 'escape'] as const) {
  test(`price raw departure: declined ${action} retains literal prices and permits original save`, async ({ page }) => {
    const state = await fixture(page); await page.goto('/'); await open(page); const before = await journalBytes(page); await fill(page);
    let prompts = 0; page.on('dialog', async prompt => { ++prompts; await prompt.dismiss(); });
    await leavePrice(page, action); await expect(dialog(page)).toBeVisible(); expect(prompts).toBe(1);
    await expect(saleInput(page)).toHaveValue('149,90'); await expect(listInput(page)).toHaveValue('159,90'); expect(await journalBytes(page)).toEqual(before); cleanPrice(state, 0);
    await save(page); await expect(dialog(page).getByRole('heading', { name: 'Fiyat işlemi doğrulandı', exact: true })).toBeVisible(); expect(state.patches[0].body).toEqual({ ...priceIntent, version: 2 });
    await leavePrice(page, action); await expect(dialog(page)).toHaveCount(0); expect(prompts).toBe(1); cleanPrice(state, 1);
  });
  test(`price raw departure: accepted ${action} abandons only this local draft and reopening is clean`, async ({ page }) => {
    const state = await fixture(page); await page.goto('/'); await open(page); const before = await journalBytes(page), originalSale = await saleInput(page).inputValue(), originalList = await listInput(page).inputValue(); await fill(page);
    let prompts = 0; page.on('dialog', async prompt => { ++prompts; await prompt.accept(); });
    await leavePrice(page, action); await expect(dialog(page)).toHaveCount(0); expect(prompts).toBe(1); expect(await journalBytes(page)).toEqual(before);
    await open(page); await expect(saleInput(page)).toHaveValue(originalSale); await expect(listInput(page)).toHaveValue(originalList);
    await leavePrice(page, action); await expect(dialog(page)).toHaveCount(0); expect(prompts).toBe(1); cleanPrice(state, 0);
  });
}
test('price raw departure: whitespace in all four fields is dirty and exact restoration closes without another prompt', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await open(page); const before = await journalBytes(page); let prompts = 0;
  page.on('dialog', async prompt => { ++prompts; await prompt.dismiss(); });
  for (const input of [saleInput(page), listInput(page),dialog(page).getByLabel('Trendyol satış fiyatı (₺)',{exact:true}),dialog(page).getByLabel('Trendyol liste fiyatı (₺)',{exact:true})]) { const original = await input.inputValue(); await input.fill(original + ' '); await leavePrice(page, 'close'); await expect(dialog(page)).toBeVisible(); await input.fill(original); }
  expect(prompts).toBe(4); await leavePrice(page, 'escape'); await expect(dialog(page)).toHaveCount(0); expect(prompts).toBe(4); expect(await journalBytes(page)).toEqual(before); cleanPrice(state, 0);
});
test('price raw departure: clearing the optional list field is a literal unsaved change', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await open(page); const before = await journalBytes(page); const input = listInput(page);
  await expect(input).toBeEnabled(); await expect(input).toHaveValue('110.00'); await input.fill(''); await expect(input).toHaveValue('');
  let prompts = 0; page.on('dialog', async prompt => { ++prompts; await prompt.dismiss(); });
  const [confirmation] = await Promise.all([page.waitForEvent('dialog', { timeout: 5000 }), leavePrice(page, 'escape')]);
  expect(confirmation.type()).toBe('confirm'); await expect(dialog(page)).toBeVisible(); await expect(input).toHaveValue('');
  expect(prompts).toBe(1); expect(await journalBytes(page)).toEqual(before); cleanPrice(state, 0);
});
test('price raw departure: a refreshed current reference does not acknowledge edited prices', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await open(page); const before = await journalBytes(page); await fill(page); state.product.version = 9; state.product.variants[0].version = 7;
  await dialog(page).getByRole('button', { name: 'Güncel fiyatları incele', exact: true }).click(); await expect(dialog(page)).toContainText('Girdiğiniz fiyatlar korundu'); let prompts = 0;
  page.on('dialog', async prompt => { ++prompts; await prompt.dismiss(); }); await leavePrice(page, 'close'); await expect(dialog(page)).toBeVisible(); expect(prompts).toBe(1); await expect(saleInput(page)).toHaveValue('149,90'); expect(await journalBytes(page)).toEqual(before); cleanPrice(state, 0);
});
test('price raw departure: uncertain response can abandon raw inputs while preserving its exact operation reference', async ({ page }) => {
  const state = await fixture(page, 'unconfirmed'); await page.goto('/'); await open(page); await fill(page); await save(page); await expect(dialog(page).getByRole('alert')).toBeVisible(); const retained = await journalBytes(page); let prompts = 0;
  page.on('dialog', async prompt => { ++prompts; if (prompts === 1) await prompt.dismiss(); else await prompt.accept(); });
  await leavePrice(page, 'escape'); await expect(dialog(page)).toBeVisible(); expect(await journalBytes(page)).toEqual(retained);
  await leavePrice(page, 'close'); await expect(dialog(page)).toHaveCount(0); expect(prompts).toBe(2); expect(await journalBytes(page)).toEqual(retained); await open(page);
  await expect(dialog(page)).toContainText('İşlem anahtarı korunuyor'); expect((await pending(page))[0].key).toBe(state.patches[0].key); cleanPrice(state, 1);
});
test('price raw departure: held result read locks close and preserves its owner and accepts the original result', async ({ page }) => {
  const state = await fixture(page, 'lost'); await page.goto('/'); await open(page); await fill(page); await save(page); await expect(dialog(page).getByRole('alert')).toBeVisible(); state.delayAttempt();
  await dialog(page).getByRole('button', { name: 'Kaydedilmiş fiyat sonucunu kontrol et', exact: true }).click(); await expect.poll(() => state.delayed.length).toBe(1); let prompts = 0;
  page.on('dialog', async prompt => { ++prompts; await prompt.dismiss(); }); await expect(dialog(page).getByRole('button',{name:'Kapat',exact:true})).toBeDisabled();await leavePrice(page, 'escape');await expect(dialog(page)).toBeVisible();expect(prompts).toBe(0);
  const original = (await pending(page))[0]; await state.release({ state: 'committed', actorId: priceActor, variantId: priceVariant, idempotencyKey: original.key, result: state.committed.get(original.key) });
  await expect(dialog(page).getByRole('heading', { name: 'Fiyat işlemi doğrulandı', exact: true })).toBeVisible(); expect(await pending(page)).toEqual([]); await leavePrice(page, 'close'); await expect(dialog(page)).toHaveCount(0); expect(prompts).toBe(0); cleanPrice(state, 1);
});
test('price raw departure: owned forbidden response expires the session without a discard prompt', async ({ page }) => {
  const state = await fixture(page, 'lost'); await page.goto('/'); await open(page); await fill(page); await save(page); await expect(dialog(page).getByRole('alert')).toBeVisible(); const retained = await journalBytes(page); let prompts = 0;
  page.on('dialog', async prompt => { ++prompts; await prompt.dismiss(); }); state.attemptStatus(403); await dialog(page).getByRole('button', { name: 'Kaydedilmiş fiyat sonucunu kontrol et', exact: true }).click();
  await expect(dialog(page)).toHaveCount(0); await expect(page.getByRole('button', { name: 'Giriş yap', exact: true })).toBeVisible(); expect(prompts).toBe(0); expect(await journalBytes(page)).toEqual(retained); cleanPrice(state, 1);
});

test('price edits keep identities/options read-only, confirm both revisions and restore live trigger after list refresh', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await open(page);
  await expect(dialog(page)).toContainText('MiXeD-SKU'); await expect(dialog(page)).toContainText('000AbC'); await expect(dialog(page)).toContainText('__proto__: literal');
  await expect(dialog(page).locator('input:not([type=radio])')).toHaveCount(4); await expect(dialog(page).getByRole('group', { name: 'Trendyol fiyat politikası' }).locator('input[type=radio]')).toHaveCount(2); await expect(dialog(page).locator('img,script,textarea')).toHaveCount(0); expect(await page.evaluate(() => Object.hasOwn(window, 'priceInjected'))).toBe(false);
  await fill(page); await save(page); await expect(dialog(page).getByRole('heading', { name: 'Fiyat işlemi doğrulandı', exact: true })).toBeFocused();
  await expect(dialog(page)).toContainText('2 → 3'); await expect(dialog(page)).toContainText('4 → 5'); await expect(dialog(page)).toContainText('Güncel katalog daha sonra değişmiş olabilir.');
  expect(state.patches).toHaveLength(1); expect(state.patches[0].body).toEqual({ ...priceIntent, version: 2 }); expect(state.patches[0].csrf).toBe('synthetic-price-csrf'); expect(state.jobs()).toBe(1); expect(await pending(page)).toEqual([]);
  await expect(dialog(page).getByRole('button', { name: 'Kapat', exact: true })).toBeEnabled(); await page.keyboard.press('Escape'); await expect(dialog(page)).toHaveCount(0); await expect(page.locator(`button[data-price-variant="${priceVariant}"]`)).toBeFocused(); expect(state.unexpectedWrites).toEqual([]);
});
test('explicit receipt recovery after F5 and later edits preserves the original snapshot and no duplicate PATCH/job', async ({ page }) => {
  const state = await fixture(page, 'lost'); await page.goto('/'); await open(page); await fill(page); await save(page); await expect(dialog(page).getByRole('alert')).toBeVisible();
  const original = (await pending(page))[0]; expect(original.key).toBe(state.patches[0].key); state.product.version = 90; state.product.variants[0].version = 70; state.product.variants[0].priceCents = 25000; state.product.variants[0].listPriceCents = 26000;
  await page.reload(); await open(page); await expect(dialog(page).getByRole('heading', { name: 'Fiyat işlemi doğrulandı', exact: true })).toBeVisible();
  await expect(dialog(page)).toContainText('2 → 3'); await expect(dialog(page)).toContainText('4 → 5'); expect(state.patches).toHaveLength(1); expect(state.jobs()).toBe(1); expect(await pending(page)).toEqual([]);
  const attempt = state.reads.filter(read => read.path.endsWith('/platform-prices/attempt')); expect(attempt).toHaveLength(1); expect(attempt[0].key).toBe(original.key); expect(attempt[0].csrf).toBeUndefined();
});
test('unconfirmed F5 preserves key and requires explicit exact current review plus same intent before retry', async ({ page }) => {
  const state = await fixture(page, 'unconfirmed'); await page.goto('/'); await open(page); await fill(page); await save(page); await expect(dialog(page).getByRole('alert')).toBeVisible(); const original = (await pending(page))[0];
  state.product.version = 9; state.product.variants[0].version = 7; await page.reload(); await open(page);
  await expect(dialog(page)).toContainText('İşlem anahtarı korunuyor.'); await expect(dialog(page).getByRole('button', { name: 'Aynı fiyat işlemini yeniden dene', exact: true })).toBeDisabled(); expect((await pending(page))[0].key).toBe(original.key); expect(state.patches).toHaveLength(1);
  await dialog(page).getByRole('button', { name: 'Güncel fiyatları incele', exact: true }).click(); await expect(dialog(page)).toContainText('Varyant sürümü 7');
  await dialog(page).getByRole('button', { name: 'Aynı fiyat işlemini yeniden dene', exact: true }).click(); await expect(dialog(page).getByRole('alert')).toContainText('Korunan işlem farklı bilgilere ait'); expect(state.patches).toHaveLength(1); expect((await pending(page))[0].key).toBe(original.key);
  await dialog(page).getByRole('button', { name: 'Kaydedilmiş fiyat sonucunu kontrol et', exact: true }).click(); await expect(dialog(page)).toContainText('İşlem anahtarı korunuyor.'); await dialog(page).getByRole('button', { name: 'Güncel fiyatları incele', exact: true }).click(); await fill(page);
  await dialog(page).getByRole('button', { name: 'Aynı fiyat işlemini yeniden dene', exact: true }).click(); await expect(dialog(page).getByRole('heading', { name: 'Fiyat işlemi doğrulandı', exact: true })).toBeVisible();
  expect(state.patches).toHaveLength(2); expect(state.patches[1]).toMatchObject({ key: original.key, body: { ...priceIntent, version: 7 } }); expect(state.jobs()).toBe(1);
});
for (const mode of ['malformed', 'foreign'] as const) test(`${mode} successful response holds key until exact saved result is recovered`, async ({ page }) => {
  const state = await fixture(page, mode); await page.goto('/'); await open(page); await fill(page); await save(page);
  await expect(dialog(page).getByRole('alert')).toContainText('makbuzu doğrulanamadı'); await expect(dialog(page).getByRole('heading', { name: 'Fiyat işlemi doğrulandı', exact: true })).toHaveCount(0); expect((await pending(page))[0].key).toBe(state.patches[0].key);
  await dialog(page).getByRole('button', { name: 'Kaydedilmiş fiyat sonucunu kontrol et', exact: true }).click(); await expect(dialog(page).getByRole('heading', { name: 'Fiyat işlemi doğrulandı', exact: true })).toBeVisible(); expect(state.patches).toHaveLength(1); expect(state.jobs()).toBe(1); expect(await pending(page)).toEqual([]);
});
test('permanent conflict survives F5 and explicit review/retry never opens a new key', async ({page})=>{
 const state=await fixture(page,'conflict');await page.goto('/');await open(page);await fill(page);await save(page);await expect(dialog(page).getByRole('alert')).toBeVisible();const original=(await pending(page))[0];expect(Object.keys(original).sort()).toEqual(['key','signature']);
 await page.reload();await open(page);expect(await pending(page)).toEqual([original]);await dialog(page).getByRole('button',{name:'Güncel fiyatları incele',exact:true}).click();await fill(page);await save(page);await expect(dialog(page).getByRole('alert')).toBeVisible();expect(state.patches).toHaveLength(2);expect(state.patches[1].key).toBe(original.key);expect(state.patches[1].body).toEqual(state.patches[0].body);expect(await pending(page)).toEqual([original]);expect(state.jobs()).toBe(0);await expect(dialog(page)).not.toContainText('PRIVATE_PRICE_DETAILS');cleanPrice(state,2);
});

for (const code of ['PRICE_REVIEW_CHANGED', 'PRICE_PUBLISH_PENDING', 'PRICE_LIMIT_EXCEEDED'] as const) test(`${code} requires explicit result check and review before same-key retry`, async ({ page }) => {
  const state = await fixture(page, code); await page.goto('/'); await open(page); await fill(page); await save(page); await expect(dialog(page).getByRole('alert')).toBeVisible(); const original = (await pending(page))[0];
  await expect(dialog(page).getByRole('button', { name: 'Aynı fiyat işlemini yeniden dene', exact: true })).toBeDisabled();expect(state.patches).toHaveLength(1);
  await dialog(page).getByRole('button', { name: 'Kaydedilmiş fiyat sonucunu kontrol et', exact: true }).click(); await expect(dialog(page)).toContainText('İşlem anahtarı korunuyor.'); state.product.version = 9; state.product.variants[0].version = 7;
  await dialog(page).getByRole('button', { name: 'Güncel fiyatları incele', exact: true }).click(); await expect(dialog(page)).toContainText('Varyant sürümü 7'); await dialog(page).getByRole('button', { name: 'Aynı fiyat işlemini yeniden dene', exact: true }).click(); await expect(dialog(page).getByRole('heading', { name: 'Fiyat işlemi doğrulandı', exact: true })).toBeVisible();
  expect(state.patches).toHaveLength(2); expect(state.patches[1]).toMatchObject({ key: original.key, body: { ...priceIntent, version: 7 } }); expect(state.jobs()).toBe(1); expect(state.unexpectedWrites).toEqual([]);
});
test('storage failure blocks dispatch and keeps unrelated journals byte exact', async ({ page }) => {
  const originals = { mutations: '{"' + 'a'.repeat(64) + '":{"key":"dddddddd-dddd-4ddd-8ddd-dddddddddddd"}}', receipts: '{"version":1,"entries":[]}' };
  await page.addInitScript(({ value, blocked }) => { sessionStorage.setItem('zentra.console.operations.v1', value.mutations); sessionStorage.setItem('zentra.console.receipts.v1', value.receipts); const original = Storage.prototype.setItem; Storage.prototype.setItem = function(key, text) { if (key === blocked) throw new Error('Synthetic price storage blocked'); return original.call(this, key, text); }; }, { value: originals, blocked: priceJournal });
  const state = await fixture(page); await page.goto('/'); await open(page); await fill(page); await save(page); await expect(dialog(page).getByRole('alert')).toContainText('saklanamadı'); expect(state.patches).toHaveLength(0);
  expect(await page.evaluate(({ a, b }) => ({ mutations: sessionStorage.getItem(a), receipts: sessionStorage.getItem(b) }), { a: mutationJournal, b: receiptJournal })).toEqual(originals);
});
test('price editor preserves goods-receipt draft and unrelated journal bytes through confirmation', async ({ page }) => {
  const state = await fixture(page, 'normal', 'admin'); await page.goto('/'); await page.getByRole('navigation', { name: 'Ana menü' }).getByRole('button', { name: 'Stok & hareketler', exact: true }).click(); await page.getByRole('button', { name: 'Mal kabulü başlat', exact: true }).click();
  const receipt = page.locator('.receipt-modal'); await receipt.getByLabel('Ortak mal kabulü gerekçesi').fill('Unrelated receipt draft'); await receipt.locator('.receipt-lookup input').fill('000AbC'); await receipt.locator('.receipt-lookup input').press('Enter'); await expect(receipt.locator('.receipt-line')).toHaveCount(1); await receipt.getByRole('button', { name: 'Kapat', exact: true }).click();
  await page.evaluate(({ a, b }) => { sessionStorage.setItem(a, '{"' + 'b'.repeat(64) + '":{"key":"dddddddd-dddd-4ddd-8ddd-dddddddddddd"}}'); if (!sessionStorage.getItem(b)) sessionStorage.setItem(b, '{"version":1,"entries":[]}'); }, { a: mutationJournal, b: receiptJournal });
  const originals = await page.evaluate(({ a, b }) => [sessionStorage.getItem(a), sessionStorage.getItem(b)], { a: mutationJournal, b: receiptJournal });
  await open(page); await fill(page); await save(page); await expect(dialog(page).getByRole('heading', { name: 'Fiyat işlemi doğrulandı', exact: true })).toBeVisible(); await expect(dialog(page).getByRole('button', { name: 'Kapat', exact: true })).toBeEnabled(); await page.keyboard.press('Escape');
  expect(await page.evaluate(({ a, b }) => [sessionStorage.getItem(a), sessionStorage.getItem(b)], { a: mutationJournal, b: receiptJournal })).toEqual(originals);
  await page.getByRole('navigation', { name: 'Ana menü' }).getByRole('button', { name: 'Stok & hareketler', exact: true }).click(); await page.getByRole('button', { name: 'Mal kabulü başlat', exact: true }).click(); await expect(receipt.getByLabel('Ortak mal kabulü gerekçesi')).toHaveValue('Unrelated receipt draft'); await expect(receipt.locator('.receipt-line')).toHaveCount(1); expect(state.unexpectedWrites).toEqual([]);
});
test('an old receipt after session expiry cannot replace a reopened editor or retire its key',async({page})=>{
 const state=await fixture(page,'lost');await page.goto('/');await expect(page.locator('.stats-grid')).toBeVisible();state.delayDashboard();await page.locator('.page-heading').getByRole('button',{name:'Yenile',exact:true}).click();await expect.poll(()=>state.dashboards.length).toBe(1);await open(page);await fill(page);await save(page);await expect(dialog(page).getByRole('alert')).toBeVisible();const original=(await pending(page))[0];state.delayAttempt();await dialog(page).getByRole('button',{name:'Kaydedilmiş fiyat sonucunu kontrol et',exact:true}).click();await expect.poll(()=>state.delayed.length).toBe(1);
 await state.expireDashboard();await expect(page.getByRole('button',{name:'Giriş yap',exact:true})).toBeVisible();await page.getByRole('button',{name:'Bağlantı durumunu yeniden kontrol et',exact:true}).click();state.attemptStatus(409);await open(page);await expect(dialog(page).getByRole('alert')).toBeVisible();
 await state.release({state:'committed',actorId:priceActor,variantId:priceVariant,idempotencyKey:original.key,result:state.committed.get(original.key)});await expect(dialog(page).getByRole('heading',{name:'Fiyat işlemi doğrulandı',exact:true})).toHaveCount(0);expect((await pending(page))[0].key).toBe(original.key);
 state.attemptStatus(403);await dialog(page).getByRole('button',{name:'Kaydedilmiş fiyat sonucunu kontrol et',exact:true}).click();await expect(dialog(page)).toHaveCount(0);await expect(page.getByRole('button',{name:'Giriş yap',exact:true})).toBeVisible();expect((await pending(page))[0].key).toBe(original.key);cleanPrice(state,1);
});

test('price fields and confirmation are accessible at 360px, keyboard-contained and no-op creates no job', async ({ page }) => {
  const state = await fixture(page); await page.setViewportSize({ width: 360, height: 800 }); await page.goto('/'); await open(page);
  await expect(dialog(page).getByLabel('Web satış fiyatı (₺)', { exact: true })).toBeFocused(); expect(await dialog(page).evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true); expect((await new AxeBuilder({ page }).include('.price-editor-modal').analyze()).violations).toEqual([]);
  await page.keyboard.press('Shift+Tab'); await expect(dialog(page).getByRole('button', { name: 'Kapat', exact: true })).toBeFocused(); await save(page); await expect(dialog(page).getByRole('heading', { name: 'Fiyat işlemi doğrulandı', exact: true })).toBeFocused(); await expect(dialog(page)).toContainText('Fiyatlar aynıydı; yeni fiyat görevi oluşturulmadı.');
  expect(state.jobs()).toBe(0); expect(state.patches).toHaveLength(1); expect(state.product.version).toBe(4); expect(state.product.variants[0].version).toBe(2); expect((await new AxeBuilder({ page }).include('.price-editor-modal').analyze()).violations).toEqual([]);
});

test('foreign or corrupt pending review never gets interpreted as a new price operation', async ({ page }) => {
  const signature = await localSignature('prices',priceActor,priceVariant,priceIntent);
  await page.addInitScript(({ key, entry }) => { sessionStorage.setItem(key, JSON.stringify(entry)); }, { key: priceJournal, entry: { actorId: priceActor, variantId: priceVariant, productId: priceForeign, key: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', signature, hold: 'pending' } });
  const state = await fixture(page); await page.goto('/'); await open(page); await expect(dialog(page).getByRole('alert')).toContainText('Korunan işlem kaydı okunamadı'); await expect(dialog(page).getByRole('button', { name: /^(Fiyatları kaydet|Aynı fiyat işlemini yeniden dene)$/ })).toBeDisabled(); expect(state.patches).toHaveLength(0); expect(state.reads.filter(read => read.path.endsWith('/platform-prices/attempt'))).toHaveLength(0); expect((await pending(page))[0].productId).toBe(priceForeign);
});

test('null list price in original page product explicitly blocks initial review and sends no price operation', async ({ page }) => {
  const state = await fixture(page); state.product.variants[0].listPriceCents = null as unknown as number;
  await page.goto('/'); await open(page); await expect(dialog(page).getByRole('alert')).toContainText('Güncel fiyat bilgisi doğrulanamadı.');
  await expect(dialog(page).getByLabel('Web satış fiyatı (₺)', { exact: true })).toBeDisabled(); await expect(dialog(page).getByLabel('Web liste fiyatı (₺)', { exact: true })).toBeDisabled();
  await expect(dialog(page).getByRole('button', { name: /^(Fiyatları kaydet|Aynı fiyat işlemini yeniden dene)$/ })).toBeDisabled(); await expect(dialog(page).getByRole('button', { name: 'Güncel fiyatları incele', exact: true })).toBeDisabled();
  await expect(dialog(page)).not.toContainText('İncelenen merkezi fiyat:'); expect(state.patches).toHaveLength(0); expect(state.jobs()).toBe(0); expect(await pending(page)).toEqual([]); expect(state.unexpectedWrites).toEqual([]);
});


test('managed shared price editor posts identical web and Trendyol values once and distinguishes local receipt from channel completion',async({page})=>{
  const state=await fixture(page,'normal','operator',true);await page.goto('/');await page.getByRole('navigation',{name:'Ana menü'}).getByRole('button',{name:'Ürünler',exact:true}).click();const title=page.getByRole('button',{name:priceProductFixture().name,exact:true});await expect(title).toBeVisible();if(await title.getAttribute('aria-expanded')!=='true')await title.click();await page.locator('button[data-price-variant="'+priceVariant+'"]').click();
  const form=page.getByRole('dialog',{name:'Ortak ürün fiyatı',exact:true});await expect(form).toBeVisible();await expect(form.getByLabel('Trendyol satış fiyatı (₺)',{exact:true})).toHaveCount(0);await form.getByLabel('Ortak satış fiyatı (₺)',{exact:true}).fill('149,90');await form.getByLabel('Ortak liste fiyatı (₺)',{exact:true}).fill('159,90');await form.getByRole('button',{name:'Fiyatları kaydet',exact:true}).evaluate((button:HTMLButtonElement)=>{button.click();button.click();});
  await expect(form.getByRole('heading',{name:'Fiyat işlemi doğrulandı',exact:true})).toBeVisible();await expect(form.getByRole('status')).toContainText('yerel kayda işlendi');await expect(form.getByRole('status')).toContainText('aktarım sonucu ayrıca izlenir');expect(state.patches).toHaveLength(1);expect(state.patches[0].body).toMatchObject({websitePriceCents:14990,websiteListPriceCents:15990,trendyolPriceCents:14990,trendyolListPriceCents:15990});cleanPrice(state,1);
});
