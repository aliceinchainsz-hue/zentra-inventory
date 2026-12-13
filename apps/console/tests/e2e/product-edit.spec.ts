import { unavailableLocalBackups } from './fixtures/local-backup-status';
import { createHash } from 'node:crypto';
import { test, expect, type Page, type Route } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

// Synthetic, fully intercepted API only. Every outward request and unknown write fails.
const apiBase = process.env.ZENTRA_REAL_API_URL || 'http://127.0.0.1:4100/api';
const consoleOrigin = `http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT || 3000}`;
const actorId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', productId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', otherId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const opaqueKey = 'CCCCCCCC-CCCC-4CCC-8CCC-CCCCCCCCCCCC', journalKey = 'zentra.console.product-edits.v1';
const oldKeys = ['zentra.console.operations.v1', 'zentra.console.prices.v1', 'zentra.console.receipts.v1'];
const asOf = '2026-10-02T08:00:00.000001Z';
const intent = { brand: 'ZN', category: 'Elbise', description: 'Original exact note', images: ['/images/kadife-1.jpg', '/images/saten-1.jpg'], name: 'İpek %_ düzenleme' };
const signature = createHash('sha256').update(JSON.stringify([actorId, 'PATCH', `/products/${productId}`, intent])).digest('hex');
const ref = { actorId, productId, key: opaqueKey, signature, hold: 'pending' };
const pendingBytes = JSON.stringify({ version: 1, entries: [ref] });
const dialog = (page: Page) => page.getByRole('dialog', { name: 'Ürün bilgilerini düzenle', exact: true });
const button = (page: Page, name: string) => dialog(page).getByRole('button', { name, exact: true });
const mainRefresh = (page: Page) => page.locator('.page-heading').getByRole('button', { name: 'Yenile', exact: true });
const recovered = (page: Page) => page.getByRole('button', { name: `Korunan ürün düzenlemesini aç: ${productId}`, exact: true });
type Intent = typeof intent;
type Seen = { path: string; method: string; actor: string; role: string; key?: string; csrf?: string; body?: Record<string, unknown> };
type Held = { route: Route; body: unknown };
type Fault = 'none' | 'actor' | 'product' | 'key' | 'intent' | 'transition';
function ack(value: Intent = intent, key = opaqueKey, actor = actorId, before = 3) { return { ok: true, actorId: actor, productId, idempotencyKey: key, intent: structuredClone(value), beforeVersion: before, afterVersion: before + 1, contentJobId: null }; }

async function fixture(page: Page, options: { pending?: boolean; storage?: 'claim-write' | 'claim-readback' | 'retire'; companyName?: string } = {}) {
  const actor = { id: actorId, role: 'admin', active: true, name: 'Synthetic metadata staff', email: 'metadata@example.invalid' };
  const product = { id: productId, name: 'Metadata fixture product', description: 'Current metadata', brand: 'ZN', category: 'Elbise', modelCode: 'READ-ONLY-MODEL', images: ['/images/kadife-1.jpg'], version: 3, status: 'active', websitePublished: true, variants: [{ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', sku: 'READ-ONLY-SKU', barcode: '000001', options: { size: 'M', color: 'Siyah' }, priceCents: 10000, listPriceCents: 10000, vatRate: 10, origin: 'TR', balance: 4, reserved: 0, allocated: 0, safety: 0, available: 4, version: 1 }] };
  const seen: Seen[] = [], unexpected: string[] = [], external: string[] = [], attempts: Held[] = [], dashboards: Held[] = [];
  let nextAttemptHeld = false, nextDashboardHeld = false, lostReply = false, writeCode = '', fault: Fault = 'none', readFault = '', lookupStatus = 200, committed: ReturnType<typeof ack> | null = null;
  const apiUrl = new URL(apiBase), headers = { 'access-control-allow-origin': consoleOrigin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'Content-Type, X-CSRF-Token, Idempotency-Key', 'access-control-allow-methods': 'GET,PATCH,OPTIONS' };
  const reply = (route: Route, body: unknown, status = 200) => route.fulfill({ json: body, status, headers });
  await page.addInitScript(({ journalKey, oldKeys, pendingBytes, options }) => {
    if (options.pending && sessionStorage.getItem(journalKey) === null) sessionStorage.setItem(journalKey, pendingBytes);
    if (sessionStorage.getItem(oldKeys[0]) === null) sessionStorage.setItem(oldKeys[0], JSON.stringify({ ['a'.repeat(64)]: { key: '88888888-8888-4888-8888-888888888888' } }));
    for (const name of oldKeys.slice(1)) if (sessionStorage.getItem(name) === null) sessionStorage.setItem(name, '{}');
    const nativeSet = Storage.prototype.setItem, nativeGet = Storage.prototype.getItem;
    Storage.prototype.setItem = function (name, value) {
      if (this === sessionStorage && name === journalKey) {
        if (options.storage === 'claim-write') throw Error('synthetic claim unavailable');
        if (options.storage === 'retire' && JSON.parse(value).entries.length === 0) throw Error('synthetic retirement unavailable');
      }
      return nativeSet.call(this, name, value);
    };
    Storage.prototype.getItem = function (name) {
      const value = nativeGet.call(this, name);
      return this === sessionStorage && name === journalKey && options.storage === 'claim-readback' && value !== null ? value + ' ' : value;
    };
  }, { journalKey, oldKeys, pendingBytes, options });
  await page.route('**/*', async route => {
    if (await unavailableLocalBackups(route, apiBase, new URL(page.url()).origin)) return;
    const request = route.request(), url = new URL(request.url());
    if (url.origin === apiUrl.origin && request.method() === 'GET' && ['/images/kadife-1.jpg', '/images/saten-1.jpg'].includes(url.pathname)) return route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64'), headers });
    if (url.origin !== apiUrl.origin || !url.pathname.startsWith(apiUrl.pathname + '/')) {
      if (url.origin === consoleOrigin && ['GET', 'HEAD'].includes(request.method())) return route.continue();
      external.push(request.url()); return route.abort('blockedbyclient');
    }
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const path = url.pathname.slice(apiUrl.pathname.length), item: Seen = { path, method: request.method(), actor: actor.id, role: actor.role, key: request.headers()['idempotency-key'], csrf: request.headers()['x-csrf-token'] };
    if (request.method() !== 'GET') item.body = request.postDataJSON() as Record<string, unknown>; seen.push(item);
    if (request.method() === 'PATCH' && path === `/products/${productId}`) {
      if (writeCode) return reply(route, { message: 'PRIVATE_METADATA_MESSAGE', code: writeCode }, 409);
      const { version, ...submitted } = item.body!; const parsed = { ...submitted, ...(typeof submitted.name === 'string' ? { name: submitted.name.trim() } : {}) } as Intent;
      const response = ack(parsed, item.key!, actor.id, version as number); committed = structuredClone(response); Object.assign(product, parsed, { version: response.afterVersion });
      if (lostReply) { lostReply = false; return route.abort('failed'); }
      const value = structuredClone(response);
      if (fault === 'actor') value.actorId = otherId; if (fault === 'product') value.productId = otherId; if (fault === 'key') value.idempotencyKey = otherId;
      if (fault === 'intent') value.intent.images.reverse(); if (fault === 'transition') value.afterVersion += 1;
      return reply(route, value);
    }
    if (request.method() !== 'GET') { unexpected.push(path); return reply(route, { message: 'Unexpected synthetic mutation' }, 400); }
    if (path === '/auth/me') return reply(route, { user: actor, csrfToken: `synthetic-${actor.id}-${actor.role}` });
    if (path === '/auth/status') return reply(route, { setupRequired: false });
    if (path === '/company/profile') return reply(route, { productName: 'Zentra Inventory', company: { id: '11111111-1111-4111-8111-111111111111', slug: 'zentra-inventory', displayName: options.companyName ?? 'Zentra Inventory', accountKind: 'owner-free' } });
    if (path === `/products/${productId}/edit/attempt`) {
      const response = committed ? { state: 'committed', actorId: actor.id, productId, idempotencyKey: item.key, result: committed } : { state: 'unconfirmed', actorId: actor.id, productId, idempotencyKey: item.key };
      if (nextAttemptHeld) { nextAttemptHeld = false; attempts.push({ route, body: structuredClone(response) }); return; }
      return lookupStatus === 200 ? reply(route, response) : reply(route, { message: 'PRIVATE_LOOKUP_MESSAGE' }, lookupStatus);
    }
    if (path === `/products/${productId}`) return reply(route, readFault === 'foreign' ? { ...product, id: otherId } : readFault === 'malformed' ? { ...product, images: null } : product);
    if (path === '/dashboard') {
      const value = { products: 1, variants: 1, stockUnits: 4, availableUnits: 4, openIssues: 0, pendingJobs: 0 };
      if (nextDashboardHeld) { nextDashboardHeld = false; dashboards.push({ route, body: value }); return; } return reply(route, value);
    }
    if (path === '/products') return reply(route, { items: [product], total: 1, pageCursor: 'metadata.products.one', nextCursor: null, asOf });
    if (path === '/sync/jobs' || path === '/users') return reply(route, { items: [] });
    if (path === '/settings/status') return reply(route, { environment: 'local', payment: { mode: 'test' }, trendyol: { configured: false, writesEnabled: false } });
    if (path === '/inventory/stock') return reply(route, { items: [], total: 0, pageCursor: 'metadata.stock.one', nextCursor: null, asOf, summary: { variants: 0, unavailable: 0, suspended: 0, deficit: 0 } });
    if (path === '/orders/review') return reply(route, { items: [], total: 0, pageCursor: 'metadata.sales.one', nextCursor: null, asOf, summary: { sales: 0, statuses: [] } });
    if (['/inventory/movements', '/inventory/issues', '/audit'].includes(path)) return reply(route, { items: [], total: 0, pageCursor: 'metadata.empty.one', nextCursor: null, asOf });
    unexpected.push(path); return reply(route, { message: 'Unexpected synthetic read' }, 404);
  });
  return { actor, product, seen, unexpected, external, attempts, dashboards,
    loseReply: () => { lostReply = true; }, writeCode: (code: string) => { writeCode = code; }, fault: (value: Fault) => { fault = value; }, readFault: (value: string) => { readFault = value; }, lookupStatus: (value: number) => { lookupStatus = value; },
    holdAttempt: () => { nextAttemptHeld = true; }, holdDashboard: () => { nextDashboardHeld = true; }, clearCommit: () => { committed = null; },
    releaseAttempt: (index: number, status: number) => reply(attempts[index].route, status === 200 ? attempts[index].body : { message: 'Old synthetic unauthorized' }, status).catch(() => {}),
    releaseDashboard: (index: number, status: number) => reply(dashboards[index].route, status === 200 ? dashboards[index].body : { message: 'Synthetic expired session' }, status).catch(() => {}),
    commitOriginal: () => { committed = ack(); Object.assign(product, structuredClone(intent), { version: 4 }); },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const writes = (state: Fixture) => state.seen.filter(item => item.method !== 'GET');
async function originalStorage(page: Page) { return page.evaluate(keys => keys.map(key => sessionStorage.getItem(key)), oldKeys); }
async function journal(page: Page) { return page.evaluate(key => sessionStorage.getItem(key), journalKey); }
async function loaded(page: Page) { await expect(page.locator('.stats-grid')).toBeVisible(); await expect(mainRefresh(page)).toBeEnabled(); }
async function open(page: Page) {
  await page.getByRole('navigation', { name: 'Ana menü', exact: true }).getByRole('button', { name: 'Ürünler', exact: true }).click();
  const product = page.getByRole('button', { name: /^(Metadata fixture product|İpek %_ düzenleme)$/ }); await expect(product).toBeVisible(); if (await product.getAttribute('aria-expanded') !== 'true') await product.click();
  await page.getByRole('button', { name: 'Bilgileri düzenle', exact: true }).click(); await expect(dialog(page)).toBeVisible();
}
async function fill(page: Page, value: Intent = intent) {
  for (const [field, text] of [['name', value.name], ['description', value.description], ['brand', value.brand], ['category', value.category], ['images', value.images.join('\n')]]) await dialog(page).locator(`#product-edit-${field}`).fill(text);
}
async function reviewPending(page: Page) { await expect(button(page, 'Güncel ürün bilgilerini yenile ve incele')).toBeEnabled(); await button(page, 'Güncel ürün bilgilerini yenile ve incele').click(); await expect(button(page, 'Aynı düzenlemeyi yeniden dene')).toBeEnabled(); }
async function clean(state: Fixture, count: number, before: (string | null)[], page: Page) {
  expect(writes(state)).toHaveLength(count); expect(state.unexpected).toEqual([]); expect(state.external).toEqual([]); expect(await originalStorage(page)).toEqual(before);
  for (const write of writes(state)) { expect(write.path).toBe(`/products/${productId}`); expect(write.method).toBe('PATCH'); expect(write.key).toMatch(/^[\da-f-]{36}$/i); expect(write.csrf).toBe(`synthetic-${write.actor}-${write.role}`); }
  for (const read of state.seen.filter(item => item.method === 'GET')) { expect(read.csrf).toBeUndefined(); if (read.path.endsWith('/edit/attempt')) expect(read.key).toBeTruthy(); else expect(read.key).toBeUndefined(); }
}
async function admitted(page: Page, state: Fixture, actor: string, role = 'admin') {
  await expect(page.getByRole('button', { name: 'Giriş yap', exact: true })).toBeVisible(); await expect(dialog(page)).toHaveCount(0); state.actor.id = actor; state.actor.role = role;
  await page.getByRole('button', { name: 'Bağlantı durumunu yeniden kontrol et', exact: true }).click(); await loaded(page);
}

async function leaveEditor(page: Page, action: 'close' | 'cancel' | 'escape') {
  if (action === 'escape') await page.keyboard.press('Escape');
  else await button(page, action === 'close' ? 'Pencereyi kapat' : 'Vazgeç').click();
}

for (const variant of [{ width: 360 }, { width: 650 }, { width: 651 }, { width: 360, companyName: 'Synthetic company with a long descriptive name '.repeat(3) }]) {
  test(`company profile navigation: ${variant.width}px ${variant.companyName ? 'long' : 'normal'} identity leaves the menu reachable`, async ({ page }) => {
    const state = await fixture(page, variant); await page.setViewportSize({ width: variant.width, height: 780 }); await page.goto('/'); await loaded(page);
    const before = await originalStorage(page), profile = page.getByRole('region', { name: 'Firma profili', exact: true });
    await expect(profile).toContainText(variant.companyName ?? 'Zentra Inventory'); await expect(profile).toBeVisible();
    const profileBounds = await profile.boundingBox(), navBounds = await page.getByRole('navigation', { name: 'Ana menü', exact: true }).boundingBox();
    expect(profileBounds).not.toBeNull(); expect(navBounds).not.toBeNull(); expect(navBounds!.y).toBeGreaterThanOrEqual(profileBounds!.y + profileBounds!.height);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await open(page); await expect(dialog(page).locator('#product-edit-name')).toBeEnabled();
    await button(page, 'Pencereyi kapat').click(); await expect(dialog(page)).toHaveCount(0); await clean(state, 0, before, page);
  });
}

for (const action of ['close', 'cancel', 'escape'] as const) {
  test(`raw draft departure: declined ${action} retains every field and permits the original save`, async ({ page }) => {
    const state = await fixture(page); await page.goto('/'); await loaded(page);
    const before = await originalStorage(page), initialJournal = await journal(page);
    await open(page); await fill(page);
    const prompts: string[] = [];
    page.on('dialog', async prompt => { prompts.push(prompt.message()); await prompt.dismiss(); });
    await leaveEditor(page, action);
    await expect(dialog(page)).toBeVisible(); expect(prompts).toHaveLength(1);
    for (const [field, value] of Object.entries(intent)) await expect(dialog(page).locator(`#product-edit-${field}`)).toHaveValue(Array.isArray(value) ? value.join('\n') : value);
    expect(await journal(page)).toBe(initialJournal); await clean(state, 0, before, page);
    await button(page, 'Değişiklikleri kaydet').click(); await expect(dialog(page).locator('.product-edit-result')).toBeVisible();
    expect(writes(state)[0].body).toEqual({ ...intent, version: 3 });
    await button(page, 'Pencereyi kapat').click(); await expect(dialog(page)).toHaveCount(0);
    expect(prompts).toHaveLength(1); await clean(state, 1, before, page);
  });
  test(`raw draft departure: accepted ${action} discards only local inputs and reopening starts clean`, async ({ page }) => {
    const state = await fixture(page); await page.goto('/'); await loaded(page);
    const before = await originalStorage(page), initialJournal = await journal(page); await open(page); await fill(page);
    let prompts = 0; page.on('dialog', async prompt => { ++prompts; await prompt.accept(); });
    await leaveEditor(page, action); await expect(dialog(page)).toHaveCount(0); expect(prompts).toBe(1);
    expect(await journal(page)).toBe(initialJournal); await open(page);
    await expect(dialog(page).locator('#product-edit-name')).toHaveValue('Metadata fixture product');
    await leaveEditor(page, action); await expect(dialog(page)).toHaveCount(0); expect(prompts).toBe(1);
    await clean(state, 0, before, page);
  });
}
test('raw draft departure: whitespace in each raw field is dirty and exact reversion is clean', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await loaded(page); const before = await originalStorage(page); await open(page);
  let prompts = 0; page.on('dialog', async prompt => { ++prompts; await prompt.dismiss(); });
  for (const field of ['name', 'description', 'brand', 'category', 'images'] as const) {
    const input = dialog(page).locator(`#product-edit-${field}`), initial = field === 'images' ? state.product.images.join('\n') : state.product[field];
    // A visible dialog can precede its opening-reference effect. Readiness and
    // the known fixture value must be established before testing exact reversion.
    await expect(input).toBeEditable(); await expect(input).toHaveValue(initial);
    await input.fill(initial + ' '); await expect(input).toHaveValue(initial + ' ');
    const previousPrompts = prompts; await leaveEditor(page, 'close'); await expect(dialog(page)).toBeVisible(); expect(prompts).toBe(previousPrompts + 1);
    await input.fill(initial); await expect(input).toHaveValue(initial);
  }
  expect(prompts).toBe(5); await leaveEditor(page, 'escape'); await expect(dialog(page)).toHaveCount(0); expect(prompts).toBe(5);
  await clean(state, 0, before, page);
});
test('raw draft departure: refreshing the reference does not acknowledge or replace local edits', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await loaded(page); const before = await originalStorage(page); await open(page); await fill(page);
  state.product.version = 9; state.product.name = 'Later catalog reference';
  await button(page, 'Güncel ürün bilgilerini yenile').click(); await expect(dialog(page).getByRole('status')).toContainText('Girilen alanlar değiştirilmedi');
  let prompts = 0; page.on('dialog', async prompt => { ++prompts; await prompt.dismiss(); });
  await leaveEditor(page, 'escape'); await expect(dialog(page)).toBeVisible(); expect(prompts).toBe(1);
  await expect(dialog(page).locator('#product-edit-name')).toHaveValue(intent.name); await clean(state, 0, before, page);
});
test('raw draft departure: uncertain recovery can discard raw inputs without retiring its original operation', async ({ page }) => {
  const state = await fixture(page, { pending: true }); await page.goto('/'); await loaded(page);
  const before = await originalStorage(page); await recovered(page).click(); await reviewPending(page); await fill(page);
  const retained = await journal(page); let prompts = 0;
  page.on('dialog', async prompt => { ++prompts; if (prompts === 1) await prompt.dismiss(); else await prompt.accept(); });
  await leaveEditor(page, 'escape'); await expect(dialog(page)).toBeVisible(); expect(prompts).toBe(1); expect(await journal(page)).toBe(retained);
  await button(page, 'Pencereyi kapat').click(); await expect(dialog(page)).toHaveCount(0); expect(prompts).toBe(2); expect(await journal(page)).toBe(retained);
  await recovered(page).click(); await expect(button(page, 'Güncel ürün bilgilerini yenile ve incele')).toBeEnabled();
  await expect(dialog(page).locator('#product-edit-name')).toHaveValue(''); expect(JSON.parse((await journal(page))!).entries[0].key).toBe(opaqueKey);
  await clean(state, 0, before, page);
});
test('raw draft departure: an owned session expiry closes dirty inputs without a discard prompt', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await loaded(page); const before = await originalStorage(page);
  state.holdDashboard(); await mainRefresh(page).click(); await expect.poll(() => state.dashboards.length).toBe(1);
  await open(page); await fill(page); let prompts = 0; page.on('dialog', async prompt => { ++prompts; await prompt.dismiss(); });
  await state.releaseDashboard(0, 401); await expect(page.getByRole('button', { name: 'Giriş yap', exact: true })).toBeVisible();
  await expect(dialog(page)).toHaveCount(0); expect(prompts).toBe(0); await clean(state, 0, before, page);
});
test('raw draft departure: declining close during a held result read keeps its owner and accepts the original result', async ({ page }) => {
  const state = await fixture(page, { pending: true }); await page.goto('/'); await loaded(page); const before = await originalStorage(page);
  await recovered(page).click(); await reviewPending(page); await fill(page); state.commitOriginal(); state.holdAttempt();
  await button(page, 'Kayıtlı düzenleme sonucunu kontrol et').click(); await expect.poll(() => state.attempts.length).toBe(1);
  let prompts = 0; page.on('dialog', async prompt => { ++prompts; await prompt.dismiss(); });
  await leaveEditor(page, 'escape'); await expect(dialog(page)).toBeVisible(); expect(prompts).toBe(1);
  await state.releaseAttempt(0, 200); await expect(dialog(page).locator('.product-edit-result')).toBeVisible();
  await expect.poll(async () => JSON.parse((await journal(page))!).entries).toEqual([]);
  await button(page, 'Pencereyi kapat').click(); await expect(dialog(page)).toHaveCount(0); expect(prompts).toBe(1);
  await clean(state, 0, before, page);
});

for (const role of ['admin', 'operator']) test(`${role}: exact immutable metadata ACK confirms submitted fields and preserves identities/journals`, async ({ page }) => {
  const state = await fixture(page); state.actor.role = role; await page.goto('/'); await loaded(page); const before = await originalStorage(page); await open(page); await expect(dialog(page).locator('#product-edit-model-code')).toHaveAttribute('readonly', ''); await fill(page);
  await button(page, 'Değişiklikleri kaydet').click(); await expect(dialog(page).locator('.product-edit-result')).toBeVisible(); await expect(dialog(page)).toContainText('İpek %_ düzenleme');
  expect(writes(state)[0].body).toEqual({ ...intent, version: 3 }); expect(state.product.modelCode).toBe('READ-ONLY-MODEL'); expect(state.product.variants[0].sku).toBe('READ-ONLY-SKU'); expect(state.product.variants[0].priceCents).toBe(10000);
  await expect.poll(async () => JSON.parse((await journal(page))!).entries).toEqual([]); await clean(state, 1, before, page);
});

test('lost committed ACK survives F5 using GET-only original snapshot, exact opaque key and no current-GET authority', async ({ page }) => {
  const state = await fixture(page, { pending: true }); await page.goto('/'); await loaded(page); const before = await originalStorage(page); await recovered(page).click(); await reviewPending(page); await fill(page); state.loseReply(); await button(page, 'Aynı düzenlemeyi yeniden dene').click(); await expect.poll(() => writes(state).length).toBe(1); await expect(dialog(page).getByRole('alert')).toBeVisible();
  expect(writes(state)[0].key).toBe(opaqueKey); expect(await journal(page)).not.toBeNull(); state.product.version = 12; state.product.name = 'Later unrelated current metadata'; await page.reload(); await loaded(page); await recovered(page).click(); await expect(dialog(page).locator('.product-edit-result')).toBeVisible();
  await expect(dialog(page)).toContainText('İpek %_ düzenleme'); await expect(dialog(page)).not.toContainText('Later unrelated current metadata'); await expect(dialog(page)).not.toContainText(opaqueKey); await expect.poll(async () => JSON.parse((await journal(page))!).entries).toEqual([]);
  expect(state.seen.filter(item => item.path.endsWith('/edit/attempt')).every(item => item.key === opaqueKey)).toBe(true); await clean(state, 1, before, page);
});

test('F5 unconfirmed/current metadata match keeps reference; changed intent blocks, fresh identical review retries same key', async ({ page }) => {
  const state = await fixture(page, { pending: true }); Object.assign(state.product, structuredClone(intent), { version: 9 }); await page.goto('/'); await loaded(page); const before = await originalStorage(page); await recovered(page).click(); await expect(button(page, 'Güncel ürün bilgilerini yenile ve incele')).toBeEnabled();
  await expect(dialog(page).locator('#product-edit-name')).toHaveValue(''); expect(writes(state)).toHaveLength(0); expect(JSON.parse((await journal(page))!).entries[0].key).toBe(opaqueKey); await reviewPending(page); await expect(dialog(page).locator('#product-edit-name')).toHaveValue(''); await fill(page, { ...intent, description: 'DIFFERENT-NIET' });
  const retained = await journal(page); await expect(button(page, 'Aynı düzenlemeyi yeniden dene')).toBeEnabled(); await button(page, 'Aynı düzenlemeyi yeniden dene').click(); await expect(dialog(page).getByRole('alert')).toContainText('aynı değil'); expect(writes(state)).toHaveLength(0); expect(await journal(page)).toBe(retained); await fill(page); await expect(button(page, 'Aynı düzenlemeyi yeniden dene')).toBeEnabled(); await button(page, 'Aynı düzenlemeyi yeniden dene').click(); await expect(dialog(page).locator('.product-edit-result')).toBeVisible();
  expect(writes(state)[0].key).toBe(opaqueKey); expect(writes(state)[0].body).toEqual({ ...intent, version: 9 }); await clean(state, 1, before, page);
});

for (const fault of ['actor', 'product', 'key', 'intent', 'transition'] as const) test(`foreign/malformed ${fault} ACK retains key and never claims success`, async ({ page }) => {
  const state = await fixture(page); state.fault(fault); await page.goto('/'); await loaded(page); const before = await originalStorage(page); await open(page); await fill(page); await button(page, 'Değişiklikleri kaydet').click();
  await expect(dialog(page).getByRole('alert')).toBeVisible(); await expect(dialog(page).locator('.product-edit-result')).toHaveCount(0); await expect(page.getByText('Ürün bilgileri güncellendi.', { exact: true })).toHaveCount(0);
  const saved = JSON.parse((await journal(page))!).entries[0]; expect(saved.key).toBe(writes(state)[0].key); expect(saved.signature).toBe(signature); expect(saved.actorId).toBe(actorId); expect(saved.productId).toBe(productId); await clean(state, 1, before, page);
});

for (const phase of ['claim-write', 'claim-readback', 'retire'] as const) test(`storage ${phase}: dispatch or retirement fails closed and F5 never invents a fresh key`, async ({ page }) => {
  const state = await fixture(page, { storage: phase }); await page.goto('/'); await loaded(page); const before = await originalStorage(page); await open(page); await fill(page); await button(page, 'Değişiklikleri kaydet').click(); await expect(dialog(page).getByRole('alert')).toBeVisible();
  const count = phase === 'retire' ? 1 : 0; expect(writes(state)).toHaveLength(count); const old = await journal(page);
  if (phase !== 'claim-write') expect(JSON.parse(old!).entries[0].signature).toBe(signature);
  if (phase === 'retire') { await expect(dialog(page).locator('.product-edit-result')).toBeVisible(); await page.reload(); await loaded(page); await recovered(page).click(); await expect(button(page, 'Korunan kaydı tekrar doğrula')).toBeVisible(); expect(await journal(page)).toBe(old); expect(state.seen.filter(item => item.path.endsWith('/edit/attempt')).every(item => item.key === writes(state)[0].key)).toBe(true); }
  await clean(state, count, before, page);
});

for (const code of ['PRODUCT_EDIT_REVIEW_CHANGED', 'PRODUCT_EDIT_LIMIT_EXCEEDED']) test(`${code} keeps original exact reference and requires explicit review without auto POST`, async ({ page }) => {
  const state = await fixture(page, { pending: true }); state.writeCode(code); await page.goto('/'); await loaded(page); const before = await originalStorage(page); await recovered(page).click(); await reviewPending(page); await fill(page); await button(page, 'Aynı düzenlemeyi yeniden dene').click(); await expect(dialog(page).getByRole('alert')).toBeVisible();
  expect(JSON.parse((await journal(page))!).entries[0].key).toBe(opaqueKey); await expect(button(page, 'Aynı düzenlemeyi yeniden dene')).toBeDisabled(); await expect(dialog(page)).not.toContainText('PRIVATE_METADATA_MESSAGE'); await clean(state, 1, before, page);
});
test('idempotency conflict remains sticky through F5 and neither fresh review nor current metadata releases its key', async ({ page }) => {
  const state = await fixture(page, { pending: true }); state.writeCode('IDEMPOTENCY_CONFLICT'); await page.goto('/'); await loaded(page); const before = await originalStorage(page); await recovered(page).click(); await reviewPending(page); await fill(page); await button(page, 'Aynı düzenlemeyi yeniden dene').click(); await expect(dialog(page).getByRole('alert')).toBeVisible();
  expect(JSON.parse((await journal(page))!).entries[0]).toMatchObject({ key: opaqueKey, hold: 'conflict' }); await page.reload(); await loaded(page); await recovered(page).click(); await expect(button(page, 'Aynı düzenlemeyi yeniden dene')).toBeDisabled(); expect(JSON.parse((await journal(page))!).entries[0].hold).toBe('conflict'); await clean(state, 1, before, page);
});
for (const fault of ['foreign', 'malformed']) test(`current product GET ${fault} cannot authorize uncertain metadata retry`, async ({ page }) => {
  const state = await fixture(page, { pending: true }); state.readFault(fault); await page.goto('/'); await loaded(page); const before = await originalStorage(page); await recovered(page).click(); await button(page, 'Güncel ürün bilgilerini yenile ve incele').click(); await expect(dialog(page).getByRole('alert')).toBeVisible(); await expect(button(page, 'Aynı düzenlemeyi yeniden dene')).toBeDisabled(); await expect(dialog(page).locator('#product-edit-name')).toHaveValue(''); expect(JSON.parse((await journal(page))!)).toEqual({ version: 1, entries: [{ ...ref, hold: 'review' }] }); await clean(state, 0, before, page);
});

test('failed lookup retains original reference and local error without disclosing server body', async ({ page }) => {
  const state = await fixture(page, { pending: true }); state.lookupStatus(500); await page.goto('/'); await loaded(page); const before = await originalStorage(page); await recovered(page).click(); await expect(dialog(page).getByRole('alert')).toBeVisible(); await expect(dialog(page)).not.toContainText('PRIVATE_LOOKUP_MESSAGE'); await expect(button(page, 'Aynı düzenlemeyi yeniden dene')).toBeDisabled(); expect(JSON.parse((await journal(page))!)).toEqual({ version: 1, entries: [{ ...ref, hold: 'review' }] }); await clean(state, 0, before, page);
});

for (const transition of ['actor', 'role', 'same-actor', 'ABA'] as const) test(`late attempt 401 after ${transition} admission cannot expire/close new selection or retire an original journal`, async ({ page }) => {
  const state = await fixture(page, { pending: true }); await page.goto('/'); await loaded(page); const before = await originalStorage(page); state.holdDashboard(); await mainRefresh(page).click(); await expect.poll(() => state.dashboards.length).toBe(1); state.holdAttempt(); await recovered(page).click(); await expect.poll(() => state.attempts.length).toBe(1);
  await state.releaseDashboard(0, 401); await admitted(page, state, transition === 'actor' || transition === 'ABA' ? otherId : actorId, transition === 'role' ? 'operator' : 'admin');
  if (transition === 'ABA') { state.holdDashboard(); await mainRefresh(page).click(); await expect.poll(() => state.dashboards.length).toBe(2); await state.releaseDashboard(1, 401); await admitted(page, state, actorId); expect(state.seen.filter(item => item.path === '/auth/me').map(item => item.actor)).toEqual([actorId, otherId, actorId]); }
  if (transition === 'actor') { await expect(recovered(page)).toHaveCount(0); await open(page); await fill(page, { ...intent, name: 'NEW-ACTOR-DRAFT' }); }
  else { await recovered(page).click(); await reviewPending(page); await fill(page); }
  const saved = await journal(page); const name = await dialog(page).locator('#product-edit-name').inputValue(); await state.releaseAttempt(0, 401);
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(dialog(page)).toBeVisible(); await expect(dialog(page).locator('#product-edit-name')).toHaveValue(name); await expect(page.locator('.app-shell')).toBeVisible(); expect(await journal(page)).toBe(saved); await expect(dialog(page).locator('.product-edit-result')).toHaveCount(0); await clean(state, 0, before, page);
});

test('a delivered original ACK held only during SHA validation cannot retire its ref or affect a fresh A/B/A product draft', async ({ page }) => {
  const state = await fixture(page, { pending: true }); state.commitOriginal();
  await page.addInitScript(expectedText => {
    const nativeDigest = SubtleCrypto.prototype.digest;
    const gate: { held: boolean; used: boolean; release: () => void } = { held: false, used: false, release: () => { throw Error('No metadata digest is held'); } };
    Object.defineProperty(window, '__metadataDigestGate', { value: gate });
    SubtleCrypto.prototype.digest = function (algorithm, data) {
      const promise = nativeDigest.call(this, algorithm, data);
      const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data as ArrayBuffer);
      const match = algorithm === 'SHA-256' && new TextDecoder().decode(bytes) === expectedText;
      if (!match || gate.used) return promise;
      gate.used = true;
      return promise.then(result => {
        gate.held = true;
        return new Promise<ArrayBuffer>(resolve => { gate.release = () => { if (!gate.held) throw Error('Metadata digest already released'); gate.held = false; resolve(result); }; });
      });
    };
  }, JSON.stringify([actorId, 'PATCH', `/products/${productId}`, intent]));
  await page.goto('/'); await loaded(page); const before = await originalStorage(page); state.holdDashboard(); await mainRefresh(page).click(); await expect.poll(() => state.dashboards.length).toBe(1); await recovered(page).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __metadataDigestGate: { held: boolean } }).__metadataDigestGate.held)).toBe(true);
  expect(state.seen.filter(item => item.path.endsWith('/edit/attempt'))).toHaveLength(1); expect(await journal(page)).toBe(pendingBytes);
  await state.releaseDashboard(0, 401); await admitted(page, state, otherId); state.holdDashboard(); await mainRefresh(page).click(); await expect.poll(() => state.dashboards.length).toBe(2); await state.releaseDashboard(1, 401); await admitted(page, state, actorId);
  expect(state.seen.filter(item => item.path === '/auth/me').map(item => item.actor)).toEqual([actorId, otherId, actorId]); await open(page); await fill(page, { ...intent, name: 'NEW-ASYNC-DRAFT' });
  const notices = await page.locator('main.main-content > .notice').allTextContents();
  await page.evaluate(() => (window as unknown as { __metadataDigestGate: { release: () => void } }).__metadataDigestGate.release());
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(dialog(page).locator('#product-edit-name')).toHaveValue('NEW-ASYNC-DRAFT'); await expect(dialog(page)).toBeVisible(); await expect(page.locator('.app-shell')).toBeVisible(); await expect(dialog(page).locator('.product-edit-result')).toHaveCount(0);
  expect(await journal(page)).toBe(pendingBytes); expect(await page.locator('main.main-content > .notice').allTextContents()).toEqual(notices); expect(state.seen.filter(item => item.path.endsWith('/edit/attempt'))).toHaveLength(1); await clean(state, 0, before, page);
});

test('360 metadata review/result supports keyboard focus, escaped fields and strict Axe without identity writes', async ({ page }, testInfo) => {
  const state = await fixture(page); await page.setViewportSize({ width: 360, height: 780 }); await page.goto('/'); await loaded(page); const before = await originalStorage(page); await open(page); await fill(page, { ...intent, description: '<img src=x onerror=alert(1)> 原文' });
  await dialog(page).locator('#product-edit-name').focus(); await expect(dialog(page).locator('#product-edit-name')).toBeFocused(); await page.keyboard.press('Tab'); await expect(dialog(page).locator('#product-edit-brand')).toBeFocused();
  await button(page, 'Değişiklikleri kaydet').scrollIntoViewIfNeeded();
  await expect.poll(async () => dialog(page).evaluate(node => node.scrollTop)).toBeGreaterThan(0);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]); await button(page, 'Değişiklikleri kaydet').click(); await expect(dialog(page).locator('.product-edit-result')).toBeVisible(); await expect(dialog(page)).toContainText('<img src=x onerror=alert(1)> 原文'); await expect(dialog(page).locator('img')).toHaveCount(0);
  await expect(dialog(page).getByRole('heading', { name: 'Kaydedilen alanlar', exact: true })).toBeFocused();
  await expect.poll(async () => dialog(page).evaluate(node => {
    const header = node.querySelector<HTMLElement>('.modal-top')!.getBoundingClientRect(), modal = node.getBoundingClientRect();
    const top = modal.top + node.clientTop, left = modal.left + node.clientLeft;
    return { scrollTop: node.scrollTop, headerInsideDialog: header.top >= top && header.bottom <= top + node.clientHeight && header.left >= left && header.right <= left + node.clientWidth, headerInsideViewport: header.top >= 0 && header.bottom <= innerHeight && header.left >= 0 && header.right <= innerWidth };
  })).toEqual({ scrollTop: 0, headerInsideDialog: true, headerInsideViewport: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  await testInfo.attach('synthetic-metadata-result-360', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' }); await button(page, 'Kapat').click(); await expect(dialog(page)).toHaveCount(0); await expect(page.getByRole('button', { name: 'Bilgileri düzenle', exact: true })).toBeFocused(); await clean(state, 1, before, page);
});
