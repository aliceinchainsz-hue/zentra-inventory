import { test, expect, type Page, type Route } from '@playwright/test';
import { createHash } from 'node:crypto';
import { unavailableLocalBackups } from './fixtures/local-backup-status';
const apiBase = process.env.ZENTRA_REAL_API_URL || 'http://127.0.0.1:4100/api';
const origin = `http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT || 3000}`;
const actor = { id: '10000000-0000-4000-8000-000000000099', name: 'Synthetic wizard owner', email: 'wizard@example.invalid', role: 'admin' };
const pendingKey = `zentra.local.pending.v1:product:${actor.id}:catalog`;
const dialog = (page: Page) => page.getByRole('dialog', { name: 'Yeni ürün', exact: true });
const submit = (page: Page) => dialog(page).locator('[data-create-product=true]');
const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)])) : value;
async function fixture(page: Page, mode: 'wrong-model' | 'lost' | 'hold' | 'valid' = 'valid',managed=false) {
  const writes: { key?: string; body: Record<string, unknown> }[] = [], held: { route: Route; value: unknown }[] = [], reads: string[] = [];
  let receiptMode: 'actor' | 'hash' | 'valid' = 'valid';
  const reply = (route: Route, value: unknown, status = 200) => route.fulfill({ status, json: value, headers: { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'Content-Type,X-CSRF-Token,Idempotency-Key', 'access-control-allow-methods': 'GET,POST,OPTIONS' } });
  const product = (body: Record<string, unknown>): Record<string, unknown> => ({ ...body, id: '10000000-0000-4000-8000-000000000001', version: 1, status: 'draft', websitePublished: false, variants: (body.variants as Record<string, unknown>[]).map((v, i) => ({ ...v, id: `10000000-0000-4000-8000-${String(i + 2).padStart(12, '0')}`, version: 1, balance: v.initialStock, reserved: 0, allocated: 0, safety: 0, available: v.initialStock })) });
  await page.route('**/*', async route => {
    if (await unavailableLocalBackups(route, apiBase, new URL(page.url()).origin)) return;
    const request = route.request(), url = new URL(request.url()), base = new URL(apiBase);
    if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname + '/')) {
      if (url.origin === origin && ['GET', 'HEAD'].includes(request.method())) return route.continue();
      return route.abort('blockedbyclient');
    }
    if (request.method() === 'OPTIONS') return route.fulfill({status:204,headers:{'access-control-allow-origin':origin,'access-control-allow-credentials':'true','access-control-allow-headers':'Content-Type,X-CSRF-Token,Idempotency-Key','access-control-allow-methods':'GET,POST,OPTIONS'}});
    const path = url.pathname.slice(base.pathname.length);
    if (request.method() === 'POST' && path === '/products') {
      expect(request.headers()['x-csrf-token']).toBe('synthetic-wizard-csrf');
      const body = request.postDataJSON(); writes.push({ key: request.headers()['idempotency-key'], body });
      let value = product(body);
      if (writes.length === 1 && mode === 'wrong-model') value = { ...value, modelCode: 'FOREIGN-MODEL' };
      if (writes.length === 1 && mode === 'lost') return route.abort('failed');
      if (mode === 'hold') { held.push({ route, value }); return; }
      return reply(route, value, 201);
    }
    expect(request.method()).toBe('GET'); reads.push(path);
    if (path === '/products/create-attempt') {
      const saved = writes[0]!; expect(request.headers()['idempotency-key']).toBe(saved.key);
      return reply(route, { state: 'committed', actorId: receiptMode === 'actor' ? '20000000-0000-4000-8000-000000000099' : actor.id, idempotencyKey: saved.key, requestHash: receiptMode === 'hash' ? '0'.repeat(64) : createHash('sha256').update(JSON.stringify(canonical(saved.body))).digest('hex'), product: { ...product(saved.body), name: 'Later mutable name', version: 7 } });
    }
    const values: Record<string, unknown> = {
      '/auth/me': { user: actor, csrfToken: 'synthetic-wizard-csrf' }, '/auth/status': { setupRequired: false },
      '/company/profile': { productName: 'Zentra Inventory',...(managed?{features:{managedNewProducts:true}}:{}), company: { id: 'a7cb1858-1e5d-4a1d-a682-9d3f5d9cd3dd', slug: 'default-company', displayName: 'Default Company', accountKind: 'owner-free' } },
      '/settings/trendyol/managed':{enabled:managed,items:[],writesEnabled:false,ordersEnabled:false},
      '/dashboard': { products: 0, variants: 0, stockUnits: 0, availableUnits: 0, openIssues: 0, pendingJobs: 0 }, '/sync/jobs': { items: [] },
      '/settings/status': { environment: 'synthetic', payment: { mode: 'test' }, trendyol: { configured: false, writesEnabled: false } },
      '/products': { items: [], total: 0, pageCursor: 'synthetic.empty.products', nextCursor: null, asOf: '2026-10-20T00:00:00.000001Z' },
      '/inventory/movements': {items:[],total:0,pageCursor:'synthetic.empty.movements',nextCursor:null,asOf:'2026-10-20T00:00:00.000001Z'},
      '/audit': {items:[],total:0,pageCursor:'synthetic.empty.audit',nextCursor:null,asOf:'2026-10-20T00:00:00.000001Z'},
    };
    expect(Object.hasOwn(values, path), 'Unexpected API read: ' + path).toBe(true); return reply(route, values[path]);
  });
  const open = async () => { await page.goto('/'); await expect(page.locator('.stats-grid')).toBeVisible(); await page.getByRole('button', { name: 'Yeni ürün', exact: true }).click(); };
  await open();
  return { writes, held, reads, reply, open, receipt: (mode: typeof receiptMode) => { receiptMode = mode; } };
}
async function fill(page: Page) {
  const form = dialog(page); await form.getByLabel('Ürün adı *', { exact: true }).fill('Synthetic four step');
  await form.getByLabel('Merkezi kategori *', { exact: true }).fill('Test'); await form.getByLabel('Marka *', { exact: true }).fill('ZN'); await form.getByLabel('Model kodu *', { exact: true }).fill('SYN-WIZARD');
  await form.getByRole('button', { name: 'Devam et', exact: true }).click();
  await form.getByLabel('SKU *', { exact: true }).fill('SYN-WIZARD-M'); await form.getByLabel('Barkod *', { exact: true }).fill('000SyntheticWizard');
  await form.getByLabel('Renk', { exact: true }).fill('Beyaz'); await form.getByLabel('Beden', { exact: true }).fill('M');
  await form.getByLabel('Başlangıç stoğu *', { exact: true }).fill('2');
  await form.getByRole('button', { name: 'Devam et', exact: true }).click(); await form.getByLabel('Web satış fiyatı (₺) *', { exact: true }).fill('100,00');
}
test('wrong-model creation response retains the exact original key and draft until an explicit same-key retry', async ({ page }) => {
  const f = await fixture(page, 'wrong-model'); await fill(page); await submit(page).click();
  await expect(dialog(page).getByRole('alert')).toBeVisible(); expect(f.writes).toHaveLength(1);
  const pending = await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)!), pendingKey); expect(Object.keys(pending).sort()).toEqual(['key', 'signature']); expect(pending.key).toBe(f.writes[0].key);
  await expect(dialog(page).getByLabel('Web satış fiyatı (₺) *', { exact: true })).toHaveValue('100,00');
  await submit(page).click(); await expect(dialog(page)).toHaveCount(0); expect(f.writes).toHaveLength(2); expect(f.writes[1]).toEqual(f.writes[0]); expect(await page.evaluate(key => sessionStorage.getItem(key), pendingKey)).toBeNull();
});
test('F5 never recreates a product and receipt recovery requires actor, key and original request hash', async ({ page }) => {
  const f = await fixture(page, 'lost'); await fill(page); await submit(page).click(); await expect(dialog(page).getByRole('alert')).toBeVisible();
  page.on('dialog', prompt => prompt.accept()); await page.reload(); await expect(page.locator('.stats-grid')).toBeVisible(); await page.getByRole('button', { name: 'Yeni ürün', exact: true }).click();
  expect(f.writes).toHaveLength(1); const check = dialog(page).getByRole('button', { name: 'Kaydedilmiş ürünü kontrol et', exact: true });
  f.receipt('actor'); await check.click(); await expect(dialog(page).getByRole('alert')).toBeVisible(); expect(await page.evaluate(key => sessionStorage.getItem(key), pendingKey)).not.toBeNull();
  f.receipt('hash'); await check.click(); await expect(dialog(page).getByRole('alert')).toBeVisible(); expect(await page.evaluate(key => sessionStorage.getItem(key), pendingKey)).not.toBeNull();
  f.receipt('valid'); await check.click(); await expect(dialog(page)).toHaveCount(0); expect(f.writes).toHaveLength(1); expect(f.reads.filter(path => path === '/products/create-attempt')).toHaveLength(3); expect(await page.evaluate(key => sessionStorage.getItem(key), pendingKey)).toBeNull();
});
test('pending product creation locks every step and duplicate submit while Escape cannot discard its intent', async ({ page }) => {
  const f = await fixture(page, 'hold'); await fill(page); await submit(page).evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expect.poll(() => f.held.length).toBe(1); expect(f.writes).toHaveLength(1);
  const allDisabled=()=>dialog(page).locator('input,textarea,select,button').evaluateAll(elements=>elements.every(element=>element.matches(':disabled')));
  await expect.poll(allDisabled).toBe(true);
  await page.keyboard.press('Escape'); await expect(dialog(page)).toBeVisible(); await f.reply(f.held[0].route, f.held[0].value, 201); await expect(dialog(page)).toHaveCount(0); expect(f.writes).toHaveLength(1);
});
test('a failed pending-key write prevents product dispatch', async ({ page }) => {
  await page.addInitScript(key => { const original = Storage.prototype.setItem; Storage.prototype.setItem = function(name, value) { if (name === key) throw new DOMException('synthetic quota', 'QuotaExceededError'); return original.call(this, name, value); }; }, pendingKey);
  const f = await fixture(page); await fill(page); await submit(page).click(); await expect(dialog(page).getByRole('alert')).toContainText('saklanamadı'); expect(f.writes).toHaveLength(0);
});


test('managed photo-first wizard generates a stable barcode and sends shared prices/stock directly to the selected channels on save',async({page})=>{
  const f=await fixture(page,'valid',true),form=dialog(page);await form.getByLabel('Ürün adı *',{exact:true}).fill('Sentetik yeni ortak ürün');await form.getByLabel('Merkezi kategori *',{exact:true}).fill('Test');await form.getByLabel('Marka *',{exact:true}).fill('ZN');await form.getByLabel('Model kodu *',{exact:true}).fill('SYN-MANAGED');
  await form.getByLabel('Ek görsel adresleri',{exact:true}).fill('/images/synthetic-managed.png');await form.getByRole('button',{name:'Adresleri fotoğraf sırasına ekle',exact:true}).click();await form.getByRole('button',{name:'Devam et',exact:true}).click();
  const barcode=form.getByLabel('Barkod · Inventory otomatik',{exact:true}),sku=form.getByLabel('Ürün kodu · otomatik',{exact:true});await expect(barcode).toHaveAttribute('readonly','');const permanent=await barcode.inputValue();expect(permanent).toMatch(/^ZI-[A-F0-9]{32}$/);
  await form.getByLabel('Renk',{exact:true}).fill('Mavi');await form.getByLabel('Beden',{exact:true}).fill('M');await form.getByLabel('Başlangıç stoğu *',{exact:true}).fill('2');await expect(sku).toHaveValue('SYN-MANAGED-MAVI-M');await expect(barcode).toHaveValue(permanent);
  await form.getByRole('button',{name:'Devam et',exact:true}).click();await form.getByLabel('Web satış fiyatı (₺) *',{exact:true}).fill('149,90');await form.getByLabel('Web liste fiyatı (₺)',{exact:true}).fill('159,90');await expect(form.getByLabel('Trendyol satış fiyatı (₺)',{exact:true})).toHaveCount(0);await form.getByRole('radio',{name:'Site ve Trendyol',exact:true}).check();
  await expect(submit(page)).toHaveText('Kaydet ve gönder');await submit(page).evaluate((button:HTMLButtonElement)=>{button.click();button.click();});await expect(form).toHaveCount(0);expect(f.writes).toHaveLength(1);expect(f.writes[0].body.publication).toEqual({website:true,trendyol:true});expect((f.writes[0].body.variants as Record<string,unknown>[])[0]).toMatchObject({sku:'SYN-MANAGED-MAVI-M',barcode:permanent,priceCents:14990,listPriceCents:15990,trendyolPriceCents:14990,trendyolListPriceCents:15990,initialStock:2});
});
