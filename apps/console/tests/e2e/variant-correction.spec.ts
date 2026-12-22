import { syntheticCompanyProfile } from './fixtures/company-profile';
import { unavailableLocalBackups } from './fixtures/local-backup-status';
import { createHash } from 'node:crypto';
import { test, expect, type Page, type Route } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

// Fully intercepted synthetic API; unknown mutations and outward requests fail the fixture.
const apiBase = process.env.ZENTRA_REAL_API_URL || 'http://127.0.0.1:4100/api';
const consoleOrigin = `http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT || 3000}`;
const actorId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', productId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', variantId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', otherId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const opaqueKey = 'CCCCCCCC-CCCC-4CCC-8CCC-CCCCCCCCCCCC', journalKey = 'zentra.console.variant-corrections.v1';
const oldKeys = ['zentra.console.operations.v1', 'zentra.console.prices.v1', 'zentra.console.receipts.v1', 'zentra.console.product-edits.v1'];
const asOf = '2026-10-03T08:00:00.000001Z', name = 'Draft correction fixture';
const intent = { sku: ' MiXeD-İpek%_ ', barcode: '000AbC-İ._', options: { color: ' İpek ', size: ' M ' } };
type Intent = { sku: string; barcode: string; options: Record<string, string> };
const canonical = (value: Intent) => ({ barcode: value.barcode, options: Object.fromEntries(Object.entries(value.options).sort(([a], [b]) => a.localeCompare(b) || (a < b ? -1 : a > b ? 1 : 0))), sku: value.sku });
const signature = createHash('sha256').update(JSON.stringify([actorId, 'PATCH', `/variants/${variantId}/catalog-correction`, canonical(intent)])).digest('hex');
const ref = { actorId, variantId, productId, key: opaqueKey, signature, hold: 'pending' };
const pendingBytes = JSON.stringify({ version: 1, entries: [ref] });
type Snapshot = Intent & { version: number; productVersion: number };
function ack(value: Intent, before: Snapshot, key: string, actor = actorId) {
  const changed = JSON.stringify(canonical(value)) !== JSON.stringify(canonical(before));
  return { ok: true, actorId: actor, variantId, productId, idempotencyKey: key, changed, intent: structuredClone(value), before: structuredClone(before), after: { ...structuredClone(value), version: before.version + (changed ? 1 : 0), productVersion: before.productVersion + (changed ? 1 : 0) } };
}
type Seen = { path: string; method: string; actor: string; role: string; key?: string; csrf?: string; body?: Record<string, unknown> };
type Held = { route: Route; body: unknown };
type Fault = 'none' | 'actor' | 'variant' | 'parent' | 'key' | 'intent' | 'changed' | 'variant-version' | 'product-version';
type StorageFault = 'claim-write' | 'claim-readback' | 'read-denial' | 'retire';
async function fixture(page: Page, options: { pending?: boolean; storage?: StorageFault } = {}) {
  const actor = { id: actorId, role: 'admin', active: true, name: 'Draft correction staff', email: 'draft@example.invalid' };
  const variant = { id: variantId, sku: 'ORIGINAL-SKU', barcode: '000old', options: { color: 'Siyah', size: 'S' } as Record<string, string>, priceCents: 10000, listPriceCents: 12000, vatRate: 10, origin: 'TR', balance: 0, reserved: 0, safety: 0, allocated: 0, available: 0, version: 3, trendyolStatus: 'not_connected' };
  const product = { id: productId, name, description: 'No historic use', brand: 'ZN', category: 'Elbise', modelCode: 'PROTECTED-MODEL', images: [] as string[], status: 'DRAFT', websitePublished: false, trendyolDesired: false, version: 7, variants: [variant] };
  const seen: Seen[] = [], unexpected: string[] = [], external: string[] = [], attempts: Held[] = [], dashboards: Held[] = [];
  const history = { stock: [{ kind: 'opening', delta: 0, sku: variant.sku }], sales: [], channels: [] }, originalHistory = structuredClone(history);
  let committed: ReturnType<typeof ack> | null = null, lostReply = false, fault: Fault = 'none', writeCode = '', nextUncommittedMalformed = false, holdAttempt = false, holdDashboard = false, lookupStatus = 200, readFault = false, hideProduct = false;
  const apiUrl = new URL(apiBase), headers = { 'access-control-allow-origin': consoleOrigin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'Content-Type, X-CSRF-Token, Idempotency-Key', 'access-control-allow-methods': 'GET,PATCH,OPTIONS' };
  const reply = (route: Route, body: unknown, status = 200) => route.fulfill({ json: body, status, headers });
  const currentSnapshot = (): Snapshot => ({ sku: variant.sku, barcode: variant.barcode, options: structuredClone(variant.options), version: variant.version, productVersion: product.version });
  const damage = (value: ReturnType<typeof ack>) => {
    if (fault === 'actor') value.actorId = otherId; if (fault === 'variant') value.variantId = otherId; if (fault === 'parent') value.productId = otherId; if (fault === 'key') value.idempotencyKey = otherId;
    if (fault === 'intent') value.intent.sku = value.intent.sku.trim(); if (fault === 'changed') value.changed = !value.changed; if (fault === 'variant-version') value.after.version += 1; if (fault === 'product-version') value.after.productVersion += 1;
    return value;
  };
  await page.addInitScript(({ journalKey, oldKeys, pendingBytes, options }) => {
    if (options.pending && sessionStorage.getItem(journalKey) === null) sessionStorage.setItem(journalKey, pendingBytes);
    for (const key of oldKeys) if (sessionStorage.getItem(key) === null) sessionStorage.setItem(key, JSON.stringify(key.endsWith('operations.v1') ? { ['a'.repeat(64)]: { key: '88888888-8888-4888-8888-888888888888' } } : key.endsWith('product-edits.v1') ? { version: 1, entries: [] } : {}));
    const nativeSet = Storage.prototype.setItem, nativeGet = Storage.prototype.getItem;
    Storage.prototype.setItem = function (name, raw) {
      if (this === sessionStorage && name === journalKey && (options.storage === 'claim-write' || options.storage === 'retire' && JSON.parse(raw).entries.length === 0)) throw Error('synthetic storage denied');
      return nativeSet.call(this, name, raw);
    };
    Storage.prototype.getItem = function (name) {
      if (this === sessionStorage && name === journalKey && options.storage === 'read-denial') throw Error('synthetic read denied');
      const raw = nativeGet.call(this, name); return this === sessionStorage && name === journalKey && options.storage === 'claim-readback' && raw !== null ? raw + ' ' : raw;
    };
  }, { journalKey, oldKeys, pendingBytes, options });
  await page.route('**/*', async route => {
    if (await unavailableLocalBackups(route, apiBase, new URL(page.url()).origin)) return;
    if (await syntheticCompanyProfile(route, apiBase, new URL(page.url()).origin)) return;
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== apiUrl.origin || !url.pathname.startsWith(apiUrl.pathname + '/')) {
      if (url.origin === consoleOrigin && ['GET', 'HEAD'].includes(request.method())) return route.continue();
      external.push(request.url()); return route.abort('blockedbyclient');
    }
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const path = url.pathname.slice(apiUrl.pathname.length), item: Seen = { path, method: request.method(), actor: actor.id, role: actor.role, key: request.headers()['idempotency-key'], csrf: request.headers()['x-csrf-token'] };
    if (request.method() !== 'GET') item.body = request.postDataJSON() as Record<string, unknown>; seen.push(item);
    if (request.method() === 'PATCH' && path === `/variants/${variantId}/catalog-correction`) {
      if (writeCode) return reply(route, { message: 'PRIVATE_CORRECTION_MESSAGE', code: writeCode }, 409);
      const body = item.body!, value: Intent = { sku: body.sku as string, barcode: body.barcode as string, options: body.options as Record<string, string> };
      const response = committed ?? ack(value, { ...currentSnapshot(), version: body.version as number, productVersion: body.productVersion as number }, item.key!, actor.id);
      if (nextUncommittedMalformed) { nextUncommittedMalformed = false; return reply(route, damage(structuredClone(response))); }
      if (!committed) { committed = structuredClone(response); Object.assign(variant, structuredClone(response.after)); product.version = response.after.productVersion; delete (variant as unknown as Record<string, unknown>).productVersion; }
      if (lostReply) { lostReply = false; return route.abort('failed'); }
      return reply(route, damage(structuredClone(response)));
    }
    if (request.method() !== 'GET') { unexpected.push(path); return reply(route, { message: 'Unexpected synthetic mutation' }, 400); }
    if (path === '/auth/me') return reply(route, { user: actor, csrfToken: `synthetic-${actor.id}-${actor.role}` });
    if (path === '/auth/status') return reply(route, { setupRequired: false });
    if (path === `/variants/${variantId}/catalog-correction/attempt`) {
      const response = committed ? { state: 'committed', actorId: actor.id, variantId, idempotencyKey: item.key, result: committed } : { state: 'unconfirmed', actorId: actor.id, variantId, idempotencyKey: item.key };
      if (holdAttempt) { holdAttempt = false; attempts.push({ route, body: structuredClone(response) }); return; }
      return lookupStatus === 200 ? reply(route, response) : reply(route, { message: 'PRIVATE_LOOKUP_MESSAGE' }, lookupStatus);
    }
    if (path === `/products/${productId}`) return reply(route, readFault ? { ...product, variants: [{ ...variant, id: otherId }] } : product);
    if (path === '/dashboard') {
      const value = { products: 1, variants: 1, stockUnits: 0, availableUnits: 0, openIssues: 0, pendingJobs: 0 };
      if (holdDashboard) { holdDashboard = false; dashboards.push({ route, body: value }); return; } return reply(route, value);
    }
    if (path === '/products') return reply(route, { items: hideProduct ? [] : [product], total: hideProduct ? 0 : 1, pageCursor: 'correction.products.one', nextCursor: null, asOf });
    if (path === '/sync/jobs' || path === '/users') return reply(route, { items: [] });
    if (path === '/settings/status') return reply(route, { environment: 'local', payment: { mode: 'test' }, trendyol: { configured: false, writesEnabled: false } });
    if (path === '/inventory/stock') return reply(route, { items: [], total: 0, pageCursor: 'correction.stock.one', nextCursor: null, asOf, summary: { variants: 0, unavailable: 0, suspended: 0, deficit: 0 } });
    if (path === '/orders/review') return reply(route, { items: [], total: 0, pageCursor: 'correction.sales.one', nextCursor: null, asOf, summary: { sales: 0, statuses: [] } });
    if (['/inventory/movements', '/inventory/issues', '/audit'].includes(path)) return reply(route, { items: [], total: 0, pageCursor: 'correction.empty.one', nextCursor: null, asOf });
    unexpected.push(path); return reply(route, { message: 'Unexpected synthetic read' }, 404);
  });
  return { actor, variant, product, history, originalHistory, seen, unexpected, external, attempts, dashboards,
    fault: (value: Fault) => { fault = value; }, loseReply: () => { lostReply = true; }, writeCode: (value: string) => { writeCode = value; }, uncommittedMalformed: () => { nextUncommittedMalformed = true; }, readFault: () => { readFault = true; }, hideProduct: () => { hideProduct = true; }, lookupStatus: (value: number) => { lookupStatus = value; },
    holdAttempt: () => { holdAttempt = true; }, holdDashboard: () => { holdDashboard = true; },
    releaseAttempt: (index: number, status = 200) => reply(attempts[index].route, status === 200 ? attempts[index].body : { message: 'Old synthetic unauthorized' }, status).catch(() => {}),
    releaseDashboard: (index: number, status = 200) => reply(dashboards[index].route, status === 200 ? dashboards[index].body : { message: 'Synthetic expired session' }, status).catch(() => {}),
    commitOriginal: () => { committed = ack(intent, currentSnapshot(), opaqueKey); Object.assign(variant, structuredClone(committed.after)); product.version = committed.after.productVersion; delete (variant as unknown as Record<string, unknown>).productVersion; },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const dialog = (page: Page) => page.getByRole('dialog', { name: 'Taslak varyantı düzelt', exact: true });
const button = (page: Page, value: string) => dialog(page).getByRole('button', { name: value, exact: true });
const recover = (page: Page) => page.locator(`[data-variant-correction-pending="${variantId}"]`);
const result = (page: Page) => dialog(page).locator('.variant-correction-result');
const writes = (state: Fixture) => state.seen.filter(item => item.method !== 'GET');
const journal = (page: Page) => page.evaluate(key => sessionStorage.getItem(key), journalKey);
const oldStorage = (page: Page) => page.evaluate(keys => keys.map(key => sessionStorage.getItem(key)), oldKeys);
const mainRefresh = (page: Page) => page.locator('.page-heading').getByRole('button', { name: 'Yenile', exact: true });
async function loaded(page: Page) { await expect(page.locator('.stats-grid')).toBeVisible(); await expect(mainRefresh(page)).toBeEnabled(); }
async function open(page: Page) {
  await page.locator('.sidebar nav .nav-item').nth(1).click();
  const title = page.getByRole('button', { name, exact: true }); await expect(title).toBeVisible(); if (await title.getAttribute('aria-expanded') !== 'true') await title.click();
  await page.locator(`[data-variant-correction="${variantId}"]`).click(); await expect(dialog(page)).toBeVisible();
}
async function fill(page: Page, value: Intent = intent) {
  await dialog(page).locator('#variant-correction-sku').fill(value.sku); await dialog(page).locator('#variant-correction-barcode').fill(value.barcode);
  const entries = Object.entries(value.options);
  while (await dialog(page).locator('.variant-correction-option').count() > entries.length) await dialog(page).getByRole('button', { name: /^Seçenek \d+ kaldır$/ }).last().click();
  while (await dialog(page).locator('.variant-correction-option').count() < entries.length) await button(page, 'Seçenek ekle').click();
  for (let i = 0; i < entries.length; ++i) { await dialog(page).locator(`#variant-correction-option-key-${i}`).fill(entries[i][0]); await dialog(page).locator(`#variant-correction-option-value-${i}`).fill(entries[i][1]); }
}
async function reviewPending(page: Page) { await expect(button(page, 'Güncel varyantı yenile ve incele')).toBeEnabled(); await button(page, 'Güncel varyantı yenile ve incele').click(); await expect(button(page, 'Aynı düzeltmeyi yeniden dene')).toBeEnabled(); }
async function clean(state: Fixture, count: number, old: (string | null)[], page: Page) {
  expect(writes(state)).toHaveLength(count); expect(state.unexpected).toEqual([]); expect(state.external).toEqual([]); expect(await oldStorage(page)).toEqual(old); expect(state.history).toEqual(state.originalHistory);
  for (const write of writes(state)) { expect(write.path).toBe(`/variants/${variantId}/catalog-correction`); expect(write.method).toBe('PATCH'); expect(Object.keys(write.body!).sort()).toEqual(['barcode', 'options', 'productVersion', 'sku', 'version']); expect(write.key).toMatch(/^[\da-f-]{36}$/i); expect(write.csrf).toBe(`synthetic-${write.actor}-${write.role}`); }
  for (const read of state.seen.filter(item => item.method === 'GET')) { expect(read.csrf).toBeUndefined(); if (read.path.endsWith('/catalog-correction/attempt')) expect(read.key).toBeTruthy(); else expect(read.key).toBeUndefined(); }
  expect(state.variant).toMatchObject({ id: variantId, priceCents: 10000, listPriceCents: 12000, vatRate: 10, origin: 'TR', balance: 0, reserved: 0, safety: 0, allocated: 0, available: 0, trendyolStatus: 'not_connected' });
  expect(state.product).toMatchObject({ id: productId, modelCode: 'PROTECTED-MODEL', websitePublished: false, trendyolDesired: false });
}
async function admitted(page: Page, state: Fixture, actor: string, role = 'admin') {
  await expect(page.getByRole('heading', { name: 'Hoş geldiniz', exact: true })).toBeVisible(); await expect(dialog(page)).toHaveCount(0); state.actor.id = actor; state.actor.role = role;
  await page.getByRole('button', { name: 'Bağlantı durumunu yeniden kontrol et', exact: true }).click(); await loaded(page);
}

for (const role of ['admin', 'operator']) test(`${role}: exact identity correction verifies original snapshots and protects price/tax/origin/stock/history`, async ({ page }) => {
  const state = await fixture(page); state.actor.role = role; await page.goto('/'); await loaded(page); const old = await oldStorage(page); await open(page); await fill(page);
  await expect(dialog(page)).toContainText('Sunucu stok, satış ve kanal geçmişini ayrıca kontrol eder');
  await button(page, 'Taslak düzeltmesini kaydet').click(); await expect(result(page)).toBeVisible();
  expect(writes(state)[0].body).toEqual({ ...intent, version: 3, productVersion: 7 }); expect(state.variant).toMatchObject({ ...intent, version: 4 }); expect(state.product.version).toBe(8);
  await expect(result(page)).toContainText(intent.sku); await expect.poll(async () => JSON.parse((await journal(page))!).entries).toEqual([]); await clean(state, 1, old, page);
});
test('no-op correction retains both revisions and truthfully confirms unchanged identity', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await loaded(page); const old = await oldStorage(page); await open(page); await button(page, 'Taslak düzeltmesini kaydet').click(); await expect(result(page)).toBeVisible();
  await expect(dialog(page)).toContainText('Bilgiler aynıydı; sürümler değişmedi'); expect(state.variant.version).toBe(3); expect(state.product.version).toBe(7); await clean(state, 1, old, page);
});
test('lost commit survives F5 and absent catalog row via exact-key GET recovery of original result', async ({ page }) => {
  const state = await fixture(page, { pending: true }); await page.goto('/'); await loaded(page); const old = await oldStorage(page); await recover(page).click(); await reviewPending(page); await fill(page); state.loseReply(); await button(page, 'Aynı düzeltmeyi yeniden dene').click(); await expect(dialog(page).getByRole('alert')).toBeVisible();
  expect(writes(state)[0].key).toBe(opaqueKey); state.variant.sku = 'LATER-CURRENT-SKU'; state.variant.version = 99; state.product.version = 120; state.hideProduct(); await page.reload(); await loaded(page); await recover(page).click(); await expect(result(page)).toBeVisible();
  await expect(result(page)).toContainText(intent.sku); await expect(result(page)).not.toContainText('LATER-CURRENT-SKU'); await expect(result(page)).toContainText('3 → 4'); await expect(result(page)).toContainText('7 → 8');
  await expect.poll(async () => JSON.parse((await journal(page))!).entries).toEqual([]); expect(state.seen.filter(item => item.path.endsWith('/catalog-correction/attempt')).every(item => item.key === opaqueKey)).toBe(true); await clean(state, 1, old, page);
});
test('F5 unconfirmed plus matching current identity cannot confirm; only explicitly reviewed identical intent retries the same key', async ({ page }) => {
  const state = await fixture(page, { pending: true }); Object.assign(state.variant, structuredClone(intent), { version: 9 }); state.product.version = 15; await page.goto('/'); await loaded(page); const old = await oldStorage(page); await recover(page).click();
  await expect(button(page, 'Aynı düzeltmeyi yeniden dene')).toBeDisabled(); await expect(result(page)).toHaveCount(0); await expect(dialog(page).locator('#variant-correction-sku')).toHaveValue(''); await reviewPending(page); await fill(page, { ...intent, sku: 'DIFFERENT' });
  const retained = await journal(page); await button(page, 'Aynı düzeltmeyi yeniden dene').click(); await expect(dialog(page).getByRole('alert')).toContainText('aynı değil'); expect(writes(state)).toHaveLength(0); expect(await journal(page)).toBe(retained);
  await fill(page); await button(page, 'Aynı düzeltmeyi yeniden dene').click(); await expect(result(page)).toBeVisible(); expect(writes(state)[0]).toMatchObject({ key: opaqueKey, body: { ...intent, version: 9, productVersion: 15 } }); await clean(state, 1, old, page);
});
for (const fault of ['actor', 'variant', 'parent', 'key', 'intent', 'changed', 'variant-version', 'product-version'] as const) test(`malformed ${fault} ACK preserves reference and cannot claim success`, async ({ page }) => {
  const state = await fixture(page); state.fault(fault); await page.goto('/'); await loaded(page); const old = await oldStorage(page); await open(page); await fill(page); await button(page, 'Taslak düzeltmesini kaydet').click(); await expect(dialog(page).getByRole('alert')).toBeVisible(); await expect(result(page)).toHaveCount(0);
  expect(JSON.parse((await journal(page))!).entries[0]).toMatchObject({ actorId, variantId, productId, key: writes(state)[0].key, signature }); await button(page, 'Kayıtlı varyant sonucunu kontrol et').click(); await expect(result(page)).toBeVisible(); await clean(state, 1, old, page);
});
test('malformed unconfirmed reply retries exactly the same key only after lookup and fresh review', async ({ page }) => {
  const state = await fixture(page); state.fault('parent'); state.uncommittedMalformed(); await page.goto('/'); await loaded(page); const old = await oldStorage(page); await open(page); await fill(page); await button(page, 'Taslak düzeltmesini kaydet').click(); await expect(dialog(page).getByRole('alert')).toBeVisible();
  const firstKey = writes(state)[0].key; await expect(button(page, 'Aynı düzeltmeyi yeniden dene')).toBeDisabled(); await button(page, 'Kayıtlı varyant sonucunu kontrol et').click(); await reviewPending(page); state.fault('none'); await button(page, 'Aynı düzeltmeyi yeniden dene').click(); await expect(result(page)).toBeVisible();
  expect(writes(state).map(write => write.key)).toEqual([firstKey, firstKey]); expect(state.variant.version).toBe(4); expect(state.product.version).toBe(8); await clean(state, 2, old, page);
});
for (const storage of ['claim-write', 'claim-readback', 'read-denial', 'retire'] as const) test(`storage ${storage} blocks unprotected dispatch or retains verified recovery evidence`, async ({ page }) => {
  const state = await fixture(page, { storage }); await page.goto('/'); await loaded(page); const old = await oldStorage(page); await open(page);
  if (storage === 'read-denial') { await expect(dialog(page).getByRole('alert')).toBeVisible(); await expect(button(page, 'Taslak düzeltmesini kaydet')).toBeDisabled(); }
  else { await fill(page); await button(page, 'Taslak düzeltmesini kaydet').click(); await expect(dialog(page).getByRole('alert')).toBeVisible(); }
  if (storage === 'retire') { const retained = await journal(page); await expect(result(page)).toBeVisible(); await page.reload(); await loaded(page); await recover(page).click(); await expect(result(page)).toBeVisible(); expect(await journal(page)).toBe(retained); }
  await clean(state, storage === 'retire' ? 1 : 0, old, page);
});
for (const code of ['VARIANT_CORRECTION_INELIGIBLE', 'VARIANT_CORRECTION_REVIEW_CHANGED', 'VARIANT_CORRECTION_BUSY', 'VARIANT_CORRECTION_IDENTITY_CONFLICT', 'VARIANT_CORRECTION_LIMIT_EXCEEDED', 'VARIANT_CORRECTION_UNVERIFIED']) test(`${code}: business 409 protects intent/key and requires result lookup without exposing private server text`, async ({ page }) => {
  const state = await fixture(page, { pending: true }); state.writeCode(code); await page.goto('/'); await loaded(page); const old = await oldStorage(page); await recover(page).click(); await reviewPending(page); await fill(page); await button(page, 'Aynı düzeltmeyi yeniden dene').click();
  await expect(dialog(page).getByRole('alert')).toBeVisible(); await expect(dialog(page)).not.toContainText('PRIVATE_CORRECTION_MESSAGE'); if (code === 'VARIANT_CORRECTION_INELIGIBLE') await expect(dialog(page).getByRole('alert')).toContainText('stok kullanımı, satış, yayın veya kanal bağlantısı geçmişi');
  await expect(button(page, 'Aynı düzeltmeyi yeniden dene')).toBeDisabled(); expect(JSON.parse((await journal(page))!).entries[0]).toMatchObject({ key: opaqueKey, signature, hold: 'review' }); await clean(state, 1, old, page);
});
test('idempotency conflict is sticky across F5 and current GET cannot authorize another correction', async ({ page }) => {
  const state = await fixture(page, { pending: true }); state.writeCode('IDEMPOTENCY_CONFLICT'); await page.goto('/'); await loaded(page); const old = await oldStorage(page); await recover(page).click(); await reviewPending(page); await fill(page); await button(page, 'Aynı düzeltmeyi yeniden dene').click(); await expect(dialog(page).getByRole('alert')).toBeVisible();
  await page.reload(); await loaded(page); await recover(page).click(); await expect(button(page, 'Aynı düzeltmeyi yeniden dene')).toBeDisabled(); await expect(button(page, 'Güncel varyantı yenile ve incele')).toBeDisabled(); expect(JSON.parse((await journal(page))!).entries[0]).toMatchObject({ key: opaqueKey, hold: 'conflict' }); await clean(state, 1, old, page);
});
test('foreign current variant and failed lookup retain original operation without issuing a mutation', async ({ page }) => {
  const state = await fixture(page, { pending: true }); state.readFault(); await page.goto('/'); await loaded(page); const old = await oldStorage(page); await recover(page).click(); await button(page, 'Güncel varyantı yenile ve incele').click(); await expect(dialog(page).getByRole('alert')).toBeVisible(); await expect(button(page, 'Aynı düzeltmeyi yeniden dene')).toBeDisabled();
  state.lookupStatus(500); await button(page, 'Kayıtlı varyant sonucunu kontrol et').click(); await expect(dialog(page).getByRole('alert')).toBeVisible(); await expect(dialog(page)).not.toContainText('PRIVATE_LOOKUP_MESSAGE'); expect(JSON.parse((await journal(page))!).entries[0]).toMatchObject({ key: opaqueKey, signature }); await clean(state, 0, old, page);
});
for (const transition of ['actor', 'role', 'same-actor', 'ABA'] as const) test(`late attempt 401 after ${transition} admission cannot expire new actor/selection or retire its journal`, async ({ page }) => {
  const state = await fixture(page, { pending: true }); await page.goto('/'); await loaded(page); const old = await oldStorage(page); state.holdDashboard(); await mainRefresh(page).click(); await expect.poll(() => state.dashboards.length).toBe(1); state.holdAttempt(); await recover(page).click(); await expect.poll(() => state.attempts.length).toBe(1);
  await state.releaseDashboard(0, 401); await admitted(page, state, transition === 'actor' || transition === 'ABA' ? otherId : actorId, transition === 'role' ? 'operator' : 'admin');
  if (transition === 'ABA') { state.holdDashboard(); await mainRefresh(page).click(); await expect.poll(() => state.dashboards.length).toBe(2); await state.releaseDashboard(1, 401); await admitted(page, state, actorId); }
  if (transition === 'actor') { await expect(recover(page)).toHaveCount(0); await open(page); await fill(page, { ...intent, sku: 'NEW-ACTOR-DRAFT' }); }
  else { await recover(page).click(); await reviewPending(page); await fill(page); }
  const saved = await journal(page), value = await dialog(page).locator('#variant-correction-sku').inputValue(); await state.releaseAttempt(0, 401); await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(dialog(page)).toBeVisible(); await expect(dialog(page).locator('#variant-correction-sku')).toHaveValue(value); await expect(page.locator('.app-shell')).toBeVisible(); await expect(result(page)).toHaveCount(0); expect(await journal(page)).toBe(saved); await clean(state, 0, old, page);
});
test('ACK delayed at digest validation cannot retire an old operation or affect a fresh A/B/A draft', async ({ page }) => {
  const state = await fixture(page, { pending: true }); state.commitOriginal();
  await page.addInitScript(expectedText => {
    const nativeDigest = SubtleCrypto.prototype.digest, gate: { held: boolean; used: boolean; release: () => void } = { held: false, used: false, release: () => { throw Error('No digest held'); } }; Object.defineProperty(window, '__correctionDigestGate', { value: gate });
    SubtleCrypto.prototype.digest = function (algorithm, data) {
      const promise = nativeDigest.call(this, algorithm, data), bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data as ArrayBuffer);
      if (algorithm !== 'SHA-256' || new TextDecoder().decode(bytes) !== expectedText || gate.used) return promise;
      gate.used = true; return promise.then(result => { gate.held = true; return new Promise<ArrayBuffer>(resolve => { gate.release = () => { gate.held = false; resolve(result); }; }); });
    };
  }, JSON.stringify([actorId, 'PATCH', `/variants/${variantId}/catalog-correction`, canonical(intent)]));
  await page.goto('/'); await loaded(page); const old = await oldStorage(page); state.holdDashboard(); await mainRefresh(page).click(); await expect.poll(() => state.dashboards.length).toBe(1); await recover(page).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __correctionDigestGate: { held: boolean } }).__correctionDigestGate.held)).toBe(true); expect(await journal(page)).toBe(pendingBytes);
  await state.releaseDashboard(0, 401); await admitted(page, state, otherId); state.holdDashboard(); await mainRefresh(page).click(); await expect.poll(() => state.dashboards.length).toBe(2); await state.releaseDashboard(1, 401); await admitted(page, state, actorId);
  await open(page); await fill(page, { ...intent, sku: 'NEW-A-B-A-DRAFT' }); const retained = await journal(page), notices = await page.locator('main.main-content > .notice').allTextContents();
  await page.evaluate(() => (window as unknown as { __correctionDigestGate: { release: () => void } }).__correctionDigestGate.release()); await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(dialog(page)).toBeVisible(); await expect(dialog(page).locator('#variant-correction-sku')).toHaveValue('NEW-A-B-A-DRAFT'); await expect(result(page)).toHaveCount(0); expect(await journal(page)).toBe(retained); expect(await page.locator('main.main-content > .notice').allTextContents()).toEqual(notices); await clean(state, 0, old, page);
});
test('360 dialog keyboard focus, escaped exact fields, result heading and restored opener pass strict Axe', async ({ page }, testInfo) => {
  const state = await fixture(page); await page.setViewportSize({ width: 360, height: 780 }); await page.goto('/'); await loaded(page); const old = await oldStorage(page); await open(page); await fill(page, { ...intent, sku: '<img src=x onerror=alert(1)> İpek' });
  await dialog(page).locator('#variant-correction-sku').focus(); await page.keyboard.press('Tab'); await expect(dialog(page).locator('#variant-correction-barcode')).toBeFocused(); await button(page, 'Taslak düzeltmesini kaydet').scrollIntoViewIfNeeded(); expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  await button(page, 'Taslak düzeltmesini kaydet').click(); await expect(result(page)).toBeVisible(); await expect(result(page)).toContainText('<img src=x onerror=alert(1)> İpek'); await expect(dialog(page).locator('img')).toHaveCount(0); await expect(dialog(page).getByRole('heading', { name: 'Taslak varyant işlemi doğrulandı', exact: true })).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]); await testInfo.attach('synthetic-draft-correction-360', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
  await button(page, 'Kapat').click(); await expect(dialog(page)).toHaveCount(0); await expect(page.locator(`[data-variant-correction="${variantId}"]`)).toBeFocused(); await clean(state, 1, old, page);
});
test('Escape closes the idle dialog and restores keyboard focus without changing catalog or allocating a key', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await loaded(page); const old = await oldStorage(page); await open(page); await page.keyboard.press('Escape'); await expect(dialog(page)).toHaveCount(0); await expect(page.locator(`[data-variant-correction="${variantId}"]`)).toBeFocused(); expect(await journal(page)).toBeNull(); await clean(state, 0, old, page);
});
