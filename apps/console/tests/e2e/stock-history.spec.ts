import { syntheticCompanyProfile } from './fixtures/company-profile';
import { unavailableLocalBackups } from './fixtures/local-backup-status';
import { test, expect, type Page, type Route } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { historyFixture } from '../receipt-history-fixture';

// Synthetic reads only. All API traffic is fulfilled locally; no live stock/database changes.
const apiBase = process.env.ZENTRA_REAL_API_URL || 'http://127.0.0.1:4100/api';
const apiUrl = new URL(apiBase), consoleOrigin = `http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT || 3000}`;
const id = (kind: number, index = 1) => `${kind}0000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const variantA = id(1, 1), variantB = id(1, 2), receiptId = id(6), saleId = id(7), asOf = '2026-10-02T12:34:56.789000Z';
const skuA = 'SKU-A İpek %_  ', skuB = 'SKU-B';
const region = (page: Page) => page.getByRole('region', { name: 'Seçili varyantın stok hareketleri', exact: true });
const trigger = (page: Page, variant = variantA) => page.locator(`button[data-stock-history-variant="${variant}"]`);
const menu = (page: Page, name: string) => page.getByRole('navigation', { name: 'Ana menü', exact: true }).getByRole('button', { name, exact: true });
const productSearch = (page: Page) => page.getByRole('textbox', { name: 'Ürün, SKU veya barkod ara', exact: true });
const scopedButton = (page: Page, name: 'önceki sayfa' | 'sonraki sayfa' | 'listeyi yenile') => region(page).getByRole('button', { name: `Seçili varyantın stok hareketleri: ${name}`, exact: true });
const globalPanel = (page: Page) => page.locator('section.panel').filter({ has: page.getByRole('heading', { name: 'Stok hareketleri', exact: true }) });
type Read = { path: string; variantId: string | null; cursor: string | null; search: string | null; limit: string | null; from: string | null; until: string | null; kind: string | null; key: string | undefined; csrf: string | undefined };
type Fault = 'mixed' | 'wrong' | 'missing';

function product(index: number) {
  const variantId = id(1, index), sku = index === 1 ? skuA : index === 2 ? skuB : `SKU-${index}`;
  return {
    id: id(0, index), name: index === 1 ? 'Current dress A <img src=x onerror=window.stockHistoryInjected=true>' : `Current dress ${index}`,
    description: 'Synthetic selected-SKU history product', brand: 'ZN', category: 'Fixture', modelCode: `HISTORY-${index}`, status: 'active', websitePublished: false, images: [], version: 3,
    variants: [{ id: variantId, sku, barcode: `000-${index}`, options: { size: 'M', color: 'Siyah' }, priceCents: 10000, listPriceCents: 12000, vatRate: 10, origin: 'TR', balance: 90, reserved: 1, allocated: 2, safety: 1, available: 86, version: 4, suspended: false }],
  };
}
function movement(variant: string, index: number, prefix: string) {
  return {
    id: id(5, (variant === variantA ? 1000 : 2000) + index), variantId: variant, productName: variant === variantA ? product(1).name : 'Current dress 2', sku: variant === variantA ? skuA : skuB,
    kind: index === 2 ? 'website_sale' : index === 3 || index === 4 ? 'receipt_in' : 'manual_adjustment', delta: index === 2 ? -1 : index === 3 && variant === variantB ? 5 : 2,
    reservedDelta: index === 2 ? -1 : 0, allocatedDelta: 0, balanceAfter: index === 1 ? -7 : index === 3 ? variant === variantA ? -5 : 25 : index,
    reference: index === 2 ? saleId : index === 3 ? receiptId : index === 4 ? 'javascript:unsafe-history' : null,
    reason: `${prefix} ${String(index).padStart(3, '0')}`, createdAt: new Date(Date.UTC(2026, 9, 2, 12, 0, 0) - index * 60000).toISOString(),
  };
}

async function fixture(page: Page, role: 'admin' | 'operator' = 'operator') {
  const reads: Read[] = [], writes: string[] = [], external: string[] = [], unexpected: string[] = [];
  const products = Array.from({ length: 52 }, (_, index) => product(index + 1));
  const actor = { id: id(9, 1), name: 'Synthetic history staff', email: 'stock-history@example.invalid', role: role as string, active: true };
  const scoped = new Map([[variantA, Array.from({ length: 75 }, (_, index) => movement(variantA, index + 1, 'Selected A history'))], [variantB, Array.from({ length: 3 }, (_, index) => movement(variantB, index + 1, 'Selected B history'))]]);
  const global = [movement(variantB, 1, 'GLOBAL overview B'), movement(variantA, 1, 'GLOBAL overview A')];
  const faults = new Map<string, Fault>(), statuses = new Map<string, number>(), pending: { route: Route; variantId: string; cursor: string | null; response: unknown }[] = [];
  const delays = new Set<string>(), pendingProducts: { route: Route; response: unknown }[] = []; let productStatus = 200, conflictOnce = false, delayProducts = false;
  const headers = { 'access-control-allow-origin': consoleOrigin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'Content-Type, X-CSRF-Token, Idempotency-Key', 'access-control-allow-methods': 'GET,OPTIONS' };
  const reply = (route: Route, json: unknown, status = 200) => route.fulfill({ json, status, headers });
  const paged = (items: unknown[], scope: string, cursor: string | null, limit: number) => {
    const first = `synthetic.${scope}.first`, next = `synthetic.${scope}.second`;
    if (cursor !== null && cursor !== first && cursor !== next) throw new Error('Unknown synthetic cursor');
    const offset = cursor === next ? 50 : 0;
    return { items: items.slice(offset, offset + limit), total: items.length, pageCursor: offset ? next : first, nextCursor: offset + limit < items.length ? next : null, asOf };
  };
  await page.route('**/*', async route => {
    if (await unavailableLocalBackups(route, apiBase, new URL(page.url()).origin)) return;
    if (await syntheticCompanyProfile(route, apiBase, new URL(page.url()).origin)) return;
    const request = route.request(), url = new URL(request.url()), isApi = url.origin === apiUrl.origin && url.pathname.startsWith(apiUrl.pathname + '/');
    if (!isApi) {
      if (url.origin === consoleOrigin && ['GET', 'HEAD'].includes(request.method())) return route.continue();
      if (url.origin !== consoleOrigin) external.push(request.method()); else writes.push(url.pathname);
      return route.abort('blockedbyclient');
    }
    const path = url.pathname.slice(apiUrl.pathname.length);
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (request.method() !== 'GET') { writes.push(path); return reply(route, { message: 'Unexpected synthetic mutation' }, 400); }
    const read = { path, variantId: url.searchParams.get('variantId'), cursor: url.searchParams.get('cursor'), search: url.searchParams.get('search'), limit: url.searchParams.get('limit'), from: url.searchParams.get('from'), until: url.searchParams.get('until'), kind: url.searchParams.get('kind'), key: request.headers()['idempotency-key'], csrf: request.headers()['x-csrf-token'] }; reads.push(read);
    if (path === '/auth/me') return reply(route, { user: actor, csrfToken: 'synthetic-stock-history-csrf' });
    if (path === '/auth/status') return reply(route, { setupRequired: false });
    if (path === '/dashboard') return reply(route, { products: 1002, variants: 2004, stockUnits: 5000, availableUnits: 4000, openIssues: 0, pendingJobs: 0 });
    if (path === '/settings/status') return reply(route, { environment: 'local', payment: { mode: 'test' }, trendyol: { configured: false, writesEnabled: false } });
    if (path === '/sync/jobs' || path === '/users') return reply(route, { items: [] });
    if (path === '/products') {
      if (productStatus !== 200) return reply(route, { message: 'PRIVATE_STOCK_HISTORY_MESSAGE' }, productStatus);
      const needle = read.search?.toLocaleLowerCase('tr-TR') ?? '';
      const filtered = products.filter(item => [item.name, ...item.variants.flatMap(v => [v.sku, v.barcode])].some(text => text.toLocaleLowerCase('tr-TR').includes(needle)));
      try {
        const response = paged(filtered, 'products', read.cursor, Number(read.limit ?? '50'));
        if (delayProducts) { delayProducts = false; pendingProducts.push({ route, response: structuredClone(response) }); return; }
        return reply(route, response);
      } catch { return reply(route, { message: 'Unknown product cursor' }, 400); }
    }
    // Compatibility read only; StockAttention has its own separate meaningful tests.
    if (request.method() === 'GET' && path === '/orders/review') return reply(route, { items: [], total: 0, pageCursor: 'sales-review-fixture-page-one', nextCursor: null, asOf: '2026-10-02T08:00:00.000000Z', summary: { sales: 0, statuses: [] } });
    if (path === '/inventory/stock') return reply(route, { items: [], total: 0, pageCursor: 'stock-fixture-page-one', nextCursor: null, asOf: '2026-10-02T08:00:00.000000Z', summary: { variants: 0, unavailable: 0, suspended: 0, deficit: 0 } });
    if (path === '/inventory/movements') {
      if (read.limit !== '50') { unexpected.push('movement-limit'); return reply(route, { message: 'Invalid synthetic limit' }, 400); }
      if (read.variantId === null) return reply(route, paged(global, 'global', read.cursor, 50));
      if (!scoped.has(read.variantId)) { unexpected.push('foreign-variant-request'); return reply(route, { message: 'Unknown synthetic variant' }, 400); }
      if (conflictOnce && read.cursor === `synthetic.${read.variantId}.second`) { conflictOnce = false; return reply(route, { message: 'Scoped membership changed', code: 'STAFF_LIST_CHANGED' }, 409); }
      const status = statuses.get(read.variantId) ?? 200;
      if (status !== 200) return reply(route, { message: 'PRIVATE_STOCK_HISTORY_MESSAGE' }, status);
      const filtered = scoped.get(read.variantId)!.filter(item => (read.from === null || new Date(item.createdAt).getTime() >= new Date(read.from).getTime()) && (read.until === null || new Date(item.createdAt).getTime() < new Date(read.until).getTime()) && (read.kind === null || item.kind === read.kind));
      // The synthetic API also binds its cursor to the filters: UI tests must not
      // accidentally pass by reusing an unfiltered or differently filtered page.
      const filteredScope = read.from !== null || read.until !== null || read.kind !== null ? `${read.variantId}.${encodeURIComponent(JSON.stringify([read.from, read.until, read.kind]))}` : read.variantId;
      let response;
      try { response = paged(filtered, filteredScope, read.cursor, 50); } catch { return reply(route, { message: 'Unknown scoped cursor' }, 400); }
      const fault = faults.get(read.variantId);
      if (fault === 'mixed') response.items = [movement(read.variantId, 1, 'VALID_PREFIX_MUST_NOT_RENDER'), movement(read.variantId === variantA ? variantB : variantA, 2, 'FOREIGN_ROW_MUST_NOT_RENDER')];
      if (fault === 'wrong') response.items = [movement(read.variantId === variantA ? variantB : variantA, 1, 'FOREIGN_ROW_MUST_NOT_RENDER')];
      if (fault === 'missing') { const missing: Record<string, unknown> = { ...movement(read.variantId, 1, 'MISSING_VARIANT_MUST_NOT_RENDER') }; delete missing.variantId; response.items = [missing]; }
      if (delays.has(read.variantId)) { delays.delete(read.variantId); pending.push({ route, variantId: read.variantId, cursor: read.cursor, response: structuredClone(response) }); return; }
      return reply(route, response);
    }
    if (path === '/inventory/lookup') {
      const current = products[0], variant = current.variants[0];
      return reply(route, { item: { variantId: variant.id, productId: current.id, productName: current.name, productStatus: 'active', sku: variant.sku, barcode: variant.barcode, options: variant.options, balance: variant.balance, reserved: variant.reserved, allocated: variant.allocated, safety: variant.safety, suspended: false, available: variant.available, inventoryVersion: variant.version, openIssues: { count: 0, kinds: [] }, reviewToken: 'a'.repeat(64) } });
    }
    if (path === `/inventory/receipts/${receiptId}`) {
      const snapshot = historyFixture(receiptId);
      snapshot.item.lines[0].variantId = variantA; snapshot.item.lines[0].productId = id(0, 1); snapshot.item.lines[0].movementId = id(5, 1003);
      snapshot.item.lines[1].variantId = variantB; snapshot.item.lines[1].productId = id(0, 2); snapshot.item.lines[1].movementId = id(5, 2003);
      return reply(route, snapshot);
    }
    if(path===`/orders/${saleId}/operations`)return reply(route,{saleId,version:0,updatedAt:null,invoiceNumber:null,invoiceDate:null,shippingState:'not_prepared',carrier:null,trackingNumber:null,shippedDate:null});
    if (path === `/orders/${saleId}`) return reply(route, { id: saleId, channel: 'website', externalId: null, orderNumber: 'EXISTING-SCOPED-SALE', status: 'paid', totalCents: 10000, createdAt: '2026-10-02T12:00:00.000Z', lines: [{ id: id(8), variantId: variantA, externalLineId: null, productName: products[0].name, sku: skuA, barcode: products[0].variants[0].barcode, options: products[0].variants[0].options, quantity: 1, unitPriceCents: 10000, appliedQuantity: 1, awaitingQuantity: 0, reservation: null }], movements: [movement(variantA, 2, 'Selected A history')] });
    if (['/orders', '/inventory/issues', '/audit'].includes(path)) return reply(route, paged([], path.slice(1), read.cursor, Number(read.limit ?? '50')));
    unexpected.push(path); return reply(route, { message: 'Unexpected synthetic read' }, 404);
  });
  return {
    actor, reads, writes, external, unexpected, scoped, faults, statuses, pending, pendingProducts,
    delayNext: (variant = variantA) => { delays.add(variant); },
    release: async (index: number, response = pending[index].response) => { await reply(pending[index].route, response).catch(() => {}); },
    productStatus: (status: number) => { productStatus = status; }, conflictNext: () => { conflictOnce = true; },
    delayNextProducts: () => { delayProducts = true; }, releaseProducts: async (index: number) => { await reply(pendingProducts[index].route, pendingProducts[index].response).catch(() => {}); },
  };
}
async function inventory(page: Page) { await menu(page, 'Stok & hareketler').click(); await expect(trigger(page)).toBeVisible(); }
async function choose(page: Page, variant = variantA) { await trigger(page, variant).click(); await expect(region(page)).toBeVisible(); }
async function assertNoWrites(state: Awaited<ReturnType<typeof fixture>>) {
  expect(state.writes).toEqual([]); expect(state.external).toEqual([]); expect(state.unexpected).toEqual([]);
  expect(state.reads.every(read => read.key === undefined && read.csrf === undefined)).toBe(true);
}

for (const role of ['admin', 'operator'] as const) test(`${role}: exact selected SKU history pages beyond 50 and returns without global/foreign rows`, async ({ page }) => {
  const state = await fixture(page, role); await page.goto('/'); await inventory(page); await choose(page);
  await expect(region(page).getByText('Selected A history 001', { exact: true })).toBeVisible(); await expect(region(page).locator('tbody tr')).toHaveCount(50);
  await expect(region(page)).toContainText('-7'); await expect(region(page)).not.toContainText('Selected B history'); await expect(region(page)).not.toContainText('GLOBAL overview');
  await scopedButton(page, 'sonraki sayfa').click(); await expect(region(page).getByText('Selected A history 075', { exact: true })).toBeVisible(); await expect(region(page).locator('tbody tr')).toHaveCount(25);
  await expect(region(page).getByText('Selected A history 001', { exact: true })).toHaveCount(0); await expect(scopedButton(page, 'sonraki sayfa')).toBeDisabled();
  await scopedButton(page, 'önceki sayfa').click(); await expect(region(page).getByText('Selected A history 001', { exact: true })).toBeVisible();
  const reads = state.reads.filter(read => read.path === '/inventory/movements' && read.variantId !== null);
  expect(reads.every(read => read.variantId === variantA && read.limit === '50' && read.search === null)).toBe(true);
  expect(reads.map(read => read.cursor)).toEqual([null, `synthetic.${variantA}.second`, `synthetic.${variantA}.first`]); await assertNoWrites(state);
});

test('selected SKU survives literal product search and product paging while scoped pages stay independent', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await inventory(page); await choose(page); await expect(region(page).getByText('Selected A history 001', { exact: true })).toBeVisible();
  const scopedReads = state.reads.filter(read => read.variantId === variantA).length;
  await page.getByRole('button', { name: 'Ürünler: sonraki sayfa', exact: true }).click(); await expect(trigger(page, id(1, 51))).toBeVisible(); await expect(trigger(page)).toHaveCount(0);
  await expect(region(page)).toContainText(skuA.trim()); await expect(region(page).getByText('Selected A history 001', { exact: true })).toBeVisible();
  await productSearch(page).fill(' İpek %_  '); await expect(trigger(page)).toBeVisible(); expect(state.reads.filter(read => read.path === '/products').at(-1)).toMatchObject({ search: ' İpek %_  ', cursor: null });
  await productSearch(page).fill('SKU-51'); await expect(trigger(page, id(1, 51))).toBeVisible(); await expect(trigger(page)).toHaveCount(0);
  await scopedButton(page, 'sonraki sayfa').click(); await expect(region(page).getByText('Selected A history 075', { exact: true })).toBeVisible();
  await scopedButton(page, 'listeyi yenile').click(); await expect(region(page).getByText('Selected A history 001', { exact: true })).toBeVisible();
  expect(state.reads.filter(read => read.variantId === variantA)).toHaveLength(scopedReads + 2);
  await region(page).getByRole('button', { name: 'Tüm stok hareketleri', exact: true }).click(); await expect(region(page)).toHaveCount(0);
  await expect(menu(page, 'Stok & hareketler')).toBeFocused(); await expect(globalPanel(page).getByText('GLOBAL overview B 001', { exact: true })).toBeVisible(); await assertNoWrites(state);
});

test('switching selected SKU resets its cursor; clear and view exit restore the independent global overview', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await inventory(page); await choose(page); await scopedButton(page, 'sonraki sayfa').click(); await expect(region(page).getByText('Selected A history 075', { exact: true })).toBeVisible();
  await choose(page, variantB); await expect(region(page).getByText('Selected B history 001', { exact: true })).toBeVisible(); await expect(region(page).locator('tbody tr')).toHaveCount(3); await expect(region(page)).not.toContainText('Selected A history');
  expect(state.reads.filter(read => read.variantId === variantB).at(-1)?.cursor).toBeNull(); await expect(scopedButton(page, 'önceki sayfa')).toBeDisabled();
  await region(page).getByRole('button', { name: 'Tüm stok hareketleri', exact: true }).click(); await expect(region(page)).toHaveCount(0); await expect(trigger(page, variantB)).toBeFocused(); await expect(globalPanel(page).getByText('GLOBAL overview A 001', { exact: true })).toBeVisible();
  await choose(page); await expect(region(page).getByText('Selected A history 001', { exact: true })).toBeVisible(); await menu(page, 'Genel bakış').click();
  await expect(page.locator('.stats-grid')).toContainText('1.002'); await expect(page.getByText('GLOBAL overview B 001', { exact: true })).toBeVisible(); await expect(page.getByText('Selected A history 001', { exact: true })).toHaveCount(0);
  await inventory(page); await expect(region(page)).toHaveCount(0); await assertNoWrites(state);
});

for (const fault of ['wrong', 'missing', 'mixed'] as const) test(`${fault}: malformed selected-variant 200 response is wholly rejected and scoped GET refresh recovers`, async ({ page }) => {
  const state = await fixture(page); state.faults.set(variantA, fault); await page.goto('/'); await inventory(page); await choose(page);
  await expect(region(page).getByRole('alert')).toContainText('Seçili varyantın hareket yanıtı doğrulanamadı'); await expect(region(page).locator('tbody tr')).toHaveCount(0);
  await expect(region(page)).not.toContainText('MUST_NOT_RENDER'); await expect(region(page)).not.toContainText('GLOBAL overview');
  state.faults.delete(variantA); await scopedButton(page, 'listeyi yenile').click(); await expect(region(page).getByText('Selected A history 001', { exact: true })).toBeVisible(); await expect(region(page).locator('tbody tr')).toHaveCount(50);
  expect(state.reads.filter(read => read.variantId === variantA).every(read => read.cursor === null)).toBe(true); await assertNoWrites(state);
});

test('wrong variant on an older page cannot mix into the verified first page', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await inventory(page); await choose(page); await expect(region(page).getByText('Selected A history 001', { exact: true })).toBeVisible();
  state.faults.set(variantA, 'mixed'); await scopedButton(page, 'sonraki sayfa').click(); await expect(region(page).getByRole('alert')).toContainText('Seçili varyantın hareket yanıtı doğrulanamadı');
  await expect(region(page).locator('tbody tr')).toHaveCount(0); await expect(region(page)).not.toContainText('MUST_NOT_RENDER');
  state.faults.delete(variantA); await scopedButton(page, 'listeyi yenile').click(); await expect(region(page).getByText('Selected A history 001', { exact: true })).toBeVisible(); expect(state.reads.filter(read => read.variantId === variantA).at(-1)?.cursor).toBeNull(); await assertNoWrites(state);
});

test('scoped cursor conflict restarts the same selected SKU with current first-page records', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await inventory(page); await choose(page); await expect(region(page).getByText('Selected A history 001', { exact: true })).toBeVisible(); state.conflictNext();
  await scopedButton(page, 'sonraki sayfa').click(); await expect(region(page)).toContainText('Liste değişti. Güncel kayıtlarla ilk sayfa açılıyor.'); await expect(region(page).getByText('Selected A history 001', { exact: true })).toBeVisible();
  await expect(scopedButton(page, 'önceki sayfa')).toBeDisabled(); expect(state.reads.filter(read => read.variantId === variantA).at(-1)?.cursor).toBeNull(); await assertNoWrites(state);
});

test('rapid A then B then A selection ignores the earlier A reply and keeps the current scoped snapshot', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await inventory(page); state.delayNext(); await choose(page); await expect.poll(() => state.pending.length).toBe(1);
  await choose(page, variantB); await expect(region(page).getByText('Selected B history 001', { exact: true })).toBeVisible();
  state.scoped.get(variantA)![0].reason = 'FRESH second A snapshot'; await choose(page); await expect(region(page).getByText('FRESH second A snapshot', { exact: true })).toBeVisible();
  await state.release(0); await expect(region(page).getByText('FRESH second A snapshot', { exact: true })).toBeVisible(); await expect(region(page)).not.toContainText('Selected B history'); await expect(region(page).getByText('Selected A history 001', { exact: true })).toHaveCount(0); await assertNoWrites(state);
});

test('clearing a pending selected history cancels its late reply without changing global rows or journals', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await inventory(page);
  const journalKeys = ['zentra.console.operations.v1', 'zentra.console.receipts.v1', 'zentra.console.prices.v1'];
  await page.evaluate(keys => { sessionStorage.setItem(keys[0], JSON.stringify({ ['a'.repeat(64)]: { key: '80000000-0000-4000-8000-000000000001' } })); for (const key of keys.slice(1)) sessionStorage.setItem(key, '{"version":1,"entries":[]}'); }, journalKeys);
  const before = await page.evaluate(keys => keys.map(key => sessionStorage.getItem(key)), journalKeys);
  state.delayNext(); await choose(page); await expect.poll(() => state.pending.length).toBe(1); await region(page).getByRole('button', { name: 'Tüm stok hareketleri', exact: true }).click(); await expect(region(page)).toHaveCount(0); await expect(trigger(page)).toBeFocused();
  await state.release(0); await expect(globalPanel(page).getByText('GLOBAL overview B 001', { exact: true })).toBeVisible(); await expect(page.getByText('Selected A history 001', { exact: true })).toHaveCount(0);
  expect(await page.evaluate(keys => keys.map(key => sessionStorage.getItem(key)), journalKeys)).toEqual(before); await assertNoWrites(state);
});

for (const status of [401, 403]) test(`${status}: scoped access loss erases cached history and enters login without exposing private response text`, async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await inventory(page); await choose(page); await expect(region(page).getByText('Selected A history 001', { exact: true })).toBeVisible();
  state.statuses.set(variantA, status); await region(page).getByRole('button', { name: 'Hareketleri yenile', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Giriş yap', exact: true })).toBeVisible(); await expect(region(page)).toHaveCount(0); await expect(page.locator('.app-shell')).toHaveCount(0);
  await expect(page.getByText('Selected A history 001', { exact: true })).toHaveCount(0); await expect(page.getByText('PRIVATE_STOCK_HISTORY_MESSAGE', { exact: true })).toHaveCount(0); await assertNoWrites(state);
});

test('closing an off-page selection does not steal deliberately moved focus after pending product search settles', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await inventory(page); await choose(page); await expect(region(page).getByText('Selected A history 001', { exact: true })).toBeVisible();
  state.delayNextProducts(); await productSearch(page).fill('SKU-51'); await expect.poll(() => state.pendingProducts.length).toBe(1);
  await region(page).getByRole('button', { name: 'Tüm stok hareketleri', exact: true }).click(); await expect(region(page)).toHaveCount(0); await productSearch(page).focus();
  await state.releaseProducts(0); await expect(trigger(page, id(1, 51))).toBeVisible(); await expect(productSearch(page)).toBeFocused(); await assertNoWrites(state);
});

test('selected history reads and clearing preserve the independent goods-receipt draft and journal bytes', async ({ page }) => {
  const state = await fixture(page, 'admin'); await page.goto('/'); await inventory(page); await page.getByRole('button', { name: 'Mal kabulü başlat', exact: true }).click();
  const modal = page.locator('.receipt-modal'); await modal.getByLabel('Ortak mal kabulü gerekçesi').fill('Independent stock-history draft'); await modal.locator('.receipt-lookup input').fill('000-1'); await modal.locator('.receipt-lookup input').press('Enter'); await expect(modal.locator('.receipt-line')).toHaveCount(1); await modal.getByRole('button', { name: 'Kapat', exact: true }).click();
  const journalKeys = ['zentra.console.operations.v1', 'zentra.console.receipts.v1', 'zentra.console.prices.v1'], before = await page.evaluate(keys => keys.map(key => sessionStorage.getItem(key)), journalKeys);
  await choose(page); await scopedButton(page, 'sonraki sayfa').click(); await expect(region(page).getByText('Selected A history 075', { exact: true })).toBeVisible(); await region(page).getByRole('button', { name: 'Tüm stok hareketleri', exact: true }).click(); await expect(region(page)).toHaveCount(0);
  expect(await page.evaluate(keys => keys.map(key => sessionStorage.getItem(key)), journalKeys)).toEqual(before); await page.getByRole('button', { name: 'Mal kabulü başlat', exact: true }).click(); await expect(modal.getByLabel('Ortak mal kabulü gerekçesi')).toHaveValue('Independent stock-history draft'); await expect(modal.locator('.receipt-line')).toHaveCount(1); await assertNoWrites(state);
});

for (const transition of ['actor', 'role'] as const) test(`${transition}: session expiry invalidates off-page selection and delayed old-scope history`, async ({ page }) => {
  const state = await fixture(page, 'admin'); await page.goto('/'); await inventory(page); await choose(page); await expect(region(page).getByText('Selected A history 001', { exact: true })).toBeVisible();
  state.delayNext(); await region(page).getByRole('button', { name: 'Hareketleri yenile', exact: true }).click(); await expect.poll(() => state.pending.length).toBe(1);
  state.productStatus(401); await productSearch(page).fill('Expired scope'); await expect(page.getByRole('button', { name: 'Giriş yap', exact: true })).toBeVisible(); await expect(region(page)).toHaveCount(0);
  if (transition === 'actor') state.actor.id = id(9, 2); else state.actor.role = 'operator'; state.productStatus(200);
  await page.getByRole('button', { name: 'Bağlantı durumunu yeniden kontrol et', exact: true }).click(); await expect(page.locator('.app-shell')).toBeVisible(); await menu(page, 'Stok & hareketler').click(); await productSearch(page).fill(''); await expect(trigger(page)).toBeVisible(); await expect(region(page)).toHaveCount(0);
  await state.release(0); await expect(region(page)).toHaveCount(0); await expect(page.getByText('Selected A history 001', { exact: true })).toHaveCount(0);
  await choose(page); await expect(region(page).getByText('Selected A history 001', { exact: true })).toBeVisible(); await assertNoWrites(state);
});

test('selected history retains receipt/sale links, escapes source text and is usable with keyboard at 360px', async ({ page }) => {
  const state = await fixture(page); await page.setViewportSize({ width: 360, height: 800 }); await page.goto('/'); await inventory(page);
  await trigger(page).focus(); await page.keyboard.press('Enter'); await expect(region(page).getByRole('heading', { name: 'Seçili varyantın stok hareketleri', exact: true })).toBeFocused(); await expect(region(page).getByText('Selected A history 001', { exact: true })).toBeVisible();
  await expect(region(page)).toContainText(product(1).name); await expect(region(page).locator('img,script')).toHaveCount(0); expect(await page.evaluate(() => Object.hasOwn(window, 'stockHistoryInjected'))).toBe(false);
  await expect(region(page).getByRole('button', { name: saleId, exact: true })).toBeVisible(); await expect(region(page).getByRole('button', { name: /javascript:unsafe-history/ })).toHaveCount(0);
  const receipt = region(page).getByRole('button', { name: `Mal kabulü geçmişini aç: ${receiptId}`, exact: true }); await receipt.focus(); await page.keyboard.press('Enter');
  const modal = page.getByRole('dialog', { name: 'Mal kabulü geçmişi', exact: true }); await expect(modal).toContainText('2 varyant · 7 gelen adet'); await page.keyboard.press('Escape'); await expect(modal).toHaveCount(0); await expect(receipt).toBeFocused();
  const next = scopedButton(page, 'sonraki sayfa'); await next.focus(); await page.keyboard.press('Enter'); await expect(region(page).getByText('Selected A history 075', { exact: true })).toBeVisible(); await expect(next).toBeFocused();
  expect(await next.evaluate(element => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44); expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  const scroll = region(page).getByRole('region', { name: 'Stok hareket tablosu', exact: true });
  await scroll.focus(); await expect(scroll).toBeFocused();
  const leftBefore = await scroll.evaluate(element => element.scrollLeft); await page.keyboard.press('ArrowRight');
  await expect.poll(() => scroll.evaluate(element => element.scrollLeft)).toBeGreaterThan(leftBefore);
  const leftAfterRight = await scroll.evaluate(element => element.scrollLeft); await page.keyboard.press('ArrowLeft');
  await expect.poll(() => scroll.evaluate(element => element.scrollLeft)).toBeLessThan(leftAfterRight);
  await page.keyboard.press('Tab'); await expect(scopedButton(page, 'önceki sayfa')).toBeFocused();
  await next.focus(); await expect(next).toBeFocused();
  expect((await new AxeBuilder({ page }).include('#stock-history-panel').analyze()).violations).toEqual([]);
  await scopedButton(page, 'önceki sayfa').click(); await expect(region(page).getByRole('button', { name: saleId, exact: true })).toBeVisible(); await region(page).getByRole('button', { name: saleId, exact: true }).click();
  await expect(page.getByRole('region', { name: 'Satış ayrıntısı', exact: true })).toContainText(saleId); expect(state.reads.some(read => read.path === `/orders/${saleId}`)).toBe(true); await inventory(page); await expect(region(page)).toHaveCount(0); await assertNoWrites(state);
});

test('local-day and kind filters retain the selected SKU and bounds on every page and reset old history at 360px', async ({ page }) => {
  const state = await fixture(page); await page.setViewportSize({ width: 360, height: 800 }); await page.goto('/');
  const bounds = await page.evaluate(() => ({ from: new Date('2026-10-01T00:00:00').toISOString(), until: new Date('2026-10-02T00:00:00').toISOString() }));
  const rows = Array.from({ length: 75 }, (_, index) => ({ ...movement(variantA, index + 1, 'Filtered A history'), kind: index === 4 ? 'website_sale' : 'receipt_in', createdAt: new Date(Date.parse(bounds.from) + (75 - index) * 60000).toISOString() }));
  rows[0].createdAt = new Date(Date.parse(bounds.from) - 1).toISOString();
  rows[1].createdAt = bounds.from;
  rows[2].createdAt = bounds.until;
  rows[3].createdAt = new Date(Date.parse(bounds.until) - 1).toISOString();
  state.scoped.set(variantA, rows);
  await inventory(page); await choose(page); await expect(region(page).locator('tbody tr')).toHaveCount(50);
  await scopedButton(page, 'sonraki sayfa').click(); await expect(region(page).getByText('Filtered A history 075', { exact: true })).toBeVisible();
  const journalKeys = ['zentra.console.operations.v1', 'zentra.console.receipts.v1', 'zentra.console.prices.v1'];
  const before = await page.evaluate(keys => keys.map(key => sessionStorage.getItem(key)), journalKeys);
  const scopedReads = () => state.reads.filter(read => read.path === '/inventory/movements' && read.variantId === variantA);
  await region(page).getByLabel('Hareket türü', { exact: true }).selectOption('receipt_in');
  await expect.poll(() => scopedReads().at(-1)?.kind).toBe('receipt_in');
  await expect(region(page).getByText('Filtered A history 001', { exact: true })).toBeVisible();
  expect(scopedReads().at(-1)?.cursor).toBeNull(); await expect(scopedButton(page, 'önceki sayfa')).toBeDisabled();
  await region(page).getByLabel('Başlangıç günü (dahil)', { exact: true }).fill('2026-10-01');
  await expect.poll(() => scopedReads().at(-1)?.from).toBe(bounds.from);
  await expect(region(page).getByText('Filtered A history 001', { exact: true })).toHaveCount(0);
  await region(page).getByLabel('Bitiş günü (hariç)', { exact: true }).fill('2026-10-02');
  await expect(region(page).locator('tbody tr')).toHaveCount(50);
  await expect(region(page)).toContainText('72 kayıt');
  await expect(region(page).getByText('Filtered A history 002', { exact: true })).toBeVisible();
  await expect(region(page).getByText('Filtered A history 004', { exact: true })).toBeVisible();
  for (const index of ['001', '003', '005']) await expect(region(page).getByText(`Filtered A history ${index}`, { exact: true })).toHaveCount(0);
  await scopedButton(page, 'sonraki sayfa').click(); await expect(region(page).locator('tbody tr')).toHaveCount(22);
  await expect(region(page).getByText('Filtered A history 075', { exact: true })).toBeVisible();
  await scopedButton(page, 'önceki sayfa').click(); await expect(region(page).getByText('Filtered A history 002', { exact: true })).toBeVisible();
  const filteredReads = scopedReads().filter(read => read.until === bounds.until);
  expect(filteredReads).toHaveLength(3);
  expect(filteredReads.every(read => read.from === bounds.from && read.kind === 'receipt_in' && read.variantId === variantA && read.limit === '50' && read.search === null)).toBe(true);
  expect(filteredReads[0].cursor).toBeNull(); expect(filteredReads[1].cursor).not.toBeNull(); expect(filteredReads[2].cursor).not.toBeNull();
  await scopedButton(page, 'sonraki sayfa').click(); await expect(region(page).locator('tbody tr')).toHaveCount(22);
  await region(page).getByLabel('Hareket türü', { exact: true }).selectOption('website_sale');
  await expect(region(page).getByText('Filtered A history 005', { exact: true })).toBeVisible(); await expect(region(page).locator('tbody tr')).toHaveCount(1);
  expect(scopedReads().at(-1)).toMatchObject({ from: bounds.from, until: bounds.until, kind: 'website_sale', cursor: null });
  await expect(scopedButton(page, 'önceki sayfa')).toBeDisabled();
  const reset = region(page).getByRole('button', { name: 'Filtreleri temizle', exact: true }); await reset.focus(); await page.keyboard.press('Enter');
  await expect(region(page).getByText('Filtered A history 001', { exact: true })).toBeVisible();
  expect(scopedReads().at(-1)).toMatchObject({ from: null, until: null, kind: null, cursor: null });
  await expect(region(page).getByLabel('Başlangıç günü (dahil)', { exact: true })).toHaveValue('');
  await expect(region(page).getByLabel('Bitiş günü (hariç)', { exact: true })).toHaveValue('');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  expect(await page.evaluate(keys => keys.map(key => sessionStorage.getItem(key)), journalKeys)).toEqual(before);
  await assertNoWrites(state);
});

test('changing filters discards a delayed reply; invalid dates do not read or display old history and scoped access loss still logs out', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await inventory(page); await choose(page);
  await expect(region(page).getByText('Selected A history 001', { exact: true })).toBeVisible();
  state.delayNext(); await region(page).getByLabel('Hareket türü', { exact: true }).selectOption('receipt_in'); await expect.poll(() => state.pending.length).toBe(1);
  await region(page).getByLabel('Hareket türü', { exact: true }).selectOption('website_sale');
  await expect(region(page).getByText('Selected A history 002', { exact: true })).toBeVisible(); await expect(region(page).locator('tbody tr')).toHaveCount(1);
  await state.release(0); await expect(region(page).locator('tbody tr')).toHaveCount(1); await expect(region(page).getByText('Selected A history 003', { exact: true })).toHaveCount(0);
  await region(page).getByLabel('Başlangıç günü (dahil)', { exact: true }).fill('2026-10-03');
  await region(page).getByLabel('Bitiş günü (hariç)', { exact: true }).fill('2026-10-02');
  await expect(region(page).getByRole('alert')).toContainText('Bitiş günü başlangıç gününden önce olamaz.');
  await expect(region(page).locator('tbody tr')).toHaveCount(0); await expect(scopedButton(page, 'sonraki sayfa')).toBeDisabled();
  expect(state.reads.filter(read => read.path === '/inventory/movements').every(read => !read.from || !read.until || read.until >= read.from)).toBe(true);
  await region(page).getByLabel('Başlangıç günü (dahil)', { exact: true }).fill('2026-10-02');
  await expect(region(page).getByText('Bu filtrelerle eşleşen stok hareketi yok.', { exact: true })).toBeVisible();
  await region(page).getByLabel('Başlangıç günü (dahil)', { exact: true }).fill('2026-10-01');
  await region(page).getByLabel('Bitiş günü (hariç)', { exact: true }).fill('2026-10-04');
  await expect(region(page).getByText('Selected A history 002', { exact: true })).toBeVisible();
  state.statuses.set(variantA, 403); await region(page).getByRole('button', { name: 'Hareketleri yenile', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Giriş yap', exact: true })).toBeVisible(); await expect(region(page)).toHaveCount(0);
  await expect(page.getByText('Selected A history 002', { exact: true })).toHaveCount(0); await expect(page.getByText('PRIVATE_STOCK_HISTORY_MESSAGE', { exact: true })).toHaveCount(0);
  await assertNoWrites(state);
});
