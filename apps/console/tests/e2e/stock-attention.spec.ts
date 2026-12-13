import { syntheticCompanyProfile } from './fixtures/company-profile';
import { unavailableLocalBackups } from './fixtures/local-backup-status';
import { test, expect, type Page, type Route } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

// Entirely intercepted synthetic reads. No real API, private inputs or stock writes.
const apiBase = process.env.ZENTRA_REAL_API_URL || 'http://127.0.0.1:4100/api';
const apiUrl = new URL(apiBase), consoleOrigin = `http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT || 3000}`;
const id = (kind: number, index = 1) => `${kind}0000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const asOf = '2026-10-02T08:00:00.000001Z', deepId = id(1, 51);
const opaqueSku = 'MiXeD İpek %_  ', deepName = 'Off-page dress <img src=x onerror=window.stockAttentionInjected=true>';
const panel = (page: Page) => page.getByRole('region', { name: 'Stok görünümü', exact: true });
const rows = (page: Page) => panel(page).locator('.stock-attention-row');
const search = (page: Page) => panel(page).getByRole('searchbox', { name: 'Stokta ara', exact: true });
const filter = (page: Page, label: string) => panel(page).getByRole('group', { name: 'Stok durumu', exact: true }).getByRole('button', { name: new RegExp(`^${label}`) });
const pager = (page: Page, direction: 'önceki sayfa' | 'sonraki sayfa' | 'listeyi yenile') => panel(page).getByRole('button', { name: `Stok görünümü: ${direction}`, exact: true });
const menu = (page: Page, name: string) => page.getByRole('navigation', { name: 'Ana menü', exact: true }).getByRole('button', { name, exact: true });
const history = (page: Page) => page.getByRole('region', { name: 'Seçili varyantın stok hareketleri', exact: true });
const productSearch = (page: Page) => page.getByRole('textbox', { name: 'Ürün, SKU veya barkod ara', exact: true });
type StockState = 'all' | 'unavailable' | 'suspended' | 'deficit';
type Fault = 'summary' | 'derived' | 'facet';
type Read = { path: string; search: string | null; state: string | null; cursor: string | null; variantId: string | null; limit: string | null; key: string | undefined; csrf: string | undefined };

function stockRow(index: number) {
  const special = index === 51, deficit = index >= 21 && index <= 30;
  const balance = special ? -2_147_483_648 : deficit ? -7 : index <= 10 ? 4 : 20;
  const reserved = special ? 2_147_483_647 : 1, allocated = special ? 2_147_483_647 : 2, safety = special ? 2_147_483_647 : 1;
  const suspended = index >= 11 && index <= 20, capacity = reserved + allocated + safety;
  const options = special ? JSON.parse('{"size":"","COLOR":"İpek / %_","__proto__":"opaque original","constructor":"not executable"}') as Record<string, string> : { size: 'M', color: 'Siyah' };
  return { id: id(1, index), productId: id(0, index === 52 ? 51 : index), productName: special || index === 52 ? deepName : `Stock dress ${index}`,
    productStatus: special ? 'draft' as const : index === 52 ? 'archived' as const : 'active' as const,
    sku: special ? opaqueSku : index === 52 ? 'OTHER-SAME-PARENT' : `STOCK-${index}`, barcode: `000AbC-${index}`, options,
    balance, reserved, allocated, safety, suspended, available: suspended ? 0 : Math.max(0, balance - capacity), capacityGap: Math.max(0, capacity - balance), createdAt: asOf };
}
function product(index: number) {
  const row = stockRow(index);
  return { id: row.productId, name: row.productName, description: 'Synthetic stock attention fixture', modelCode: `STOCK-${index}`, brand: 'ZN', category: 'Fixture', status: 'active', websitePublished: false, images: [], version: 2,
    variants: [{ id: row.id, sku: row.sku, barcode: row.barcode, options: row.options, priceCents: 10000, listPriceCents: 12000, vatRate: 10, origin: 'TR', balance: row.balance, reserved: row.reserved, allocated: row.allocated, safety: row.safety, available: row.available, suspended: row.suspended, version: 3 }] };
}
const matches = (row: ReturnType<typeof stockRow>, state: StockState) => state === 'all' || (state === 'unavailable' ? row.available === 0 : state === 'suspended' ? row.suspended : row.capacityGap > 0);

async function fixture(page: Page, role: 'admin' | 'operator' = 'operator') {
  const reads: Read[] = [], writes: string[] = [], external: string[] = [], unexpected: string[] = [];
  const stock = Array.from({ length: 62 }, (_, index) => stockRow(index + 1));
  const products = [product(1), product(2)];
  const actor = { id: id(9), name: 'Synthetic stock staff', email: 'stock-attention@example.invalid', role: role as string, active: true };
  const pending: { route: Route; response: unknown; search: string; state: string }[] = [];
  const delays = new Set<string>(); let fault: Fault | null = null, status = 200, conflict = false, firstConflict = false, productStatus = 200;
  const headers = { 'access-control-allow-origin': consoleOrigin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'Content-Type, X-CSRF-Token, Idempotency-Key', 'access-control-allow-methods': 'GET,OPTIONS' };
  const reply = (route: Route, json: unknown, code = 200) => route.fulfill({ json, status: code, headers });
  const paged = (items: unknown[], scope: string, cursor: string | null, limit = 50) => {
    const first = `synthetic.${scope}.first`, second = `synthetic.${scope}.second`;
    if (cursor !== null && cursor !== first && cursor !== second) throw Error('Unknown synthetic cursor');
    const offset = cursor === second ? 50 : 0;
    return { items: items.slice(offset, offset + limit), total: items.length, pageCursor: offset ? second : first, nextCursor: offset + limit < items.length ? second : null, asOf };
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
    const read: Read = { path, search: url.searchParams.get('search'), state: url.searchParams.get('state'), cursor: url.searchParams.get('cursor'), variantId: url.searchParams.get('variantId'), limit: url.searchParams.get('limit'), key: request.headers()['idempotency-key'], csrf: request.headers()['x-csrf-token'] }; reads.push(read);
    if (path === '/auth/me') return reply(route, { user: actor, csrfToken: 'synthetic-stock-attention-csrf' });
    if (path === '/auth/status') return reply(route, { setupRequired: false });
    if (path === '/dashboard') return reply(route, { products: 1002, variants: 2004, stockUnits: 5000, availableUnits: 4000, openIssues: 0, pendingJobs: 0 });
    if (path === '/settings/status') return reply(route, { environment: 'local', payment: { mode: 'test' }, trendyol: { configured: false, writesEnabled: false } });
    if (path === '/sync/jobs' || path === '/users') return reply(route, { items: [] });
    if (path === '/products') {
      if (productStatus !== 200) return reply(route, { message: 'PRIVATE_STOCK_ATTENTION_MESSAGE' }, productStatus);
      const needle = read.search?.toLocaleLowerCase('tr-TR') ?? '';
      const filtered = products.filter(item => [item.name, ...item.variants.flatMap(v => [v.sku, v.barcode])].some(value => value.toLocaleLowerCase('tr-TR').includes(needle)));
      return reply(route, paged(filtered, 'products', read.cursor));
    }
    if (request.method() === 'GET' && path === '/orders/review') return reply(route, { items: [], total: 0, pageCursor: 'sales-review-fixture-page-one', nextCursor: null, asOf: '2026-10-02T08:00:00.000000Z', summary: { sales: 0, statuses: [] } });
    if (path === '/inventory/stock') {
      const state = read.state as StockState;
      if (read.limit !== '50' || read.search === null || read.search.length > 200 || !['all', 'unavailable', 'suspended', 'deficit'].includes(state)) { unexpected.push('stock-query'); return reply(route, { message: 'Invalid synthetic stock query' }, 400); }
      if (status !== 200) return reply(route, { message: 'PRIVATE_STOCK_ATTENTION_MESSAGE' }, status);
      if (firstConflict && read.cursor === null) { firstConflict = false; return reply(route, { code: 'STAFF_LIST_CHANGED', message: 'First-page conflict' }, 409); }
      if (conflict && read.cursor?.endsWith('.second')) { conflict = false; return reply(route, { code: 'STAFF_LIST_CHANGED', message: 'Membership changed' }, 409); }
      const needle = read.search.toLocaleLowerCase('tr-TR');
      const cohort = stock.filter(row => [row.productName, row.sku, row.barcode].some(value => value.toLocaleLowerCase('tr-TR').includes(needle)));
      const summary = { variants: cohort.length, unavailable: cohort.filter(row => matches(row, 'unavailable')).length, suspended: cohort.filter(row => matches(row, 'suspended')).length, deficit: cohort.filter(row => matches(row, 'deficit')).length };
      let response;
      try { response = { ...paged(cohort.filter(row => matches(row, state)), `${encodeURIComponent(read.search)}.${state}`, read.cursor), summary }; } catch { return reply(route, { message: 'Unknown synthetic stock cursor' }, 400); }
      if (fault === 'summary') Object.assign(response.summary, { privateCount: 999 });
      if (fault === 'derived' && response.items.length) response.items = [{ ...stockRow(1), productName: 'VALID_PREFIX_MUST_NOT_RENDER' }, { ...stockRow(2), available: 999, productName: 'INVALID_DERIVED_MUST_NOT_RENDER' }];
      if (fault === 'facet') response.items = [{ ...stockRow(1), productName: 'WRONG_FACET_MUST_NOT_RENDER' }];
      const scope = JSON.stringify([read.search, state]);
      if (delays.has(scope)) { delays.delete(scope); pending.push({ route, response: structuredClone(response), search: read.search, state }); return; }
      return reply(route, response);
    }
    if (path === '/inventory/movements') {
      if (read.variantId !== null && read.variantId !== deepId) { unexpected.push('foreign-history'); return reply(route, { message: 'Wrong history scope' }, 400); }
      const movements = read.variantId === deepId ? Array.from({ length: 55 }, (_, index) => ({ id: id(5, index + 1), variantId: deepId, productName: deepName, sku: opaqueSku, kind: 'manual_adjustment', delta: 1, reservedDelta: 0, allocatedDelta: 0, balanceAfter: -index, reference: null, reason: `DEEP exact history ${String(index + 1).padStart(3, '0')}`, createdAt: new Date(Date.UTC(2026, 9, 2, 8) - index * 60000).toISOString() })) : [];
      return reply(route, paged(movements, read.variantId ?? 'global', read.cursor));
    }
    if (['/orders', '/inventory/issues', '/audit'].includes(path)) return reply(route, paged([], path.slice(1), read.cursor));
    unexpected.push(path); return reply(route, { message: 'Unexpected synthetic read' }, 404);
  });
  return { actor, reads, writes, external, unexpected, stock, pending,
    fault: (value: Fault | null) => { fault = value; }, status: (value: number) => { status = value; }, productStatus: (value: number) => { productStatus = value; },
    conflictNext: () => { conflict = true; }, conflictFirst: () => { firstConflict = true; },
    delayNext: (search = '', state = 'all') => { delays.add(JSON.stringify([search, state])); },
    release: async (index: number) => { await reply(pending[index].route, pending[index].response).catch(() => {}); },
  };
}
async function open(page: Page) { await menu(page, 'Stok & hareketler').click(); await expect(panel(page)).toBeVisible(); }
async function verifyNoWrites(state: Awaited<ReturnType<typeof fixture>>) {
  expect(state.writes).toEqual([]); expect(state.external).toEqual([]); expect(state.unexpected).toEqual([]);
  expect(state.reads.every(read => read.key === undefined && read.csrf === undefined)).toBe(true);
  expect(state.reads.filter(read => read.path === '/inventory/stock').every(read => read.limit === '50')).toBe(true);
}

for (const role of ['admin', 'operator'] as const) test(`${role}: stock discovery covers more than the product page and preserves global overlapping counts while paging`, async ({ page }, testInfo) => {
  const state = await fixture(page, role); await page.goto('/'); await open(page); await expect(rows(page)).toHaveCount(50);
  for (const [label, count] of [['Tüm varyantlar', '62'], ['Web kullanılabilir adet yok', '31'], ['Askıda', '10'], ['Kapasite açığı', '11']]) await expect(filter(page, label).locator('strong')).toHaveText(count);
  if (role === 'admin') await testInfo.attach('synthetic-stock-global-counts', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
  await expect(panel(page)).toContainText('Satış bakiyesi'); await expect(panel(page)).toContainText('Web kullanılabilir adet stok kapasitesidir.'); await expect(panel(page)).toContainText('raftaki fiziksel adet farklı olabilir');
  await pager(page, 'sonraki sayfa').click(); await expect(rows(page)).toHaveCount(12); await expect(rows(page).filter({ hasText: opaqueSku })).toBeVisible(); await expect(panel(page)).toContainText('Taslak'); await expect(panel(page)).toContainText('Arşivde');
  await expect(filter(page, 'Tüm varyantlar').locator('strong')).toHaveText('62'); await expect(pager(page, 'sonraki sayfa')).toBeDisabled();
  await pager(page, 'önceki sayfa').click(); await expect(rows(page)).toHaveCount(50); await expect(rows(page).first().getByRole('heading')).toHaveText('Stock dress 1');
  const reads = state.reads.filter(read => read.path === '/inventory/stock'); expect(reads.map(read => read.cursor)).toEqual([null, 'synthetic..all.second', 'synthetic..all.first']);
  await menu(page, 'Genel bakış').click(); await expect(page.locator('.stats-grid')).toContainText('1.002'); await verifyNoWrites(state);
});

test('stock facets overlap across the full cohort, reset the cursor and preserve their unfiltered counts', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await open(page); await expect(rows(page)).toHaveCount(50); await pager(page, 'sonraki sayfa').click(); await expect(rows(page)).toHaveCount(12);
  for (const [label, selected, count] of [['Web kullanılabilir adet yok', 'unavailable', 31], ['Askıda', 'suspended', 10], ['Kapasite açığı', 'deficit', 11]] as const) {
    await filter(page, label).click(); await expect(filter(page, label)).toHaveAttribute('aria-pressed', 'true'); await expect(rows(page)).toHaveCount(count);
    await expect(filter(page, 'Tüm varyantlar').locator('strong')).toHaveText('62'); await expect(filter(page, 'Web kullanılabilir adet yok').locator('strong')).toHaveText('31');
    expect(state.reads.filter(read => read.path === '/inventory/stock').at(-1)).toMatchObject({ state: selected, cursor: null }); await expect(pager(page, 'önceki sayfa')).toBeDisabled();
  }
  await expect(rows(page).filter({ hasText: opaqueSku })).toBeVisible(); await verifyNoWrites(state);
});

test('literal Turkish mixed-case SKU search preserves spaces and wildcard-looking text without sibling variants', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await open(page); await expect(rows(page)).toHaveCount(50); await search(page).fill(opaqueSku);
  await expect(rows(page)).toHaveCount(1); await expect(rows(page).first()).toContainText(opaqueSku); await expect(panel(page)).not.toContainText('OTHER-SAME-PARENT');
  for (const [label, count] of [['Tüm varyantlar', '1'], ['Web kullanılabilir adet yok', '1'], ['Askıda', '0'], ['Kapasite açığı', '1']]) await expect(filter(page, label).locator('strong')).toHaveText(count);
  expect(state.reads.filter(read => read.path === '/inventory/stock').at(-1)).toMatchObject({ search: opaqueSku, state: 'all', cursor: null });
  await expect(search(page)).toHaveValue(opaqueSku); await expect(rows(page).first()).toContainText('opaque original'); await verifyNoWrites(state);
});

test('an off-product-page worklist row opens only its exact variant history and restores the live worklist trigger', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await open(page); await expect(rows(page)).toHaveCount(50); await pager(page, 'sonraki sayfa').click(); await expect(rows(page)).toHaveCount(12);
  const source = panel(page).locator(`button[data-stock-history-variant="${deepId}"]`); await source.focus(); await page.keyboard.press('Enter');
  await expect(history(page).getByRole('heading', { name: 'Seçili varyantın stok hareketleri', exact: true })).toBeFocused(); await expect(history(page).getByText('DEEP exact history 001', { exact: true })).toBeVisible();
  expect(state.reads.filter(read => read.path === '/inventory/movements' && read.variantId !== null).at(-1)).toMatchObject({ variantId: deepId, limit: '50' }); await expect(history(page)).toContainText(opaqueSku); await expect(history(page)).not.toContainText('8.589.934.589');
  await history(page).getByRole('button', { name: 'Seçili varyantın stok hareketleri: sonraki sayfa', exact: true }).click(); await expect(history(page).getByText('DEEP exact history 055', { exact: true })).toBeVisible();
  expect(state.reads.filter(read => read.path === '/inventory/movements' && read.variantId !== null).every(read => read.variantId === deepId && read.limit === '50')).toBe(true);
  await history(page).getByRole('button', { name: 'Tüm stok hareketleri', exact: true }).click(); await expect(history(page)).toHaveCount(0); await expect(source).toBeFocused(); await expect(rows(page)).toHaveCount(12); await verifyNoWrites(state);
});

test('refresh then rapid A-B-A search hides old rows and refuses the cloned late A snapshot', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await open(page); await expect(rows(page)).toHaveCount(50);
  state.delayNext(); await pager(page, 'listeyi yenile').click(); await expect.poll(() => state.pending.length).toBe(1); await expect(rows(page)).toHaveCount(0);
  state.stock[0].productName = 'FRESH current first row'; await search(page).fill('OTHER-SAME-PARENT'); await expect(rows(page)).toHaveCount(1); await expect(rows(page).first()).toContainText('OTHER-SAME-PARENT');
  await search(page).fill(''); await expect(rows(page)).toHaveCount(50); await expect(rows(page).first().getByRole('heading')).toHaveText('FRESH current first row');
  await state.release(0); await expect(rows(page).first().getByRole('heading')).toHaveText('FRESH current first row'); await expect(panel(page).getByText('Stock dress 1', { exact: true })).toHaveCount(0); await verifyNoWrites(state);
});

for (const fault of ['summary', 'derived', 'facet'] as const) test(`${fault}: a malformed successful stock response is wholly rejected and explicit read refresh recovers`, async ({ page }) => {
  const state = await fixture(page); state.fault(fault); await page.goto('/'); await open(page);
  if (fault === 'facet') await filter(page, 'Kapasite açığı').click();
  await expect(panel(page).getByRole('alert')).toContainText('Stok yanıtı doğrulanamadı'); await expect(rows(page)).toHaveCount(0); await expect(panel(page)).not.toContainText('MUST_NOT_RENDER');
  state.fault(null); await pager(page, 'listeyi yenile').click(); await expect(rows(page)).toHaveCount(fault === 'facet' ? 11 : 50);
  expect(state.reads.filter(read => read.path === '/inventory/stock').at(-1)?.cursor).toBeNull(); await verifyNoWrites(state);
});

test('invalid older-page derived stock cannot preserve a verified first-page prefix or mixed rows', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await open(page); await expect(rows(page)).toHaveCount(50); state.fault('derived');
  await pager(page, 'sonraki sayfa').click(); await expect(panel(page).getByRole('alert')).toContainText('Stok yanıtı doğrulanamadı'); await expect(rows(page)).toHaveCount(0); await expect(panel(page)).not.toContainText('MUST_NOT_RENDER');
  state.fault(null); await pager(page, 'listeyi yenile').click(); await expect(rows(page)).toHaveCount(50); expect(state.reads.filter(read => read.path === '/inventory/stock').at(-1)?.cursor).toBeNull(); await verifyNoWrites(state);
});

test('a stock membership conflict restarts the same literal search and state on the current first page', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await open(page); await search(page).fill('Stock'); await expect(rows(page)).toHaveCount(50); state.conflictNext();
  await pager(page, 'sonraki sayfa').click(); await expect(panel(page)).toContainText('Stok listesi değişti. Güncel kayıtlarla ilk sayfa açılıyor.'); await expect(rows(page)).toHaveCount(50);
  expect(state.reads.filter(read => read.path === '/inventory/stock').slice(-2).map(read => [read.search, read.state, read.cursor])).toEqual([['Stock', 'all', 'synthetic.Stock.all.second'], ['Stock', 'all', null]]);
  await expect(pager(page, 'önceki sayfa')).toBeDisabled(); await expect(search(page)).toHaveValue('Stock'); await verifyNoWrites(state);
});

test('a first-page 409 is an explicit error and never an automatic cursor retry loop', async ({ page }) => {
  const state = await fixture(page); state.conflictFirst(); await page.goto('/'); await open(page); await expect(panel(page).getByRole('alert')).toBeVisible(); await expect(rows(page)).toHaveCount(0);
  expect(state.reads.filter(read => read.path === '/inventory/stock')).toHaveLength(1); await pager(page, 'listeyi yenile').click(); await expect(rows(page)).toHaveCount(50); expect(state.reads.filter(read => read.path === '/inventory/stock')).toHaveLength(2); await verifyNoWrites(state);
});

for (const status of [401, 403]) test(`${status}: denied stock refresh hides verified rows and never displays private server text`, async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await open(page); await expect(rows(page)).toHaveCount(50); state.status(status); await pager(page, 'listeyi yenile').click();
  if (status === 401) { await expect(page.getByRole('button', { name: 'Giriş yap', exact: true })).toBeVisible(); await expect(panel(page)).toHaveCount(0); }
  else { await expect(panel(page).getByRole('alert')).toBeVisible(); await expect(rows(page)).toHaveCount(0); }
  await expect(page.getByText('PRIVATE_STOCK_ATTENTION_MESSAGE', { exact: true })).toHaveCount(0);
  if (status === 403) await expect(panel(page).getByText('Stock dress 1', { exact: true })).toHaveCount(0);
  else await expect(page.getByText('Stock dress 1', { exact: true })).toHaveCount(0);
  await verifyNoWrites(state);
});

for (const transition of ['actor', 'role'] as const) test(`${transition}: session replacement discards local filter draft and the delayed old stock scope`, async ({ page }) => {
  const state = await fixture(page, 'admin'); await page.goto('/'); await open(page); await search(page).fill('OTHER-SAME-PARENT'); await expect(rows(page)).toHaveCount(1);
  state.delayNext('OTHER-SAME-PARENT'); await pager(page, 'listeyi yenile').click(); await expect.poll(() => state.pending.length).toBe(1);
  state.productStatus(401); await productSearch(page).fill('Expired scope'); await expect(page.getByRole('button', { name: 'Giriş yap', exact: true })).toBeVisible(); await expect(panel(page)).toHaveCount(0);
  if (transition === 'actor') state.actor.id = id(9, 2); else state.actor.role = 'operator'; state.productStatus(200);
  await page.getByRole('button', { name: 'Bağlantı durumunu yeniden kontrol et', exact: true }).click(); await expect(page.locator('.app-shell')).toBeVisible(); await menu(page, 'Stok & hareketler').click(); await productSearch(page).fill('');
  await expect(search(page)).toHaveValue(''); await expect(rows(page)).toHaveCount(50); await expect(filter(page, 'Tüm varyantlar')).toHaveAttribute('aria-pressed', 'true');
  await state.release(0); await expect(rows(page)).toHaveCount(50); await expect(rows(page).first().getByRole('heading')).toHaveText('Stock dress 1'); await verifyNoWrites(state);
});

test('leaving inventory cancels a pending worklist read and reopening uses current records', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await open(page); await expect(rows(page)).toHaveCount(50); state.delayNext(); await pager(page, 'listeyi yenile').click(); await expect.poll(() => state.pending.length).toBe(1);
  await menu(page, 'Genel bakış').click(); await expect(panel(page)).toHaveCount(0); state.stock[0].productName = 'CURRENT after view re-entry'; await state.release(0); await expect(panel(page)).toHaveCount(0);
  await open(page); await expect(rows(page).first().getByRole('heading')).toHaveText('CURRENT after view re-entry'); await verifyNoWrites(state);
});

test('empty catalog and zero-match stock searches stay explicit rather than inventing zero-stock rows', async ({ page }) => {
  const state = await fixture(page); state.stock.splice(0); await page.goto('/'); await open(page); await expect(panel(page).getByRole('heading', { name: 'Henüz stok kaydı yok.', exact: true })).toBeVisible();
  await expect(filter(page, 'Tüm varyantlar').locator('strong')).toHaveText('0'); await search(page).fill('No such SKU'); await expect(panel(page).getByRole('heading', { name: 'Bu arama ve durum için varyant bulunamadı.', exact: true })).toBeVisible();
  await expect(rows(page)).toHaveCount(0); await expect(pager(page, 'sonraki sayfa')).toBeDisabled(); await verifyNoWrites(state);
});

test('360px keyboard stock review preserves signed arithmetic, opaque text and journals with no mutations', async ({ page }, testInfo) => {
  const state = await fixture(page); await page.setViewportSize({ width: 360, height: 800 }); await page.goto('/'); await open(page); await expect(rows(page)).toHaveCount(50);
  const keys = ['zentra.console.operations.v1', 'zentra.console.receipts.v1', 'zentra.console.prices.v1'];
  await page.evaluate(values => { sessionStorage.setItem(values[0], '{"unchanged":"stock worklist sentinel"}'); for (const key of values.slice(1)) sessionStorage.setItem(key, '{"version":1,"entries":[]}'); }, keys);
  const before = await page.evaluate(values => values.map(key => sessionStorage.getItem(key)), keys);
  await search(page).focus(); await search(page).fill(opaqueSku); await expect(rows(page)).toHaveCount(1); const row = rows(page).first();
  await expect(row.getByRole('heading')).toHaveText(deepName); await expect(row.locator('img,script')).toHaveCount(0); expect(await page.evaluate(() => Object.hasOwn(window, 'stockAttentionInjected'))).toBe(false);
  for (const [label, value] of [['Satış bakiyesi', '-2.147.483.648'], ['Web kullanılabilir adet', '0'], ['Kapasite açığı', '8.589.934.589']]) await expect(row.locator('dl > div').filter({ has: page.getByText(label, { exact: true }) }).locator('dd')).toHaveText(value);
  const button = row.getByRole('button', { name: /varyantının stok hareketlerini göster/ }); await button.focus(); await page.keyboard.press('Enter'); await expect(history(page).getByRole('heading', { name: 'Seçili varyantın stok hareketleri', exact: true })).toBeFocused(); await expect(history(page).getByText('DEEP exact history 001', { exact: true })).toBeVisible();
  const clear = history(page).getByRole('button', { name: 'Tüm stok hareketleri', exact: true }); await clear.focus(); await page.keyboard.press('Enter'); await expect(history(page)).toHaveCount(0); await expect(button).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360); expect(await button.evaluate(element => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
  expect((await new AxeBuilder({ page }).include('.stock-attention').analyze()).violations).toEqual([]);
  expect(await page.evaluate(values => values.map(key => sessionStorage.getItem(key)), keys)).toEqual(before); await verifyNoWrites(state);
  await testInfo.attach('synthetic-stock-360-review-after-history-clear', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
});
