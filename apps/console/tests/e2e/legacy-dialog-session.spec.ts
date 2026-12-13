import { unavailableLocalBackups } from './fixtures/local-backup-status';
import { fillProductWizard } from './fixtures/product-wizard';
import { test, expect, type Page, type Route } from '@playwright/test';

// All API reads and intentional form writes are synthetic and fulfilled locally.
// No provider, database, credentials or normal application API is contacted.
const apiBase = process.env.ZENTRA_REAL_API_URL || 'http://127.0.0.1:4100/api';
const consoleOrigin = `http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT || 3000}`;
const id = (kind: number, n = 1) => `${kind}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const productId = id(0), variantId = id(1), journalKey = 'zentra.console.operations.v1';
const journalKeys = [journalKey, 'zentra.console.receipts.v1', 'zentra.console.prices.v1'];
const preservedSignature = 'a'.repeat(64), preservedKey = id(8);
const asOf = '2026-10-02T08:00:00.000001Z';
type Kind = 'new' | 'edit' | 'stock' | 'variant' | 'mapping';
type Read = { path: string; actor: string; role: string; key?: string; csrf?: string };
type Write = Read & { method: string; body: Record<string, unknown> };
type Held = { route: Route; body: unknown };
const title = { new: 'Yeni ürün', edit: 'Ürün bilgilerini düzenle', stock: 'Stok düzeltmesi', variant: 'Mevcut ürüne varyant ekle', mapping: 'Trendyol ürün özellikleri' };
const menu = (page: Page, name: string) => page.getByRole('navigation', { name: 'Ana menü', exact: true }).getByRole('button', { name, exact: true });
const modal = (page: Page, kind: Kind) => page.getByRole('dialog', { name: title[kind], exact: true });

async function fixture(page: Page) {
  const actor = { id: id(9), name: 'Synthetic dialog staff', email: 'dialogs@example.invalid', role: 'admin', active: true };
  const product = { id: productId, name: 'Session fixture product', description: 'Current metadata', brand: 'ZN', category: 'Elbise', modelCode: 'SESSION-FIXTURE', status: 'active', websitePublished: false, images: [], version: 3, variants: [{ id: variantId, sku: 'SESSION-BASE', barcode: '000Session', options: { size: 'M', color: 'Siyah' }, priceCents: 10000, listPriceCents: 10000, vatRate: 10, origin: 'TR', balance: 20, reserved: 0, allocated: 0, safety: 0, available: 20, version: 2 }] };
  const reads: Read[] = [], writes: Write[] = [], external: string[] = [], unexpected: string[] = [], dashboards: Held[] = [], mutations: Held[] = [];
  let delayDashboard = false, delayMutation = false, mutationStatus = 401, taxonomyComplete = true;
  const headers = { 'access-control-allow-origin': consoleOrigin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'Content-Type, X-CSRF-Token, Idempotency-Key', 'access-control-allow-methods': 'GET,POST,PATCH,OPTIONS' };
  const reply = (route: Route, body: unknown, status = 200) => route.fulfill({ status, json: body, headers });
  const apiUrl = new URL(apiBase), dashboard = { products: 1, variants: 1, stockUnits: 20, availableUnits: 20, openIssues: 0, pendingJobs: 0 };
  const taxonomy = [
    { key: 'categories', payload: { categories: [{ id: 1, name: 'Giyim', subCategories: [{ id: 2, name: 'Elbise', subCategories: [] }] }] }, refreshedAt: '2026-10-02T07:00:00.000Z' },
    { key: 'brands:0', payload: { brands: [{ id: 5, name: 'ZN' }] }, refreshedAt: '2026-10-02T07:00:00.000Z' },
    { key: 'attributes:2', payload: { categoryAttributes: [] }, refreshedAt: '2026-10-02T07:00:00.000Z' },
  ];
  const mapping = { mapping: { categoryId: 2, brandId: 5, attributes: [], dimensionalWeight: 1 }, externalIds: {}, observedState: 'not_connected' };
  await page.addInitScript(({ journalKey, journalKeys, preservedSignature, preservedKey }) => {
    if (sessionStorage.getItem(journalKey) === null) sessionStorage.setItem(journalKey, JSON.stringify({ [preservedSignature]: { key: preservedKey } }));
    for (const key of journalKeys.slice(1)) if (sessionStorage.getItem(key) === null) sessionStorage.setItem(key, '{}');
  }, { journalKey, journalKeys, preservedSignature, preservedKey });
  await page.route('**/*', async route => {
    if (await unavailableLocalBackups(route, apiBase, new URL(page.url()).origin)) return;
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== apiUrl.origin || !url.pathname.startsWith(apiUrl.pathname + '/')) {
      if (url.origin === consoleOrigin && ['GET', 'HEAD'].includes(request.method())) return route.continue();
      external.push(request.url()); return route.abort('blockedbyclient');
    }
    const path = url.pathname.slice(apiUrl.pathname.length);
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const read: Read = { path, actor: actor.id, role: actor.role, key: request.headers()['idempotency-key'], csrf: request.headers()['x-csrf-token'] };
    if (request.method() !== 'GET') {
      const write = { ...read, method: request.method(), body: request.postDataJSON() as Record<string, unknown> }; writes.push(write);
      const allowed = path === '/products' && write.method === 'POST' || path === `/products/${productId}` && write.method === 'PATCH' || path === `/products/${productId}/variants` && write.method === 'POST' || path === `/inventory/${variantId}/adjust` && write.method === 'POST' || path === `/variants/${variantId}/trendyol-mapping` && write.method === 'PATCH' || path === '/sync/taxonomy/refresh' && write.method === 'POST';
      if (!allowed) { unexpected.push(path); return reply(route, { message: 'Unexpected synthetic write' }, 400); }
      const success = path === '/sync/taxonomy/refresh' ? { blocked: true } : path.endsWith('/adjust') ? { ok:true,balance:20+Number(write.body.delta) } : path.endsWith('/variants') ? { productId, version: 4, variant: { ...write.body, id: id(1, 2), version: 1, balance: 0, reserved: 0, safety: 0, allocated: 0, available: 0, trendyolStatus: 'not_connected' } } : { ok: true };
      if (delayMutation) { delayMutation = false; mutations.push({ route, body: structuredClone(success) }); return; }
      return reply(route, mutationStatus === 200 ? success : { message: 'Synthetic expired dialog session' }, mutationStatus);
    }
    reads.push(read);
    if (path === '/auth/me') return reply(route, { user: actor, csrfToken: `synthetic-csrf-${actor.id}-${actor.role}` });
    if (path === '/auth/status') return reply(route, { setupRequired: false });
    if (path === '/company/profile') return reply(route, { productName: 'Zentra Inventory', company: { id: '11111111-1111-4111-8111-111111111111', slug: 'default-company', displayName: 'Default Company', accountKind: 'owner-free' } });
    if (path === '/dashboard') {
      if (delayDashboard) { delayDashboard = false; dashboards.push({ route, body: structuredClone(dashboard) }); return; }
      return reply(route, dashboard);
    }
    if (path === '/settings/status') return reply(route, { environment: 'local', payment: { mode: 'test' }, trendyol: { configured: true, writesEnabled: false } });
    if (path === '/products') return reply(route, { items: [product], total: 1, pageCursor: 'synthetic.products.one', nextCursor: null, asOf });
    if (path === '/sync/jobs' || path === '/users') return reply(route, { items: [] });
    if (path === '/sync/taxonomy') return reply(route, { items: taxonomyComplete ? taxonomy : [] });
    if (path === `/variants/${variantId}/trendyol-mapping`) return reply(route, mapping);
    if (path === '/inventory/stock') return reply(route, { items: [], total: 0, pageCursor: 'synthetic.stock.one', nextCursor: null, asOf, summary: { variants: 0, unavailable: 0, suspended: 0, deficit: 0 } });
    if (path === '/orders/review') return reply(route, { items: [], total: 0, pageCursor: 'synthetic.sales.one', nextCursor: null, asOf, summary: { sales: 0, statuses: [] } });
    if (['/inventory/movements', '/inventory/issues', '/audit'].includes(path)) return reply(route, { items: [], total: 0, pageCursor: 'synthetic.empty.one', nextCursor: null, asOf });
    unexpected.push(path); return reply(route, { message: 'Unexpected synthetic read' }, 404);
  });
  return { actor, product, reads, writes, external, unexpected, dashboards, mutations,
    delayDashboard: () => { delayDashboard = true; }, delayMutation: () => { delayMutation = true; }, mutationStatus: (status: number) => { mutationStatus = status; }, taxonomyComplete: (value: boolean) => { taxonomyComplete = value; },
    releaseDashboard: async (index: number, status: number) => { const held = dashboards[index]; await reply(held.route, status === 200 ? held.body : { message: 'Synthetic background session expired' }, status).catch(() => {}); },
    releaseMutation: async (index: number, status: number) => { const held = mutations[index]; await reply(held.route, status === 200 ? held.body : { message: 'Synthetic old mutation expired' }, status).catch(() => {}); },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function loaded(page: Page) { await expect(page.locator('.stats-grid')).toBeVisible(); await expect(page.locator('.page-heading').getByRole('button', { name: 'Yenile', exact: true })).toBeEnabled(); }
async function open(page: Page, kind: Kind) {
  if (kind === 'new') await page.getByRole('button', { name: 'Yeni ürün', exact: true }).click();
  else if (kind === 'stock') { await menu(page, 'Stok & hareketler').click(); await page.getByRole('button', { name: 'Düzelt', exact: true }).click(); }
  else {
    await menu(page, 'Ürünler').click(); const product = page.getByRole('button', { name: 'Session fixture product', exact: true }); await expect(product).toBeVisible();
    if (await product.getAttribute('aria-expanded') !== 'true') await product.click();
    await page.getByRole('button', { name: kind === 'edit' ? 'Bilgileri düzenle' : kind === 'variant' ? 'Varyant ekle' : 'Trendyol eşlemesi', exact: true }).click();
  }
  await expect(modal(page, kind)).toBeVisible();
}
async function fillDraft(page: Page, kind: Kind, marker: string) {
  const dialog = modal(page, kind);
  if (kind === 'new' || kind === 'edit') {
    if(kind==='edit')await dialog.getByRole('textbox', { name: 'Ürün adı *', exact: true }).fill(marker);
    if (kind === 'new') await fillProductWizard(page,{name:marker,category:'Elbise',modelCode:'SESSION-NEW',sku:marker+'-SKU',barcode:'000New'});
  } else if (kind === 'stock') { await dialog.getByRole('textbox', { name: /^Değişim adedi/ }).fill('2'); await dialog.getByLabel('İşlem nedeni *', { exact: true }).fill(marker); }
  else if (kind === 'variant') { await dialog.getByLabel('SKU *', { exact: true }).fill(marker); await dialog.getByLabel('Barkod *', { exact: true }).fill('000Variant'); await dialog.getByLabel('Satış fiyatı (₺) *', { exact: true }).fill('100,00'); await dialog.getByLabel('Liste fiyatı (₺)', { exact: true }).fill('100,00'); await dialog.getByLabel('Seçenek değeri 1', { exact: true }).fill('L'); await dialog.getByLabel('Seçenek değeri 2', { exact: true }).fill('Mavi'); }
  else { await expect(dialog.getByRole('button', { name: 'Eşlemeyi kaydet', exact: true })).toBeEnabled(); await dialog.getByRole('textbox', { name: /^Desi(?:\s|$)/ }).fill(marker); }
}
function draftField(page: Page, kind: Kind) {
  const dialog = modal(page, kind); return kind === 'new' || kind === 'edit' ? dialog.getByRole('textbox', { name: 'Ürün adı *', exact: true, includeHidden: kind === 'new' }) : kind === 'stock' ? dialog.getByLabel('İşlem nedeni *', { exact: true }) : kind === 'variant' ? dialog.getByLabel('SKU *', { exact: true }) : dialog.getByRole('textbox', { name: /^Desi(?:\s|$)/ });
}
async function submit(page: Page, kind: Kind) { await modal(page, kind).getByRole('button', { name: kind === 'new' ? 'Ürünü oluştur' : kind === 'edit' ? 'Değişiklikleri kaydet' : kind === 'stock' ? 'Kaydet' : kind === 'variant' ? 'Varyantı oluştur' : 'Eşlemeyi kaydet', exact: true }).click(); }
async function journalBytes(page: Page) {
  const value=await page.evaluate(keys=>({legacy:keys.map(key=>sessionStorage.getItem(key)),local:Object.keys(sessionStorage).filter(key=>key.startsWith('zentra.local.pending.v1:product:')).map(key=>({scope:key,value:JSON.parse(sessionStorage.getItem(key)!)}))}),journalKeys);
  const primary=JSON.parse(value.legacy[0]!);for(const item of value.local){expect(Object.keys(item.value).sort()).toEqual(['key','signature']);expect(item.value.signature).toMatch(/^[a-f0-9]{64}$/);expect(item.value.key).toMatch(/^[a-f0-9-]{36}$/);primary[item.scope+':'+item.value.signature]={key:item.value.key};}
  return [JSON.stringify(primary),...value.legacy.slice(1)];
}
async function productAttemptBytes(page: Page, actorId = id(9)) {
  return page.evaluate(actor => localStorage.getItem(`zentra.product.attempt.v1:11111111-1111-4111-8111-111111111111:${actor}`), actorId);
}
async function resumeProductDraft(page: Page, marker: string) {
  const dialog = modal(page, 'new');
  await expect(dialog.getByRole('region', { name: 'Korunan ürün taslağı', exact: true })).toBeVisible();
  await expect(draftField(page, 'new')).toBeDisabled();
  await dialog.getByRole('button', { name: 'Taslağı sürdür', exact: true }).click();
  await expect(draftField(page, 'new')).toHaveValue(marker);
}
async function reauth(page: Page, state: Fixture, transition: 'actor' | 'role' | 'same-actor') {
  await expect(page.getByRole('button', { name: 'Giriş yap', exact: true })).toBeVisible(); await expect(page.getByRole('dialog')).toHaveCount(0);
  if (transition === 'actor') state.actor.id = id(9, 2); if (transition === 'role') state.actor.role = 'operator';
  await page.getByRole('button', { name: 'Bağlantı durumunu yeniden kontrol et', exact: true }).click(); await expect(page.locator('.app-shell')).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
}
async function clean(state: Fixture, expectedWrites: number) {
  expect(state.writes).toHaveLength(expectedWrites); expect(state.external).toEqual([]); expect(state.unexpected).toEqual([]);
  expect(state.reads.every(read => read.key === undefined && read.csrf === undefined)).toBe(true);
  for (const write of state.writes) { expect(write.key).toMatch(/^[\da-f-]{36}$/i); expect(write.csrf).toBe(`synthetic-csrf-${write.actor}-${write.role}`); }
}
function assertIntent(write: Write, kind: Kind, marker: string) {
  const paths = { new: '/products', edit: `/products/${productId}`, stock: `/inventory/${variantId}/adjust`, variant: `/products/${productId}/variants`, mapping: `/variants/${variantId}/trendyol-mapping` };
  expect(write.path).toBe(paths[kind]); expect(write.method).toBe(kind === 'edit' || kind === 'mapping' ? 'PATCH' : 'POST');
  if (kind === 'stock') expect(write.body).toEqual({ delta: 2, reason: marker });
  else if (kind === 'variant') expect(write.body).toEqual({ version: 3, sku: marker, barcode: '000Variant', options: { size: 'L', color: 'Mavi' }, priceCents: 10000, listPriceCents: 10000, vatRate: 10, origin: 'TR' });
  else if (kind === 'mapping') expect(write.body).toEqual({ mapping: { categoryId: 2, brandId: 5, attributes: [], dimensionalWeight: 3.25 }, version: 2 });
  else if (kind === 'edit') { expect(write.body).toEqual({ name: marker, description: 'Current metadata', brand: 'ZN', category: 'Elbise', images: [], version: 3 }); expect(write.body).not.toHaveProperty('modelCode'); }
  else expect(write.body).toEqual({ name: marker, description: '', brand: 'ZN', category: 'Elbise', modelCode: 'SESSION-NEW', images: [], publication: { website: false, trendyol: false }, variants: [{ sku: marker + '-SKU', barcode: '000New', options: {color:'Beyaz',size:'M'}, priceCents: 10000,listPriceCents:10000,trendyolPriceCents:10000,trendyolListPriceCents:10000, vatRate: 10, origin: 'TR', initialStock: 0 }] });
}
async function flush(page: Page) { await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))); }

for (const kind of ['new', 'edit', 'stock', 'variant', 'mapping'] as const) for (const transition of ['actor', 'role', 'same-actor'] as const) test(`${kind}/${transition}: current write 401 clears old selection before read-only reauthentication`, async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await loaded(page); const original = await journalBytes(page); await open(page, kind); const marker = kind === 'mapping' ? '3,25' : 'OLD-SESSION-DRAFT'; await fillDraft(page, kind, marker); await submit(page, kind);
  await expect.poll(() => state.writes.length).toBe(1); const write = state.writes[0]; expect(write.actor).toBe(id(9)); expect(write.role).toBe('admin'); assertIntent(write, kind, marker);
  const originalAttempt = kind === 'new' ? await productAttemptBytes(page) : null;
  if (kind === 'new') { expect(originalAttempt).not.toBeNull(); expect(JSON.parse(originalAttempt!).pending.key).toBe(write.key); expect(JSON.parse(originalAttempt!).draft.product.name).toBe(marker); }
  await expect(page.getByRole('button', { name: 'Giriş yap', exact: true })).toBeVisible(); const pendingBytes = await journalBytes(page); await reauth(page, state, transition);
  await expect(page.getByText(marker, { exact: true })).toHaveCount(0); expect(await journalBytes(page)).toEqual(pendingBytes); expect(pendingBytes.slice(1)).toEqual(original.slice(1));
  const retained = JSON.parse(pendingBytes[0]!); expect(retained[preservedSignature]).toEqual({ key: preservedKey });
  if (transition === 'role' && (kind === 'stock' || kind === 'mapping')) {
    await menu(page, kind === 'stock' ? 'Stok & hareketler' : 'Ürünler').click();
    if (kind === 'mapping') await page.getByRole('button', { name: 'Session fixture product', exact: true }).click();
    await expect(page.getByRole('button', { name: kind === 'stock' ? 'Düzelt' : 'Trendyol eşlemesi', exact: true })).toHaveCount(0);
  } else {
    await open(page, kind); await expect(draftField(page, kind)).not.toHaveValue(marker);
    if (kind === 'new') {
      if (transition === 'actor') {
        await expect(modal(page, kind).getByRole('region', { name: 'Korunan ürün taslağı', exact: true })).toHaveCount(0);
        await expect(modal(page, kind).getByRole('button', { name: 'Kaydedilmiş ürünü kontrol et', exact: true })).toHaveCount(0);
        expect(await productAttemptBytes(page, state.actor.id)).toBeNull();
      } else {
        await expect(modal(page, kind).getByRole('button', { name: 'Saklanan taslağı sil ve yeni başla', exact: true })).toBeDisabled();
        await resumeProductDraft(page, marker);
      }
      expect(state.writes).toHaveLength(1);
    }
    const next = kind === 'mapping' ? '4,75' : 'NEW-SESSION-DRAFT'; await fillDraft(page, kind, next); await expect(draftField(page, kind)).toHaveValue(next);
  }
  if (kind === 'new') expect(await productAttemptBytes(page)).toBe(originalAttempt);
  expect(await journalBytes(page)).toEqual(pendingBytes); await clean(state, 1);
});

for (const kind of ['new', 'edit', 'stock', 'variant', 'mapping'] as const) test(`${kind}: same-session background refresh preserves draft but pre-write expiry ${kind === 'new' ? 'requires explicit same-owner draft recovery' : 'removes it'} without dispatch`, async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await loaded(page); const original = await journalBytes(page);
  state.delayDashboard(); await page.locator('.page-heading').getByRole('button', { name: 'Yenile', exact: true }).click(); await expect.poll(() => state.dashboards.length).toBe(1); await open(page, kind);
  const marker = kind === 'mapping' ? '3,25' : 'PRESERVED-SAME-SESSION'; await fillDraft(page, kind, marker); await state.releaseDashboard(0, 200); await expect(draftField(page, kind)).toHaveValue(marker); await expect(modal(page, kind)).toBeVisible();
  page.once('dialog', prompt => prompt.accept());
  await page.keyboard.press('Escape'); await expect(modal(page, kind)).toHaveCount(0); state.delayDashboard(); await page.locator('.page-heading').getByRole('button', { name: 'Yenile', exact: true }).click(); await expect.poll(() => state.dashboards.length).toBe(2); await open(page, kind);
  if (kind === 'new') { await resumeProductDraft(page, marker); expect(state.writes).toHaveLength(0); }
  await fillDraft(page, kind, marker);
  await state.releaseDashboard(1, 401); await reauth(page, state, 'same-actor'); await open(page, kind); await expect(draftField(page, kind)).not.toHaveValue(marker); expect(await journalBytes(page)).toEqual(original); await clean(state, 0);
  if (kind === 'new') { expect(await productAttemptBytes(page)).toBeNull(); await resumeProductDraft(page, marker); await clean(state, 0); }
});

for (const oldStatus of [200, 401]) test(`variant old ${oldStatus}: admitted actor A/B/A ignores an old reply without closing draft, changing notice, expiring new auth or retiring its key`, async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await loaded(page); state.delayDashboard(); await page.locator('.page-heading').getByRole('button', { name: 'Yenile', exact: true }).click(); await expect.poll(() => state.dashboards.length).toBe(1);
  await open(page, 'variant'); await fillDraft(page, 'variant', 'OLD-VARIANT-INTENT'); state.delayMutation(); await submit(page, 'variant'); await expect.poll(() => state.mutations.length).toBe(1); const pending = await journalBytes(page), key = state.writes[0].key;
  assertIntent(state.writes[0], 'variant', 'OLD-VARIANT-INTENT');
  expect(Object.values(JSON.parse(pending[0]!)).some(value => (value as { key: string }).key === key)).toBe(true); await state.releaseDashboard(0, 401); await reauth(page, state, 'actor');
  await open(page, 'variant'); await fillDraft(page, 'variant', 'ACTOR-B-UNSENT-DRAFT'); page.once('dialog', prompt => prompt.accept()); await page.keyboard.press('Escape'); await expect(modal(page, 'variant')).toHaveCount(0);
  await expect(page.locator('.page-heading').getByRole('button', { name: 'Yenile', exact: true })).toBeEnabled(); state.delayDashboard(); await page.locator('.page-heading').getByRole('button', { name: 'Yenile', exact: true }).click(); await expect.poll(() => state.dashboards.length).toBe(2);
  await state.releaseDashboard(1, 401); state.actor.id = id(9); await reauth(page, state, 'same-actor'); await open(page, 'variant'); await fillDraft(page, 'variant', 'NEW-AUTH-VARIANT-DRAFT');
  expect(state.reads.filter(read => read.path === '/auth/me').map(read => read.actor)).toEqual([id(9), id(9, 2), id(9)]);
  const notice = await page.locator('main.main-content > .notice').allTextContents(); await state.releaseMutation(0, oldStatus); await flush(page);
  await expect(draftField(page, 'variant')).toHaveValue('NEW-AUTH-VARIANT-DRAFT'); await expect(modal(page, 'variant').getByRole('button', { name: 'Varyantı oluştur', exact: true })).toBeEnabled(); await expect(page.locator('.app-shell')).toBeVisible();
  expect(await page.locator('main.main-content > .notice').allTextContents()).toEqual(notice); expect(await journalBytes(page)).toEqual(pending); await expect(page.getByText('Varyant sıfır stokla oluşturuldu.', { exact: true })).toHaveCount(0); await clean(state, 1);
});

for (const oldStatus of [200, 401]) test(`mapping old ${oldStatus}: a delayed dictionary substep cannot dispatch the next part, replace a new draft or expire its new session`, async ({ page }) => {
  const state = await fixture(page); state.taxonomyComplete(false); await page.goto('/'); await loaded(page); const original = await journalBytes(page); state.delayDashboard(); await page.locator('.page-heading').getByRole('button', { name: 'Yenile', exact: true }).click(); await expect.poll(() => state.dashboards.length).toBe(1);
  await open(page, 'mapping'); state.delayMutation(); await modal(page, 'mapping').getByRole('button', { name: 'Kategori ve marka sözlüğünü yükle', exact: true }).click(); await expect.poll(() => state.mutations.length).toBe(1);
  expect(state.writes[0]).toMatchObject({ path: '/sync/taxonomy/refresh', method: 'POST', actor: id(9), role: 'admin', body: { part: 'categories', page: 0 } });
  await state.releaseDashboard(0, 401); state.taxonomyComplete(true); await reauth(page, state, 'same-actor'); await open(page, 'mapping'); await fillDraft(page, 'mapping', '4,75'); await state.releaseMutation(0, oldStatus); await flush(page);
  await expect(draftField(page, 'mapping')).toHaveValue('4,75'); await expect(modal(page, 'mapping').getByRole('button', { name: 'Eşlemeyi kaydet', exact: true })).toBeEnabled(); await expect(modal(page, 'mapping').getByRole('alert')).toHaveCount(0); await expect(page.locator('.app-shell')).toBeVisible();
  expect(await journalBytes(page)).toEqual(original); await clean(state, 1);
});
