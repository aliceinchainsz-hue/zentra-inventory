import { unavailableLocalBackups } from './fixtures/local-backup-status';
import { test, expect, type Page, type Route } from '@playwright/test';

// Synthetic HTTP only: unexpected requests and external origins fail closed.
const apiBase = process.env.ZENTRA_REAL_API_URL || 'http://127.0.0.1:4100/api';
const origin = `http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT || 3000}`;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const journal = 'zentra.console.operations.v1';
type Kind = 'adjust' | 'allocate' | 'safety' | 'mapping';
type Action = 'close' | 'cancel' | 'escape';
const titles = { adjust: 'Stok düzeltmesi', allocate: 'Trendyol kapasitesi ayır', safety: 'Güvenlik payını düzenle', mapping: 'Trendyol ürün özellikleri' };
const modal = (page: Page, kind: Kind) => page.getByRole('dialog', { name: titles[kind], exact: true });
const entry = (key: string, payload: unknown) => ({ key, payload, refreshedAt: '2026-10-11T00:00:00.000Z' });
const taxonomy = [
  entry('categories', { categories: [{ id: 2, name: 'Synthetic dress', subCategories: [] }, { id: 3, name: 'Synthetic shirt', subCategories: [] }] }),
  entry('brands:0', { brands: [{ id: 5, name: 'Synthetic ZN' }, { id: 6, name: 'Synthetic brand' }] }),
  entry('attributes:2', { categoryAttributes: [
    { attribute: { id: 10, name: 'Synthetic size' }, required: false, allowCustom: false, allowMultipleAttributeValues: false },
    { attribute: { id: 20, name: 'Synthetic material' }, required: false, allowCustom: false, allowMultipleAttributeValues: true },
    { attribute: { id: 30, name: 'Synthetic custom' }, required: false, allowCustom: true, allowMultipleAttributeValues: false },
    { attribute: { id: 40, name: 'Synthetic choice' }, required: false, allowCustom: true, allowMultipleAttributeValues: false },
  ] }),
  entry('attributes:3', { categoryAttributes: [] }),
  entry('values:2:10:0', { content: [{ attributeValueId: 100, attributeValue: 'M' }], page: 0, totalPages: 1 }),
  entry('values:2:20:0', { content: [{ attributeValueId: 200, attributeValue: 'Synthetic cotton' }, { attributeValueId: 201, attributeValue: 'Synthetic linen' }], page: 0, totalPages: 1 }),
  entry('values:2:40:0', { content: [{ attributeValueId: 400, attributeValue: 'Synthetic choice value' }], page: 0, totalPages: 1 }),
];

async function fixture(page: Page, options: { holdWrite?: boolean; uncertain?: boolean; holdRead?: boolean; existingAttributes?: boolean } = {}) {
  const writes: { path: string; key: string; body: unknown }[] = [], blocked: string[] = [], errors: string[] = [], held: { route: Route; body: unknown }[] = [], heldReads: Route[] = [];
  let taxonomyReads = 0, mappingReads = 0, currentTaxonomy = taxonomy;
  const variant = { id: id(2), sku: 'SYN-LEAVE', barcode: '000Synthetic', options: {}, priceCents: 10000, listPriceCents: 10000, vatRate: 10, origin: 'TR', balance: 20, reserved: 0, allocated: 8, safety: 0, available: 12, version: 2 };
  const product = { id: id(1), name: 'Synthetic leave product', description: 'Synthetic only', brand: 'ZN', category: 'Elbise', modelCode: 'SYN', status: 'active', websitePublished: false, images: [], version: 3, variants: [variant] };
  const mapping = { mapping: { categoryId: 2, brandId: 5, attributes: options.existingAttributes ? [{ attributeId: 20, attributeValueIds: [200, 201] }] : [], dimensionalWeight: 1 }, externalIds: {}, observedState: 'not_connected' };
  const list = (items: unknown[]) => ({ items, total: items.length, pageCursor: 'synthetic.one', nextCursor: null, asOf: '2026-10-11T00:00:00.000001Z' });
  const headers = { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'Content-Type, X-CSRF-Token, Idempotency-Key', 'access-control-allow-methods': 'GET,POST,PATCH,OPTIONS' };
  const reply = (route: Route, body: unknown, status = 200) => route.fulfill({ status, json: body, headers });
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(key => { if (!sessionStorage.getItem(key)) sessionStorage.setItem(key, JSON.stringify({ ['a'.repeat(64)]: { key: '00000000-0000-4000-8000-000000000090' } })); }, journal);
  await page.route('**/*', async route => {
    if (await unavailableLocalBackups(route, apiBase, new URL(page.url()).origin)) return;
    const request = route.request(), url = new URL(request.url()), method = request.method();
    if (url.origin === origin && ['GET', 'HEAD'].includes(method)) return route.continue();
    if (url.origin !== new URL(apiBase).origin || !url.pathname.startsWith('/api/')) { blocked.push(method + ' ' + url.pathname); return route.abort(); }
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const path = url.pathname.slice(4);
    if ((method === 'POST' && ['adjust', 'allocate', 'safety'].some(kind => path === `/inventory/${variant.id}/${kind}`)) || (method === 'PATCH' && path === `/variants/${variant.id}/trendyol-mapping`)) {
      const body = request.postDataJSON(); writes.push({ path, key: request.headers()['idempotency-key'], body });
      const result = path.endsWith('/adjust') ? { ok: true, balance: 20 + body.delta } : path.endsWith('/allocate') ? { ok: true, state: 'reconciliation_required', allocated: 8 } : path.endsWith('/safety') ? { ok: true, safety: body.quantity } : { ok: true };
      if (options.holdWrite) { held.push({ route, body: result }); return; }
      return reply(route, options.uncertain ? { message: 'Synthetic uncertain reply' } : result, options.uncertain ? 503 : 200);
    }
    if (method !== 'GET') { blocked.push(method + ' ' + path); return route.abort(); }
    if (path === '/auth/me') return reply(route, { user: { id: id(9), name: 'Synthetic staff', email: 'staff@synthetic.invalid', role: 'admin', active: true }, csrfToken: 'synthetic-only' });
    if (path === '/auth/status') return reply(route, { setupRequired: false });
    if (path === '/company/profile') return reply(route, { productName: 'Zentra Inventory', company: { id: '11111111-1111-4111-8111-111111111111', slug: 'default-company', displayName: 'Default Company', accountKind: 'owner-free' } });
    if (path === '/dashboard') return reply(route, { products: 1, variants: 1, stockUnits: 20, availableUnits: 12, openIssues: 0, pendingJobs: 0 });
    if (path === '/settings/status') return reply(route, { environment: 'local', payment: { mode: 'test' }, trendyol: { configured: false, writesEnabled: false } });
    if (path === '/products') return reply(route, list([product]));
    if (path === '/sync/taxonomy') { ++taxonomyReads; return reply(route, { items: currentTaxonomy }); }
    if (path === `/variants/${variant.id}/trendyol-mapping`) { ++mappingReads; if (options.holdRead && mappingReads === 1) { heldReads.push(route); return; } return reply(route, mapping); }
    if (path === '/inventory/stock') return reply(route, { ...list([]), summary: { variants: 0, unavailable: 0, suspended: 0, deficit: 0 } });
    if (path === '/orders/review') return reply(route, { ...list([]), summary: { sales: 0, statuses: [] } });
    if (['/inventory/movements', '/inventory/issues', '/audit'].includes(path)) return reply(route, list([]));
    if (['/sync/jobs', '/users'].includes(path)) return reply(route, { items: [] });
    blocked.push(method + ' ' + path); return route.abort();
  });
  await page.goto('/'); await expect(page.locator('.stats-grid')).toBeVisible();
  return { writes, blocked, errors, held, heldReads, mapping, reply, taxonomyReads: () => taxonomyReads, mappingReads: () => mappingReads, changeDictionaries: () => { currentTaxonomy = taxonomy.map(item => ({ ...item, refreshedAt: '2026-10-11T01:00:00.000Z' })); } };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function open(page: Page, kind: Kind) {
  const nav = page.getByRole('navigation', { name: 'Ana menü', exact: true });
  await nav.getByRole('button', { name: kind === 'mapping' ? 'Ürünler' : 'Stok & hareketler', exact: true }).click();
  if (kind === 'mapping') {
    const product = page.getByRole('button', { name: 'Synthetic leave product', exact: true });
    if (await product.getAttribute('aria-expanded') !== 'true') await product.click();
  }
  await page.getByRole('button', { name: kind === 'mapping' ? 'Trendyol eşlemesi' : kind === 'adjust' ? 'Düzelt' : kind === 'safety' ? 'Güvenlik payı' : 'Tahsis', exact: true }).click();
  await expect(modal(page, kind)).toBeVisible();
}
async function raw(page: Page, kind: Kind) { return modal(page, kind).locator('input,textarea,select').evaluateAll(controls => controls.map(control => [(control as HTMLInputElement).value, (control as HTMLInputElement).checked ?? null])); }
async function storage(page: Page) { return page.evaluate(key => sessionStorage.getItem(key), journal); }
async function leave(page: Page, kind: Kind, action: Action) {
  if (action === 'escape') await page.keyboard.press('Escape');
  else await modal(page, kind).getByRole('button', { name: action === 'cancel' ? 'Vazgeç' : kind === 'mapping' ? 'Eşleme penceresini kapat' : 'Pencereyi kapat', exact: true }).click();
}
async function fill(page: Page, kind: Kind) {
  if (kind === 'mapping') { await expect(modal(page, kind).getByRole('button', { name: 'Eşlemeyi kaydet', exact: true })).toBeEnabled(); await modal(page, kind).getByRole('textbox', { name: /^Desi(?:\s|$)/ }).fill(' 1,00 '); }
  else { await modal(page, kind).locator('[name=quantity]').fill(' 03 '); await modal(page, kind).getByLabel('İşlem nedeni *', { exact: true }).fill(' Synthetic count '); }
}
function clean(state: Fixture, writes = 0) { expect(state.writes).toHaveLength(writes); expect(state.blocked).toEqual([]); expect(state.errors).toEqual([]); }

for (const kind of ['adjust', 'allocate', 'safety', 'mapping'] as const) for (const action of ['close', 'cancel', 'escape'] as const) test(`raw-close/${kind}/${action}: dismiss retains exact fields, explicit discard alone closes`, async ({ page }) => {
  const state = await fixture(page); await open(page, kind); await fill(page, kind); const before = await raw(page, kind), stored = await storage(page); let prompts = 0, accept = false;
  page.on('dialog', async prompt => { expect(prompt.type()).toBe('confirm'); ++prompts; if (accept) await prompt.accept(); else await prompt.dismiss(); });
  await leave(page, kind, action); expect(prompts).toBe(1); await expect(modal(page, kind)).toBeVisible(); expect(await raw(page, kind)).toEqual(before); expect(await storage(page)).toBe(stored); clean(state);
  accept = true; await leave(page, kind, action); await expect(modal(page, kind)).toHaveCount(0); expect(prompts).toBe(2); await open(page, kind);
  if (kind === 'mapping') await expect(modal(page, kind).getByRole('textbox', { name: /^Desi(?:\s|$)/ })).toHaveValue('1'); else await expect(modal(page, kind).locator('[name=reason]')).toHaveValue('');
  expect(await storage(page)).toBe(stored); clean(state);
});

for (const kind of ['adjust', 'allocate', 'safety'] as const) test(`raw-fields/${kind}: whitespace-only changes are protected and exact restoration closes cleanly`, async ({ page }) => {
  const state = await fixture(page); await open(page, kind); let prompts = 0; page.on('dialog', async prompt => { ++prompts; await prompt.dismiss(); });
  for (const name of ['quantity', 'reason']) { const field = modal(page, kind).locator(`[name=${name}]`), value = await field.inputValue(); await field.fill(value + ' '); await leave(page, kind, 'close'); expect(prompts).toBe(name === 'quantity' ? 1 : 2); await expect(field).toHaveValue(value + ' '); await field.fill(value); }
  await leave(page, kind, 'escape'); await expect(modal(page, kind)).toHaveCount(0); expect(prompts).toBe(2); clean(state);
});

for (const kind of ['adjust', 'mapping'] as const) test(`raw-pending/${kind}: close is blocked during dispatch; uncertain reply retains raw draft and journal through explicit close`, async ({ page }) => {
  const state = await fixture(page, { holdWrite: true }); await open(page, kind); await fill(page, kind); const before = await raw(page, kind); let prompts = 0, accept = false;
  page.on('dialog', async prompt => { ++prompts; if (accept) await prompt.accept(); else await prompt.dismiss(); });
  const save = modal(page, kind).getByRole('button', { name: kind === 'mapping' ? 'Eşlemeyi kaydet' : 'Kaydet', exact: true });
  await save.dblclick(); await expect.poll(() => state.held.length).toBe(1); const pending = await storage(page); await expect(modal(page, kind).getByRole('button', { name: 'Vazgeç', exact: true })).toBeDisabled();
  await leave(page, kind, 'escape'); await expect(modal(page, kind)).toBeVisible(); expect(prompts).toBe(0); clean(state, 1);
  await state.reply(state.held[0].route, { message: 'Synthetic uncertain reply' }, 503); await expect(modal(page, kind).getByRole('alert')).toContainText('Synthetic uncertain reply');
  await leave(page, kind, 'cancel'); expect(prompts).toBe(1); expect(await raw(page, kind)).toEqual(before); expect(await storage(page)).toBe(pending);
  accept = true; await leave(page, kind, 'close'); await expect(modal(page, kind)).toHaveCount(0); await open(page, kind); expect(await storage(page)).toBe(pending); clean(state, 1);
});

for (const kind of ['adjust', 'allocate', 'safety'] as const) test(`raw-flight/${kind}: fields cannot replace the submitted draft while a successful reply is held`, async ({ page }) => {
  const state = await fixture(page, { holdWrite: true }); await open(page, kind); await fill(page, kind); let prompts = 0;
  page.on('dialog', async prompt => { ++prompts; await prompt.dismiss(); });
  await modal(page, kind).getByRole('button', { name: 'Kaydet', exact: true }).click(); await expect.poll(() => state.held.length).toBe(1);
  const quantity = modal(page, kind).locator('[name=quantity]'), reason = modal(page, kind).locator('[name=reason]');
  // On old code these real user edits are accepted and the held success erases
  // them. Capture that loss before asserting the required in-flight lock.
  const editable = await quantity.isEnabled(), reasonEditable = await reason.isEnabled();
  if (editable) { await quantity.fill('7'); await reason.fill('NEW RAW DRAFT WHILE PENDING'); }
  const received = state.writes[0]; expect(received.body).toEqual({ [kind === 'adjust' ? 'delta' : 'quantity']: 3, reason: 'Synthetic count' });
  await state.reply(state.held[0].route, state.held[0].body); await expect(modal(page, kind)).toHaveCount(0); expect(prompts).toBe(0);
  await open(page, kind); await expect(modal(page, kind).locator('[name=reason]')).toHaveValue(''); clean(state, 1);
  expect({ editable, reasonEditable }, 'New unsent raw fields could be entered, then erased by the old successful reply').toEqual({ editable: false, reasonEditable: false });
});

test('raw-fields/mapping: category, brand, desi, modes, custom spaces and selections restore without phantom dirtiness', async ({ page }) => {
  const state = await fixture(page); await open(page, 'mapping'); await expect(modal(page, 'mapping').getByRole('textbox', { name: /^Desi(?:\s|$)/ })).toHaveValue('1'); let prompts = 0;
  page.on('dialog', async prompt => { ++prompts; await prompt.dismiss(); });
  const check = async () => { const previous = prompts; await leave(page, 'mapping', 'cancel'); expect(prompts).toBe(previous + 1); await expect(modal(page, 'mapping')).toBeVisible(); };
  const category = modal(page, 'mapping').getByRole('combobox', { name: 'Trendyol alt kategorisi', exact: true }); await category.selectOption('3'); await check(); await category.selectOption('2');
  const brand = modal(page, 'mapping').getByRole('combobox', { name: 'Trendyol markası', exact: true }); await brand.selectOption('6'); await check(); await brand.selectOption('5');
  const desi = modal(page, 'mapping').getByRole('textbox', { name: /^Desi(?:\s|$)/ }); await desi.fill('1,00'); await check(); await desi.fill('1');
  const size = modal(page, 'mapping').getByRole('combobox', { name: 'Synthetic size', exact: true }); await size.selectOption('100'); await check(); await size.selectOption('');
  const cotton = modal(page, 'mapping').getByRole('checkbox', { name: 'Synthetic cotton', exact: true }); await cotton.check(); await check(); await cotton.uncheck();
  const custom = modal(page, 'mapping').getByRole('textbox', { name: 'Synthetic custom', exact: true }); await custom.fill(' '); await check(); await custom.fill('');
  const customMode = modal(page, 'mapping').getByRole('combobox', { name: 'Synthetic custom değer biçimi', exact: true }); await customMode.selectOption('list'); await check(); await customMode.selectOption('custom');
  const choiceMode = modal(page, 'mapping').getByRole('combobox', { name: 'Synthetic choice değer biçimi', exact: true }); await choiceMode.selectOption('custom'); await check(); await choiceMode.selectOption('list');
  const count = prompts; await leave(page, 'mapping', 'escape'); await expect(modal(page, 'mapping')).toHaveCount(0); expect(prompts).toBe(count); clean(state);
});

test('raw-fields/mapping: inactive custom text remains a raw draft until explicitly erased', async ({ page }) => {
  const state = await fixture(page); await open(page, 'mapping'); const mode = modal(page, 'mapping').getByRole('combobox', { name: 'Synthetic choice değer biçimi', exact: true }); await mode.selectOption('custom');
  await modal(page, 'mapping').getByRole('textbox', { name: 'Synthetic choice', exact: true }).fill(' Raw text '); await mode.selectOption('list'); let prompts = 0;
  page.on('dialog', async prompt => { ++prompts; await prompt.dismiss(); }); await leave(page, 'mapping', 'close'); expect(prompts).toBe(1);
  await mode.selectOption('custom'); await expect(modal(page, 'mapping').getByRole('textbox', { name: 'Synthetic choice', exact: true })).toHaveValue(' Raw text '); await modal(page, 'mapping').getByRole('textbox', { name: 'Synthetic choice', exact: true }).fill(''); await mode.selectOption('list');
  await leave(page, 'mapping', 'cancel'); await expect(modal(page, 'mapping')).toHaveCount(0); expect(prompts).toBe(1); clean(state);
});

test('raw-fields/mapping: restoring a multi-value set in another click order is clean; lost existing attributes stay dirty', async ({ page }) => {
  const state = await fixture(page, { existingAttributes: true }); await open(page, 'mapping'); const cotton = modal(page, 'mapping').getByRole('checkbox', { name: 'Synthetic cotton', exact: true }); const linen = modal(page, 'mapping').getByRole('checkbox', { name: 'Synthetic linen', exact: true }); await expect(cotton).toBeChecked(); await cotton.uncheck(); await linen.uncheck(); await linen.check(); await cotton.check();
  let prompts = 0; page.on('dialog', async prompt => { ++prompts; await prompt.dismiss(); }); await leave(page, 'mapping', 'close'); await expect(modal(page, 'mapping')).toHaveCount(0); expect(prompts).toBe(0);
  await open(page, 'mapping'); const category = modal(page, 'mapping').getByRole('combobox', { name: 'Trendyol alt kategorisi', exact: true }); await expect(category).toHaveValue('2'); await category.selectOption('3'); await category.selectOption('2'); await leave(page, 'mapping', 'cancel'); expect(prompts).toBe(1); await expect(cotton).not.toBeChecked(); clean(state);
});

for (const dirty of [false, true]) test(`raw-dictionaries/mapping/${dirty}: dictionary reread never advances the opening draft`, async ({ page }) => {
  const state = await fixture(page); await open(page, 'mapping'); await expect(modal(page, 'mapping').getByRole('textbox', { name: /^Desi(?:\s|$)/ })).toHaveValue('1'); if (dirty) await fill(page, 'mapping'); const before = await raw(page, 'mapping');
  state.changeDictionaries(); await modal(page, 'mapping').getByRole('button', { name: 'Sözlüğü tekrar oku', exact: true }).click(); await expect.poll(state.taxonomyReads).toBe(2); await expect(modal(page, 'mapping').getByRole('button', { name: 'Sözlüğü tekrar oku', exact: true })).toBeEnabled(); expect(await raw(page, 'mapping')).toEqual(before); expect(state.mappingReads()).toBe(1);
  let prompts = 0; page.on('dialog', async prompt => { ++prompts; await prompt.dismiss(); }); await leave(page, 'mapping', 'close'); expect(prompts).toBe(dirty ? 1 : 0); if (dirty) await expect(modal(page, 'mapping')).toBeVisible(); else await expect(modal(page, 'mapping')).toHaveCount(0); clean(state);
});

test('raw-loading/mapping: untouched loading window closes and a late initial read cannot replace a new draft', async ({ page }) => {
  const state = await fixture(page, { holdRead: true }); await open(page, 'mapping'); await expect.poll(() => state.heldReads.length).toBe(1); let prompts = 0; page.on('dialog', async prompt => { ++prompts; await prompt.dismiss(); });
  await leave(page, 'mapping', 'escape'); await expect(modal(page, 'mapping')).toHaveCount(0); expect(prompts).toBe(0); await open(page, 'mapping'); await fill(page, 'mapping'); const before = await raw(page, 'mapping');
  await state.reply(state.heldReads[0], { ...state.mapping, mapping: { ...state.mapping.mapping, dimensionalWeight: 99 } }).catch(() => {}); await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))); expect(await raw(page, 'mapping')).toEqual(before);
  await leave(page, 'mapping', 'cancel'); expect(prompts).toBe(1); clean(state);
});
