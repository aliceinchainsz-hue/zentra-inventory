import { syntheticCompanyProfile } from './fixtures/company-profile';
import { unavailableLocalBackups } from './fixtures/local-backup-status';
import { test, expect, type Page, type Route } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

// Synthetic read-only route fixtures. No database, provider or payment is used.
const apiBase = process.env.ZENTRA_REAL_API_URL || 'http://127.0.0.1:4100/api';
const consoleOrigin = `http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT || 3000}`;
const asOf = '2026-10-02T08:00:00.000001Z';
const id = (kind: number, index = 1) => `${kind}0000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
type Sale = { id: string; channel: string; externalId: string | null; orderNumber: string; status: string; totalCents: number | null; createdAt: string };
type Read = { path: string; search: string | null; status: string | null; cursor: string | null; limit: string | null; actor: string; role: string; key: string | undefined; csrf: string | undefined };
type Deferred = { route: Route; body: unknown; read: Read };
const menu = (page: Page, name: string) => page.getByRole('navigation', { name: 'Ana menü', exact: true }).getByRole('button', { name, exact: true });
const list = (page: Page) => page.getByRole('region', { name: 'Satış inceleme görünümü', exact: true });
const rows = (page: Page) => list(page).locator('button[data-sale-id]');
const trigger = (page: Page, target: string) => list(page).locator(`button[data-sale-id="${target}"]`);
const detail = (page: Page) => page.getByRole('region', { name: 'Satış ayrıntısı', exact: true });
const search = (page: Page) => page.getByRole('textbox', { name: 'Sipariş numarası veya kanal ara', exact: true });
const status = (page: Page) => page.getByRole('combobox', { name: 'Satış durumu', exact: true });
const pager = (page: Page, action: string) => page.getByRole('button', { name: `Satışlar: ${action}`, exact: true });
const choice = (raw: string | null) => JSON.stringify(raw === null ? ['all'] : ['status', raw]);
const journalKeys = ['zentra.console.operations.v1', 'zentra.console.receipts.v1', 'zentra.console.prices.v1'];

function sale(index: number, raw = 'paid'): Sale {
  return { id: id(2, index), channel: raw === 'confirmed' ? 'trendyol' : 'website', externalId: raw === 'confirmed' ? `TY-${index}` : null, orderNumber: `SALE-${String(index).padStart(3, '0')}`, status: raw, totalCents: raw === 'confirmed' ? null : 10000, createdAt: '2026-10-02T07:00:00.123456Z' };
}
function saleDetail(value: Sale) {
  return { ...value, lines: [{ id: id(3), variantId: id(1), externalLineId: null, productName: 'Current İpek <img src=x onerror=window.salesInjected=true>', sku: 'CURRENT-%_SKU', barcode: '000Current', options: JSON.parse('{"size":"M","__proto__":"Opaque prototype option","color":"Siyah"}'), quantity: 1, unitPriceCents: 10000, appliedQuantity: 1, awaitingQuantity: 0, reservation: null }], movements: [{ id: id(4), variantId: id(1), productName: 'Signed ledger snapshot', sku: 'CURRENT-%_SKU', kind: 'web_sale', delta: -2, balanceAfter: -4, reservedDelta: -1, allocatedDelta: -3, reference: value.id, reason: 'Original movement <script>window.salesInjected=true</script>', createdAt: value.createdAt }] };
}

async function fixture(page: Page, role: 'admin' | 'operator' = 'operator') {
  const actor = { id: id(9), name: 'Synthetic sales staff', email: 'sales@example.invalid', role: role as string, active: true };
  const orders = [...Array.from({ length: 120 }, (_, i) => sale(i + 1)), ...Array.from({ length: 55 }, (_, i) => sale(i + 121, 'confirmed')), ...Array.from({ length: 60 }, (_, i) => sale(i + 176, 'needs_review')), sale(236, ''), sale(237, ''), sale(238, 'all'), sale(239, 'all'), sale(240, '__proto__'), sale(241, ' %_İnceleme '), sale(242, 'unknown-code'), sale(243, 'x'.repeat(201)), sale(244, 'PAID')];
  orders[240].orderNumber = ' İpek %_  ';
  const reads: Read[] = [], writes: string[] = [], external: string[] = [], unexpected: string[] = [], pendingLists: Deferred[] = [], pendingDetails: Deferred[] = [];
  let listFault: ((body: Record<string, unknown>) => unknown) | null = null, detailFault: ((body: ReturnType<typeof saleDetail>) => unknown) | null = null;
  let listStatus = 200, detailStatus = 200, dashboardStatus = 200, delayedList = false, delayedDetail = false, membershipConflict = false;
  const headers = { 'access-control-allow-origin': consoleOrigin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'Content-Type, X-CSRF-Token, Idempotency-Key', 'access-control-allow-methods': 'GET,OPTIONS' };
  const reply = (route: Route, body: unknown, responseStatus = 200) => route.fulfill({ status: responseStatus, json: body, headers });
  const apiUrl = new URL(apiBase);
  const token = (read: Read, offset: number) => Buffer.from(JSON.stringify([read.actor, read.role, read.search, read.status, read.limit, offset])).toString('base64url');
  function review(read: Read) {
    const needle = (read.search ?? '').toLocaleLowerCase('tr');
    const matched = orders.filter(item => [item.id, item.orderNumber, item.channel, item.externalId ?? ''].some(text => text.toLocaleLowerCase('tr').includes(needle)));
    const counts = new Map<string, number>(); for (const item of matched) counts.set(item.status, (counts.get(item.status) ?? 0) + 1);
    const selected = read.status === null ? matched : matched.filter(item => item.status === read.status);
    let offset = 0;
    if (read.cursor) {
      const cursor: unknown = JSON.parse(Buffer.from(read.cursor, 'base64url').toString('utf8'));
      if (!Array.isArray(cursor) || cursor.length !== 6 || JSON.stringify(cursor.slice(0, 5)) !== JSON.stringify([read.actor, read.role, read.search, read.status, read.limit]) || !Number.isSafeInteger(cursor[5]) || Number(cursor[5]) < 0) throw Error('CURSOR_SCOPE');
      offset = Number(cursor[5]);
    }
    return { items: selected.slice(offset, offset + 50), total: selected.length, pageCursor: token(read, offset), nextCursor: offset + 50 < selected.length ? token(read, offset + 50) : null, asOf, summary: { sales: matched.length, statuses: [...counts].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([status, count]) => ({ status, count })) } };
  }
  await page.route('**/*', async route => {
    if (await unavailableLocalBackups(route, apiBase, new URL(page.url()).origin)) return;
    if (await syntheticCompanyProfile(route, apiBase, new URL(page.url()).origin)) return;
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== apiUrl.origin || !url.pathname.startsWith(apiUrl.pathname + '/')) {
      if (url.origin === consoleOrigin && ['GET', 'HEAD'].includes(request.method())) return route.continue();
      external.push(request.url()); return route.abort('blockedbyclient');
    }
    const path = url.pathname.slice(apiUrl.pathname.length);
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (request.method() !== 'GET') { writes.push(path); return reply(route, { message: 'Unexpected synthetic mutation' }, 400); }
    const read: Read = { path, search: url.searchParams.get('search'), status: url.searchParams.get('status'), cursor: url.searchParams.get('cursor'), limit: url.searchParams.get('limit'), actor: actor.id, role: actor.role, key: request.headers()['idempotency-key'], csrf: request.headers()['x-csrf-token'] }; reads.push(read);
    if (path === '/auth/me') return reply(route, { user: actor, csrfToken: 'synthetic-sales-csrf' });
    if (path === '/auth/status') return reply(route, { setupRequired: false });
    if (path === '/dashboard') return dashboardStatus === 200 ? reply(route, { products: 1002, variants: 2004, stockUnits: 5000, availableUnits: 4000, openIssues: 0, pendingJobs: 0 }) : reply(route, { message: 'PRIVATE_SALES_MESSAGE' }, dashboardStatus);
    if (path === '/settings/status') return reply(route, { environment: 'local', payment: { mode: 'test' }, trendyol: { configured: false, writesEnabled: false } });
    if (path === '/sync/jobs' || path === '/users') return reply(route, { items: [] });
    if (path === '/orders/review') {
      if (membershipConflict && read.cursor) { membershipConflict = false; return reply(route, { code: 'STAFF_LIST_CHANGED', message: 'PRIVATE_SALES_MESSAGE' }, 409); }
      if (listStatus !== 200) return reply(route, { message: 'PRIVATE_SALES_MESSAGE', code: listStatus === 409 ? 'STAFF_LIST_CHANGED' : 'FORBIDDEN' }, listStatus);
      let body: Record<string, unknown>; try { body = review(read); } catch { return reply(route, { message: 'PRIVATE_SALES_MESSAGE' }, 400); }
      const result = listFault ? listFault(body) : body;
      if (delayedList) { delayedList = false; pendingLists.push({ route, body: structuredClone(result), read }); return; }
      return reply(route, result);
    }
    const operations=orders.find(item=>path===`/orders/${item.id}/operations`);
    if(operations)return reply(route,{saleId:operations.id,version:0,updatedAt:null,invoiceNumber:null,invoiceDate:null,shippingState:'not_prepared',carrier:null,trackingNumber:null,shippedDate:null});
    if (path.startsWith('/orders/')) {
      if (detailStatus !== 200) return reply(route, { message: 'PRIVATE_SALES_MESSAGE' }, detailStatus);
      const item = orders.find(item => path === `/orders/${item.id}`); if (!item) return reply(route, { message: 'Missing synthetic sale' }, 404);
      const original = saleDetail(item), body = detailFault ? detailFault(original) : original;
      if (delayedDetail) { delayedDetail = false; pendingDetails.push({ route, body: structuredClone(body), read }); return; }
      return reply(route, body);
    }
    if (path === '/inventory/stock') return reply(route, { items: [], total: 0, pageCursor: 'stock-fixture-page-one', nextCursor: null, asOf, summary: { variants: 0, unavailable: 0, suspended: 0, deficit: 0 } });
    if (['/products', '/inventory/movements', '/inventory/issues', '/audit'].includes(path)) return reply(route, { items: [], total: 0, pageCursor: 'synthetic.empty-page', nextCursor: null, asOf });
    unexpected.push(path); return reply(route, { message: 'Unexpected synthetic read' }, 404);
  });
  return { actor, orders, reads, writes, external, unexpected, pendingLists, pendingDetails,
    listFault: (value: typeof listFault) => { listFault = value; }, detailFault: (value: typeof detailFault) => { detailFault = value; },
    listStatus: (value: number) => { listStatus = value; }, detailStatus: (value: number) => { detailStatus = value; }, dashboardStatus: (value: number) => { dashboardStatus = value; },
    delayList: () => { delayedList = true; }, delayDetail: () => { delayedDetail = true; }, membershipConflict: () => { membershipConflict = true; },
    releaseList: async (index = 0) => { const item = pendingLists[index]; await reply(item.route, item.body).catch(() => {}); },
    releaseDetail: async (index = 0) => { const item = pendingDetails[index]; await reply(item.route, item.body).catch(() => {}); },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function sales(page: Page) { await menu(page, 'Satışlar').click(); await expect(rows(page).first()).toBeVisible(); }
async function verifyReadOnly(state: Fixture) {
  expect(state.writes).toEqual([]); expect(state.external).toEqual([]); expect(state.unexpected).toEqual([]);
  expect(state.reads.every(read => read.key === undefined && read.csrf === undefined)).toBe(true);
  expect(state.reads.filter(read => read.path === '/orders/review').every(read => read.limit === '50')).toBe(true);
  expect(state.reads.some(read => read.path === '/orders')).toBe(false);
}
async function currentReadSettled(page: Page) { await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))); }

for (const role of ['admin', 'operator'] as const) test(`${role}: older review sales are discoverable beyond 100 and partition counts precede status and page`, async ({ page }, testInfo) => {
  const state = await fixture(page, role); await page.goto('/'); await sales(page);
  await expect(rows(page)).toHaveCount(50); await expect(list(page).locator('.sales-review-counts')).toContainText('244 aramayla eşleşen satış');
  expect(await status(page).locator('option').evaluateAll(elements => elements.map(element => (element as HTMLOptionElement).value))).toContain(choice('paid'));
  const summary = await list(page).locator('.sales-review-counts').innerText();
  if (role === 'admin') await testInfo.attach('synthetic-sales-review-global', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
  await status(page).selectOption(choice('needs_review')); await expect(trigger(page, id(2, 176))).toBeVisible();
  await expect(list(page).locator('.sales-review-counts')).toHaveText(summary, { useInnerText: true }); await expect(pager(page, 'sonraki sayfa')).toBeEnabled();
  await pager(page, 'sonraki sayfa').click(); await expect(rows(page)).toHaveCount(10); await expect(trigger(page, id(2, 235))).toBeVisible();
  await expect(list(page).locator('.sales-review-counts')).toHaveText(summary, { useInnerText: true });
  await trigger(page, id(2, 235)).click(); await expect(detail(page)).toContainText(id(2, 235)); await pager(page, 'önceki sayfa').click();
  await expect(trigger(page, id(2, 176))).toBeVisible(); await expect(detail(page)).toContainText(id(2, 235));
  expect(state.reads.filter(read => read.path === '/orders/review').slice(-2).map(read => read.status)).toEqual(['needs_review', 'needs_review']);
  await verifyReadOnly(state);
});

test('omitted All differs from raw empty/all/prototype statuses and paid differs from confirmed', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await sales(page);
  expect(state.reads.filter(read => read.path === '/orders/review').at(-1)?.status).toBeNull();
  const global = await list(page).locator('.sales-review-counts').innerText();
  for (const [raw, count] of [['paid', 120], ['PAID', 1], ['confirmed', 55], ['', 2], ['all', 2], ['__proto__', 1], [' %_İnceleme ', 1]] as const) {
    await status(page).selectOption(choice(raw)); await expect(rows(page)).toHaveCount(Math.min(50, count));
    expect(state.reads.filter(read => read.path === '/orders/review').at(-1)).toMatchObject({ status: raw, cursor: null, search: '' });
    await expect(list(page).locator('.sales-review-counts')).toHaveText(global, { useInnerText: true });
    const expectedIds = state.orders.filter(item => item.status === raw).slice(0, 50).map(item => item.id);
    expect(await rows(page).evaluateAll(elements => elements.map(element => (element as HTMLElement).dataset.saleId))).toEqual(expectedIds);
    if (raw === 'confirmed') await expect(list(page).getByRole('cell', { name: 'Bilinmiyor', exact: true }).first()).toBeVisible();
    if (raw === 'paid') await expect(list(page).getByRole('cell', { name: 'Ödendi', exact: true }).first()).toBeVisible();
    if (raw === 'PAID') { await expect(list(page).getByRole('cell', { name: '"PAID"', exact: true })).toBeVisible(); await expect(list(page).getByRole('cell', { name: 'Ödendi', exact: true })).toHaveCount(0); }
  }
  const long = status(page).getByRole('option').filter({ hasText: 'x'.repeat(201) }); await expect(long).toHaveJSProperty('disabled', true);
  await status(page).selectOption(choice(null)); await expect(rows(page)).toHaveCount(50); expect(state.reads.filter(read => read.path === '/orders/review').at(-1)?.status).toBeNull(); await verifyReadOnly(state);
});

test('Turkish spaces and percent/underscore search are literal and apply before status counts', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await sales(page); const raw = ' İpek %_  '; await search(page).fill(raw);
  await expect(trigger(page, id(2, 241))).toBeVisible(); await expect(rows(page)).toHaveCount(1); await expect(list(page).locator('.sales-review-counts')).toContainText('1 aramayla eşleşen satış');
  expect(state.reads.filter(read => read.path === '/orders/review').at(-1)).toMatchObject({ search: raw, status: null, cursor: null });
  await status(page).selectOption(choice(' %_İnceleme ')); await expect(trigger(page, id(2, 241))).toBeVisible();
  expect(state.reads.filter(read => read.path === '/orders/review').at(-1)?.status).toBe(' %_İnceleme '); await verifyReadOnly(state);
});

test('status changes discard prior scoped cursors and a rejected scope read has a fixed explicit error', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await sales(page); await pager(page, 'sonraki sayfa').click(); await expect(trigger(page, id(2, 51))).toBeVisible();
  const oldCursor = state.reads.filter(read => read.path === '/orders/review').at(-1)?.cursor; expect(oldCursor).not.toBeNull();
  await status(page).selectOption(choice('confirmed')); await expect(trigger(page, id(2, 121))).toBeVisible();
  expect(state.reads.filter(read => read.path === '/orders/review').at(-1)).toMatchObject({ status: 'confirmed', cursor: null });
  state.listStatus(400); await pager(page, 'listeyi yenile').click(); await expect(list(page).getByRole('alert')).toHaveText('Satış görünümü yüklenemedi. Listeyi yenileyin.'); await expect(rows(page)).toHaveCount(0);
  await expect(page.getByText('PRIVATE_SALES_MESSAGE')).toHaveCount(0); state.listStatus(200); await pager(page, 'listeyi yenile').click(); await expect(trigger(page, id(2, 121))).toBeVisible(); await verifyReadOnly(state);
});

test('membership 409 resets only the sales page with the same query/status and retains selected detail', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await sales(page); await status(page).selectOption(choice('needs_review')); await expect(trigger(page, id(2, 176))).toBeVisible();
  await trigger(page, id(2, 176)).click(); await expect(detail(page)).toContainText('CURRENT-%_SKU'); state.membershipConflict(); await pager(page, 'sonraki sayfa').click();
  await expect(list(page).getByText('Satış listesi değişti. Güncel kayıtlarla ilk sayfa açılıyor.', { exact: true })).toBeVisible(); await expect(trigger(page, id(2, 176))).toBeVisible(); await expect(pager(page, 'önceki sayfa')).toBeDisabled();
  expect(state.reads.filter(read => read.path === '/orders/review').slice(-2).map(read => [read.status, read.search, read.cursor === null])).toEqual([['needs_review', '', false], ['needs_review', '', true]]);
  await expect(detail(page)).toContainText('CURRENT-%_SKU'); await verifyReadOnly(state);
});

test('first-page 409 is an explicit error without an automatic retry loop', async ({ page }) => {
  const state = await fixture(page); state.listStatus(409); await page.goto('/'); await menu(page, 'Satışlar').click();
  await expect(list(page).getByRole('alert')).toHaveText('Satış görünümü yüklenemedi. Listeyi yenileyin.'); await expect(rows(page)).toHaveCount(0); await currentReadSettled(page);
  expect(state.reads.filter(read => read.path === '/orders/review')).toHaveLength(1); state.listStatus(200); await pager(page, 'listeyi yenile').click(); await expect(rows(page)).toHaveCount(50); await verifyReadOnly(state);
});

test('selected off-page sale remains independent of search/status and reads preserve journal bytes', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await sales(page);
  await page.evaluate(keys => { keys.forEach((key, i) => sessionStorage.setItem(key, JSON.stringify({ preserved: i, marker: 'opaque-existing-journal' }))); }, journalKeys);
  const before = await page.evaluate(keys => keys.map(key => sessionStorage.getItem(key)), journalKeys);
  await trigger(page, id(2, 1)).click(); await expect(detail(page)).toContainText('CURRENT-%_SKU'); const detailReads = state.reads.filter(read => read.path === `/orders/${id(2, 1)}`).length;
  await search(page).fill('SALE-235'); await expect(trigger(page, id(2, 235))).toBeVisible(); await status(page).selectOption(choice('needs_review')); await expect(trigger(page, id(2, 235))).toBeVisible();
  await expect(detail(page)).toContainText(id(2, 1)); expect(state.reads.filter(read => read.path === `/orders/${id(2, 1)}`)).toHaveLength(detailReads);
  await detail(page).getByRole('button', { name: 'Ayrıntıyı kapat', exact: true }).click(); await expect(detail(page)).toHaveCount(0); await expect(list(page).getByRole('heading', { name: 'Satış kayıtları', exact: true })).toBeFocused();
  expect(await page.evaluate(keys => keys.map(key => sessionStorage.getItem(key)), journalKeys)).toEqual(before); await verifyReadOnly(state);
});

test('valid external unknowns, zero price, opaque options and signed historical movements are preserved', async ({ page }) => {
  const state = await fixture(page); state.detailFault(body => ({ ...body, lines: [{ ...body.lines[0], variantId: null, productName: null, sku: null, barcode: null, quantity: null, unitPriceCents: 0, appliedQuantity: 3, awaitingQuantity: 5 }] }));
  await page.goto('/'); await sales(page); await trigger(page, id(2, 1)).click(); await expect(detail(page).getByRole('cell', { name: '₺0,00', exact: true })).toBeVisible();
  await expect(detail(page)).toContainText('Ürün eşlemesi yok'); await expect(detail(page)).toContainText('SKU bilinmiyor'); await expect(detail(page)).toContainText('Bilinmiyor'); await expect(detail(page)).toContainText('Opaque prototype option');
  await expect(detail(page).getByRole('cell', { name: '-2', exact: true })).toBeVisible(); await expect(detail(page)).toContainText('Web: -1 · Kanal: -3'); await expect(detail(page).getByRole('alert')).toHaveCount(0); await verifyReadOnly(state);
});

test('malformed partitions, arrays, selected statuses and dates hide the whole page with a safe error', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await sales(page);
  const faults = [
    (body: Record<string, unknown>) => ({ ...body, summary: { sales: 244, statuses: [{ status: 'paid', count: 243 }] } }),
    (body: Record<string, unknown>) => ({ ...body, items: null }),
    (body: Record<string, unknown>) => ({ ...body, items: [{ ...sale(1), createdAt: 'not-a-date' }] }),
    (body: Record<string, unknown>) => ({ ...body, items: [{ ...sale(1), totalCents: [10000] }] }),
  ];
  for (const fault of faults) {
    state.listFault(fault); await pager(page, 'listeyi yenile').click(); await expect(list(page).getByRole('alert')).toHaveText('Liste yanıtı doğrulanamadı. Yenileyerek tekrar deneyin.'); await expect(rows(page)).toHaveCount(0); await expect(list(page).locator('.sales-review-counts')).toHaveCount(0); await expect(page.locator('.app-shell')).toBeVisible();
    state.listFault(null); await pager(page, 'listeyi yenile').click(); await expect(rows(page)).toHaveCount(50);
  }
  await status(page).selectOption(choice('confirmed')); await expect(trigger(page, id(2, 121))).toBeVisible(); state.listFault(body => ({ ...body, items: [sale(1, 'paid')] })); await pager(page, 'listeyi yenile').click();
  await expect(list(page).getByRole('alert')).toHaveText('Liste yanıtı doğrulanamadı. Yenileyerek tekrar deneyin.'); await expect(rows(page)).toHaveCount(0); await verifyReadOnly(state);
});

test('malformed or foreign details refuse every cohort and retain a retryable safe error without stale rows', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await sales(page); await trigger(page, id(2, 1)).click(); await expect(detail(page)).toContainText('CURRENT-%_SKU');
  const faults: Array<(body: ReturnType<typeof saleDetail>) => unknown> = [
    body => ({ ...body, id: id(2, 2) }), body => ({ ...body, id: 'malformed-id' }), body => ({ ...body, lines: null }), body => ({ ...body, movements: {} }),
    body => ({ ...body, createdAt: 'not-a-date' }), body => ({ ...body, totalCents: [10000] }),
    body => ({ ...body, lines: [{ ...body.lines[0], options: [] }] }), body => ({ ...body, lines: [{ ...body.lines[0], quantity: -1 }] }),
  ];
  for (const fault of faults) {
    state.detailFault(fault); await detail(page).getByRole('button', { name: 'Ayrıntıyı yenile', exact: true }).click();
    await expect(detail(page).getByRole('alert')).toHaveText('Satış ayrıntısı doğrulanamadı. Ayrıntıyı yenileyin.'); await expect(detail(page).getByText('CURRENT-%_SKU', { exact: true })).toHaveCount(0); await expect(detail(page).locator('table')).toHaveCount(0); await expect(page.locator('.app-shell')).toBeVisible();
    state.detailFault(null); await detail(page).getByRole('button', { name: 'Ayrıntıyı yenile', exact: true }).click(); await expect(detail(page)).toContainText('CURRENT-%_SKU');
  }
  await verifyReadOnly(state);
});

test('query ABA ignores a cloned delayed old result even when the same literal search returns', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await sales(page); state.delayList(); await search(page).fill('SALE-001'); await expect.poll(() => state.pendingLists.length).toBe(1);
  state.orders[0].orderNumber = 'SALE-001 CURRENT'; await search(page).fill('SALE-002'); await expect(trigger(page, id(2, 2))).toBeVisible(); await search(page).fill('SALE-001'); await expect(trigger(page, id(2, 1))).toHaveText('SALE-001 CURRENT');
  await state.releaseList(); await currentReadSettled(page); await expect(trigger(page, id(2, 1))).toHaveText('SALE-001 CURRENT'); await expect(rows(page)).toHaveCount(1); await verifyReadOnly(state);
});

test('detail ABA and close ignore delayed old detail packets after a new selection or unmount', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await sales(page); state.delayDetail(); await trigger(page, id(2, 1)).click(); await expect.poll(() => state.pendingDetails.length).toBe(1);
  state.detailFault(body => ({ ...body, lines: [{ ...body.lines[0], sku: 'NEWEST-DETAIL-SKU' }], movements: body.movements.map(movement => ({ ...movement, sku: 'NEWEST-DETAIL-SKU' })) })); await trigger(page, id(2, 2)).click(); await expect(detail(page)).toContainText('NEWEST-DETAIL-SKU'); await trigger(page, id(2, 1)).click(); await expect(detail(page)).toContainText('NEWEST-DETAIL-SKU');
  await state.releaseDetail(); await currentReadSettled(page); await expect(detail(page)).toContainText('NEWEST-DETAIL-SKU'); await expect(detail(page)).not.toContainText('CURRENT-%_SKU');
  state.delayDetail(); await detail(page).getByRole('button', { name: 'Ayrıntıyı yenile', exact: true }).click(); await expect.poll(() => state.pendingDetails.length).toBe(2); await detail(page).getByRole('button', { name: 'Ayrıntıyı kapat', exact: true }).click(); await state.releaseDetail(1); await currentReadSettled(page); await expect(detail(page)).toHaveCount(0); await verifyReadOnly(state);
});

for (const transition of ['actor', 'role'] as const) test(`${transition}: expired session erases selected detail and rejects delayed old-scope replies`, async ({ page }) => {
  const state = await fixture(page, 'admin'); await page.goto('/'); await sales(page); await pager(page, 'sonraki sayfa').click(); await expect(trigger(page, id(2, 51))).toBeVisible();
  expect(state.reads.filter(read => read.path === '/orders/review').at(-1)?.cursor).not.toBeNull(); await trigger(page, id(2, 51)).click(); await expect(detail(page)).toContainText('CURRENT-%_SKU');
  state.delayDetail(); await detail(page).getByRole('button', { name: 'Ayrıntıyı yenile', exact: true }).click(); await expect.poll(() => state.pendingDetails.length).toBe(1);
  state.dashboardStatus(401); await page.locator('.page-heading').getByRole('button', { name: 'Yenile', exact: true }).click(); await expect(page.getByRole('button', { name: 'Giriş yap', exact: true })).toBeVisible(); await expect(detail(page)).toHaveCount(0);
  if (transition === 'actor') state.actor.id = id(9, 2); else state.actor.role = 'operator'; state.dashboardStatus(200);
  await page.getByRole('button', { name: 'Bağlantı durumunu yeniden kontrol et', exact: true }).click(); await expect(page.locator('.app-shell')).toBeVisible(); await menu(page, 'Satışlar').click(); await expect(rows(page)).toHaveCount(50); await expect(status(page)).toHaveValue(choice(null)); await expect(detail(page)).toHaveCount(0);
  await state.releaseDetail(); await currentReadSettled(page); await expect(detail(page)).toHaveCount(0); await expect(page.getByText('CURRENT-%_SKU', { exact: true })).toHaveCount(0);
  expect(state.reads.filter(read => read.path === '/orders/review').at(-1)).toMatchObject({ actor: state.actor.id, role: state.actor.role, cursor: null }); await verifyReadOnly(state);
});

test('list 403 and detail 403 hide cached data and never display a private server message', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await sales(page); await trigger(page, id(2, 1)).click(); await expect(detail(page)).toContainText('CURRENT-%_SKU');
  state.detailStatus(403); await detail(page).getByRole('button', { name: 'Ayrıntıyı yenile', exact: true }).click(); await expect(detail(page).getByRole('alert')).toHaveText('Satış ayrıntısını okumaya yetkiniz yok. Oturumunuzu ve yetkinizi kontrol edin.'); await expect(detail(page).locator('table')).toHaveCount(0);
  state.listStatus(403); await pager(page, 'listeyi yenile').click(); await expect(list(page).getByRole('alert')).toHaveText('Satış görünümünü okumaya yetkiniz yok. Oturumunuzu ve yetkinizi kontrol edin.'); await expect(rows(page)).toHaveCount(0); await expect(list(page).locator('.sales-review-counts')).toHaveCount(0); await expect(page.getByText('PRIVATE_SALES_MESSAGE')).toHaveCount(0); await verifyReadOnly(state);
});

test('401 detail loss returns to login and removes the entire private sale surface', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await sales(page); await trigger(page, id(2, 1)).click(); await expect(detail(page)).toContainText('CURRENT-%_SKU');
  state.detailStatus(401); await detail(page).getByRole('button', { name: 'Ayrıntıyı yenile', exact: true }).click(); await expect(page.getByRole('button', { name: 'Giriş yap', exact: true })).toBeVisible(); await expect(page.locator('.app-shell')).toHaveCount(0); await expect(detail(page)).toHaveCount(0); await verifyReadOnly(state);
});

test('360px sales review is keyboard reachable, escapes metadata, restores focus and passes Axe', async ({ page }, testInfo) => {
  const state = await fixture(page); await page.setViewportSize({ width: 360, height: 800 }); await page.goto('/'); await sales(page);
  const next = pager(page, 'sonraki sayfa'); await next.focus(); await page.keyboard.press('Enter'); await expect(trigger(page, id(2, 51))).toBeVisible(); await expect(next).toBeFocused();
  expect(await next.evaluate(element => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44); await trigger(page, id(2, 51)).focus(); await page.keyboard.press('Enter'); await expect(detail(page).getByRole('heading', { name: 'Satış ayrıntısı', exact: true })).toBeFocused();
  await expect(detail(page)).toContainText('Current İpek <img src=x onerror=window.salesInjected=true>'); await expect(detail(page).locator('img,script')).toHaveCount(0); expect(await page.evaluate(() => Object.hasOwn(window, 'salesInjected'))).toBe(false);
  const lineScroll = detail(page).getByRole('region', { name: 'Kaydedilen satış satırları', exact: true }); await lineScroll.focus(); await expect(lineScroll).toBeFocused();
  const left = await lineScroll.evaluate(element => element.scrollLeft); await page.keyboard.press('ArrowRight'); await expect.poll(() => lineScroll.evaluate(element => element.scrollLeft)).toBeGreaterThan(left);
  const right = await lineScroll.evaluate(element => element.scrollLeft); await page.keyboard.press('ArrowLeft'); await expect.poll(() => lineScroll.evaluate(element => element.scrollLeft)).toBeLessThan(right);
  await page.keyboard.press('Tab'); await expect(detail(page).getByRole('region', { name: 'Satışla ilişkili stok hareketleri', exact: true })).toBeFocused();
  const detailAccessibility = await new AxeBuilder({ page }).analyze(); expect(detailAccessibility.violations).toEqual([]);
  await detail(page).getByRole('button', { name: 'Ayrıntıyı kapat', exact: true }).click(); await expect(detail(page)).toHaveCount(0); await expect(trigger(page, id(2, 51))).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await testInfo.attach('synthetic-sales-review-mobile', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
  const accessibility = await new AxeBuilder({ page }).analyze(); expect(accessibility.violations).toEqual([]); await verifyReadOnly(state);
});
