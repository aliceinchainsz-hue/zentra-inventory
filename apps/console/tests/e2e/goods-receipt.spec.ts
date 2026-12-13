import { syntheticCompanyProfile } from './fixtures/company-profile';
import { unavailableLocalBackups } from './fixtures/local-backup-status';
import { test, expect, type Page, type Route } from '@playwright/test';
import { actorId, fixtureId, fixtureHash, lookupItem, receiptResult } from '../receipt-fixture';
import type { ReceiptBody, ReceiptIntent, ReceiptLookup, ReceiptResult } from '../../lib/receipt-contract';

// Synthetic route fixtures only. These definitions never write to the normal database.
const apiBase = process.env.ZENTRA_REAL_API_URL || 'http://127.0.0.1:4100/api';
const consoleOrigin = `http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT || 3000}`;
const journalName = 'zentra.console.receipts.v1';
const reason = 'Delivery checked together';
type Write = { body: ReceiptBody; key: string; csrf: string | undefined };
type Mode = 'normal' | 'lost' | 'malformed' | 'wrong-actor' | 'wrong-quantity' | 'changed' | 'limit' | 'conflict' | 'expired';

async function fixture(page: Page, mode: Mode = 'normal', role: 'admin' | 'operator' = 'admin') {
  const items = Array.from({ length: 31 }, (_, index) => lookupItem(index + 1));
  const writes: Write[] = [], reads: { path: string; kind: string | null; value: string | null; key: string | undefined; url: string }[] = [];
  const committed = new Map<string, ReceiptResult>();
  let attemptStatus = 200, delayed: Route | null = null, delayValue: string | null = null;
  let lookupOverride: unknown = undefined;
  const headers = { 'access-control-allow-origin': consoleOrigin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'Content-Type, X-CSRF-Token, Idempotency-Key', 'access-control-allow-methods': 'GET,POST,OPTIONS' };
  const reply = (route: Route, json: unknown, status = 200) => route.fulfill({ status, json, headers });
  const pageData = { items: [], total: 0, pageCursor: 'synthetic.receipt.page1', nextCursor: null, asOf: '2026-10-02T12:00:00.000001Z' };
  await page.route(`${apiBase}/**`, async route => {
    if (await unavailableLocalBackups(route, apiBase, new URL(page.url()).origin)) return;
    if (await syntheticCompanyProfile(route, apiBase, new URL(page.url()).origin)) return;
    const request = route.request(), url = new URL(request.url()), path = url.pathname.replace('/api', '');
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (request.method() === 'GET' && path === '/orders/review') return reply(route, { items: [], total: 0, pageCursor: 'sales-review-fixture-page-one', nextCursor: null, asOf: '2026-10-02T08:00:00.000000Z', summary: { sales: 0, statuses: [] } });
    if (request.method() === 'GET' && path === '/inventory/stock') return route.fulfill({ status: 200, json: { items: [], total: 0, pageCursor: 'stock-fixture-page-one', nextCursor: null, asOf: '2026-10-02T08:00:00.000000Z', summary: { variants: 0, unavailable: 0, suspended: 0, deficit: 0 } }, headers });
    if (request.method() === 'POST' && path === '/inventory/receipts') {
      const body = request.postDataJSON() as ReceiptBody, key = request.headers()['idempotency-key'];
      writes.push({ body, key, csrf: request.headers()['x-csrf-token'] });
      const intent: ReceiptIntent = { reason: body.reason, lines: body.lines.map(({ variantId, quantity }) => ({ variantId, quantity })) };
      const result = receiptResult(intent, key, actorId, items);
      if (writes.length === 1 && mode === 'conflict') return reply(route, { message: 'Synthetic conflicting key', code: 'IDEMPOTENCY_CONFLICT' }, 409);
      if (writes.length === 1 && (mode === 'changed' || mode === 'limit')) {
        items[0] = { ...items[0], inventoryVersion: 8, reviewToken: 'b'.repeat(64) };
        return reply(route, { message: 'Synthetic review changed', code: mode === 'changed' ? 'RECEIPT_REVIEW_CHANGED' : 'RECEIPT_LIMIT_EXCEEDED' }, 409);
      }
      if (writes.length === 1 && mode === 'expired') return reply(route, { message: 'Synthetic session expired', code: 'UNAUTHORIZED' }, 401);
      if (!committed.has(key)) committed.set(key, result);
      if (writes.length === 1 && mode === 'lost') return reply(route, { message: 'Synthetic reply lost after commit' }, 503);
      if (writes.length === 1 && mode === 'malformed') return reply(route, { ...result, lines: [null] });
      if (writes.length === 1 && mode === 'wrong-actor') return reply(route, { ...result, actorId: fixtureId(9, 99) });
      if (writes.length === 1 && mode === 'wrong-quantity') return reply(route, { ...result, lines: result.lines.map(line => ({ ...line, quantity: line.quantity + 1 })) });
      return reply(route, committed.get(key), 201);
    }
    if (request.method() !== 'GET') return reply(route, { message: 'Unexpected synthetic write' }, 400);
    const kind = url.searchParams.get('kind'), value = url.searchParams.get('value'), key = request.headers()['idempotency-key'];
    reads.push({ path, kind, value, key, url: request.url() });
    if (path === '/auth/me') return reply(route, { user: { id: actorId, name: 'Receipt staff', email: 'receipt@example.invalid', role, active: true }, csrfToken: 'synthetic-receipt-csrf' });
    if (path === '/auth/status') return reply(route, { setupRequired: false });
    if (path === '/dashboard') return reply(route, { products: 0, variants: 0, stockUnits: 0, availableUnits: 0, openIssues: 0, pendingJobs: 0 });
    if (path === '/settings/status') return reply(route, { environment: 'local', payment: { mode: 'test' }, trendyol: { configured: false, writesEnabled: false } });
    if (path === '/sync/jobs' || path === '/users') return reply(route, { items: [] });
    if (['/products', '/orders', '/inventory/movements', '/inventory/issues', '/audit'].includes(path)) return reply(route, pageData);
    if (path === '/inventory/lookup') {
      if (delayValue === value) { delayed = route; return; }
      const item = items.find(item => kind === 'id' ? item.variantId === value : kind === 'sku' ? item.sku === value : item.barcode === value);
      if (lookupOverride !== undefined) return reply(route, { item: lookupOverride });
      return item ? reply(route, { item }) : reply(route, { message: 'No exact synthetic match' }, 404);
    }
    if (path === '/inventory/receipts/attempt') {
      if (attemptStatus !== 200) return reply(route, { message: 'Synthetic no result yet' }, attemptStatus);
      const result = committed.get(key ?? '');
      return reply(route, result ? { state: 'committed', actorId, idempotencyKey: key, result } : { state: 'unconfirmed', actorId, idempotencyKey: key });
    }
    return reply(route, { message: `Unexpected synthetic read ${path}` }, 404);
  });
  return { items, writes, reads, committed, setAttemptStatus: (status: number) => { attemptStatus = status; },
    overrideLookup: (value: unknown) => { lookupOverride = value; }, delay: (value: string) => { delayValue = value; },
    releaseDelayed: async (item: ReceiptLookup) => { delayValue = null; if (delayed) await reply(delayed, { item }).catch(() => {}); } };
}

const modal = (page: Page) => page.locator('.receipt-modal');
const scanner = (page: Page) => modal(page).locator('.receipt-lookup input');
const quantity = (page: Page, index = 0) => modal(page).locator('.receipt-line input').nth(index);
const journal = (page: Page) => page.evaluate(name => JSON.parse(sessionStorage.getItem(name) ?? '{"version":1,"entries":[]}'), journalName);
async function launch(page: Page, recovery = false) {
  await page.locator('.sidebar nav').getByRole('button').nth(2).click();
  await page.getByRole('button', { name: recovery ? 'Mal kabulünü kontrol et' : 'Mal kabulü başlat', exact: true }).click();
  await expect(modal(page)).toBeVisible();
}
async function scan(page: Page, item: ReceiptLookup, kind: 'sku' | 'barcode' = 'barcode') {
  await modal(page).getByLabel('Arama türü').selectOption(kind);
  await scanner(page).fill(item[kind]); await scanner(page).press('Enter');
  await expect(scanner(page)).toHaveValue('');
}
async function review(page: Page, text = reason) {
  await modal(page).getByLabel('Ortak mal kabulü gerekçesi').fill(text);
  await modal(page).getByRole('button', { name: 'Mal kabulünü gözden geçir', exact: true }).click();
  await expect(modal(page).getByRole('heading', { name: 'Mal kabulünü gözden geçirin' })).toBeFocused();
}
const confirm = (page: Page) => modal(page).getByRole('button', { name: 'Mal kabulünü onayla', exact: true }).click();
const retry = (page: Page) => modal(page).getByRole('button', { name: 'Aynı mal kabulünü yeniden gönder', exact: true }).click();

test('scanner input, repeated variant and explicit review produce one atomic multi-line receipt', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await launch(page);
  await scan(page, state.items[0], 'sku'); await scan(page, state.items[0], 'barcode');
  await expect(quantity(page)).toHaveValue('2'); await scan(page, state.items[1]); await quantity(page, 1).fill('5');
  await review(page, `  ${reason}  `); expect(state.writes).toHaveLength(0);
  await expect(modal(page)).toContainText('Toplam 7 gelen adet');
  await confirm(page); await expect(modal(page).getByRole('heading', { name: 'Mal kabulü kaydedildi' })).toBeVisible();
  expect(state.writes).toHaveLength(1); expect(state.writes[0].csrf).toBe('synthetic-receipt-csrf');
  expect(state.writes[0].body).toEqual({ reason, lines: [{ variantId: state.items[0].variantId, quantity: 2, inventoryVersion: 7, reviewToken: 'a'.repeat(64) }, { variantId: state.items[1].variantId, quantity: 5, inventoryVersion: 7, reviewToken: 'a'.repeat(64) }] });
  expect(state.reads.some(read => read.kind === 'sku' && read.value === ' MiXeD-SKU ')).toBe(true);
  await expect(modal(page)).toContainText('Kaydedilen bakiye -7 → -5');
  expect((await journal(page)).entries).toEqual([]);
});

for (const mode of ['lost', 'malformed', 'wrong-actor', 'wrong-quantity'] as const) {
  test(`${mode}: a lost or invalid authoritative reply retains the locked intent and retries the same key`, async ({ page }) => {
    const state = await fixture(page, mode); await page.goto('/'); await launch(page); await scan(page, state.items[0]); await review(page); await confirm(page);
    await expect(modal(page).getByRole('alert')).toBeVisible(); await expect(modal(page).getByRole('heading', { name: 'Mal kabulü kaydedildi' })).toHaveCount(0);
    expect((await journal(page)).entries).toHaveLength(1);
    await retry(page); await expect(modal(page).getByRole('heading', { name: 'Mal kabulü kaydedildi' })).toBeVisible();
    expect(state.writes).toHaveLength(2); expect(state.writes[1]).toEqual(state.writes[0]);
    expect((await journal(page)).entries).toEqual([]);
  });
}

test('F5 committed recovery validates the full receipt via header-only key without a second write', async ({ page }) => {
  const state = await fixture(page, 'lost'); await page.goto('/'); await launch(page); await scan(page, state.items[0]); await review(page); await confirm(page);
  await expect(modal(page).getByRole('alert')).toBeVisible(); const saved = (await journal(page)).entries[0];
  expect(Object.keys(saved).sort()).toEqual(['actorId', 'key', 'reviewRequired', 'signature']);
  expect(saved.signature).toBe(fixtureHash(actorId, { reason, lines: [{ variantId: state.items[0].variantId, quantity: 1 }] }));
  await page.reload();
  // Pending recovery is reachable from overview, with inventory inactive.
  await page.getByRole('button', { name: 'Mal kabulünü kontrol et', exact: true }).click();
  const original = state.committed.get(saved.key)!;
  state.committed.set(saved.key, { ...original, lines: original.lines.map((line, index) => index === 0 ? { ...line, quantity: line.quantity + 1 } : line) });
  await modal(page).getByRole('button', { name: 'Kayıtlı sonucu kontrol et', exact: true }).click();
  await expect(modal(page).getByRole('alert')).toBeVisible(); expect((await journal(page)).entries[0]).toEqual(saved);
  state.committed.set(saved.key, original);
  await modal(page).getByRole('button', { name: 'Kayıtlı sonucu kontrol et', exact: true }).click();
  await expect(modal(page).getByRole('heading', { name: 'Mal kabulü kaydedildi' })).toBeVisible();
  expect(state.writes).toHaveLength(1); const read = state.reads.filter(read => read.path === '/inventory/receipts/attempt').at(-1)!;
  expect(read.key).toBe(saved.key); expect(new URL(read.url).search).toBe(''); expect(read.url).not.toContain(saved.key);
  expect((await journal(page)).entries).toEqual([]);
  // Clearing the recovered result must not remove a new open dialog in another view.
  await modal(page).getByRole('button', { name: 'Yeni mal kabulü', exact: true }).click();
  await expect(modal(page)).toBeVisible(); await expect(scanner(page)).toBeFocused();
  await page.keyboard.press('Escape'); await expect(modal(page)).toHaveCount(0);
  await expect(page.locator('.sidebar nav .nav-item.active')).toBeFocused();
});

test('F5 unconfirmed and 404 keep the key; a changed draft cannot claim a new key', async ({ page }) => {
  const state = await fixture(page, 'lost'); await page.goto('/'); await launch(page); await scan(page, state.items[0]); await review(page); await confirm(page);
  await expect(modal(page).getByRole('alert')).toBeVisible(); const saved = (await journal(page)).entries[0]; state.committed.clear();
  await page.reload(); await launch(page, true); await modal(page).getByRole('button', { name: 'Kayıtlı sonucu kontrol et', exact: true }).click();
  await expect(modal(page)).toContainText('Sonuç henüz doğrulanmadı'.toLocaleLowerCase('tr'), { ignoreCase: true });
  expect((await journal(page)).entries[0]).toEqual(saved);
  state.setAttemptStatus(404); await modal(page).getByRole('button', { name: 'Kayıtlı sonucu kontrol et', exact: true }).click();
  await expect(modal(page).getByRole('alert')).toContainText('daha sonra tamamlanamayacağını kanıtlamaz');
  await scan(page, state.items[0]); await quantity(page).fill('2');
  await modal(page).getByLabel('Ortak mal kabulü gerekçesi').fill(reason);
  await modal(page).getByRole('button', { name: 'Mal kabulünü gözden geçir', exact: true }).click();
  await expect(modal(page).getByRole('alert')).toContainText('yeni anahtar oluşturulmadı');
  expect(state.writes).toHaveLength(1); expect((await journal(page)).entries[0]).toEqual(saved);
  await quantity(page).fill('1'); await review(page); await confirm(page);
  await expect(modal(page).getByRole('heading', { name: 'Mal kabulü kaydedildi' })).toBeVisible();
  expect(state.writes[1].key).toBe(saved.key); expect((await journal(page)).entries).toEqual([]);
});

for (const mode of ['changed', 'limit'] as const) {
  test(`${mode}: refresh guards and explicitly review again with the original quantity, reason and key`, async ({ page }) => {
    const state = await fixture(page, mode); await page.goto('/'); await launch(page); await scan(page, state.items[0]); await quantity(page).fill('3'); await review(page); await confirm(page);
    await expect(modal(page).getByRole('alert')).toBeVisible(); await expect(quantity(page)).toBeDisabled();
    await modal(page).getByRole('button', { name: 'İncelemeyi yenile', exact: true }).click();
    await expect(modal(page)).toContainText('İnceleme yenilendi.'); expect(state.writes).toHaveLength(1);
    expect(state.reads.some(read => read.kind === 'id' && read.value === state.items[0].variantId)).toBe(true);
    await modal(page).getByRole('button', { name: 'Mal kabulünü gözden geçir', exact: true }).click();
    await expect(modal(page).getByRole('heading', { name: 'Mal kabulünü gözden geçirin' })).toBeFocused();
    await retry(page); await expect(modal(page).getByRole('heading', { name: 'Mal kabulü kaydedildi' })).toBeVisible();
    expect(state.writes[1].key).toBe(state.writes[0].key); expect(state.writes[1].body.reason).toBe(reason);
    expect(state.writes[1].body.lines[0]).toEqual({ variantId: state.items[0].variantId, quantity: 3, inventoryVersion: 8, reviewToken: 'b'.repeat(64) });
  });
}

test('an idempotency conflict is a durable F5 hold and leaves result recovery available', async ({ page }) => {
  const state = await fixture(page, 'conflict'); await page.goto('/'); await launch(page); await scan(page, state.items[0]); await review(page); await confirm(page);
  await expect(modal(page).getByRole('alert')).toContainText('inceleme için korunuyor'); expect((await journal(page)).entries[0].reviewRequired).toBe(true);
  await page.reload(); await launch(page, true); await expect(scanner(page)).toBeDisabled();
  await expect(modal(page).getByRole('button', { name: 'Mal kabulünü gözden geçir', exact: true })).toBeDisabled();
  await modal(page).getByRole('button', { name: 'Kayıtlı sonucu kontrol et', exact: true }).click();
  await expect(modal(page)).toContainText(/anahtar korunuyor\./i); expect(state.writes).toHaveLength(1);
});

test('partial lookup and a cancelled old scanner response never create the wrong receipt row', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await launch(page);
  state.overrideLookup({ ...state.items[0], sku: 'MiXeD-SKU' }); await modal(page).getByLabel('Arama türü').selectOption('sku');
  await scanner(page).fill(state.items[0].sku); await scanner(page).press('Enter');
  await expect(modal(page).getByRole('alert')).toContainText('eşleşmiyor'); await expect(modal(page).locator('.receipt-line')).toHaveCount(0);
  state.overrideLookup(undefined); state.delay(state.items[0].sku); await scanner(page).press('Enter');
  await expect.poll(() => state.reads.filter(read => read.value === state.items[0].sku).length).toBe(2);
  await scan(page, state.items[1], 'sku'); await state.releaseDelayed(state.items[0]);
  await expect(modal(page).locator('.receipt-line')).toHaveCount(1); await expect(modal(page).locator('.receipt-line')).toContainText('Receipt product 2');
  expect(state.writes).toHaveLength(0);
});

test('30-variant limit allows a repeat scan and rejects a new 31st variant without dispatch', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await launch(page);
  for (const item of state.items.slice(0, 30)) await scan(page, item);
  await expect(modal(page).locator('.receipt-line')).toHaveCount(30); await scan(page, state.items[0]); await expect(quantity(page)).toHaveValue('2');
  await scanner(page).fill(state.items[30].barcode); await scanner(page).press('Enter');
  await expect(modal(page).getByRole('alert')).toContainText('30 farklı varyant'); await expect(modal(page).locator('.receipt-line')).toHaveCount(30);
  expect(state.writes).toHaveLength(0); expect((await journal(page)).entries).toEqual([]);
});

test('360px keyboard entry retains a draft across views, restores focus and fits the viewport', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 }); const state = await fixture(page); await page.goto('/'); await launch(page); await scan(page, state.items[0]);
  await quantity(page).fill('0'); await modal(page).getByLabel('Ortak mal kabulü gerekçesi').fill(reason);
  await modal(page).getByRole('button', { name: 'Mal kabulünü gözden geçir', exact: true }).click(); await expect(modal(page).getByRole('alert')).toContainText('tam sayı');
  expect(state.writes).toHaveLength(0); expect((await journal(page)).entries).toEqual([]);
  await quantity(page).fill('4'); await review(page); await page.keyboard.press('Escape');
  await expect(modal(page)).toHaveCount(0); await expect(page.getByRole('button', { name: 'Mal kabulü başlat', exact: true })).toBeFocused();
  await page.locator('.sidebar nav').getByRole('button').nth(0).click(); await launch(page);
  await expect(modal(page)).toContainText('Toplam 4 gelen adet');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth); expect(overflow).toBe(false);
  const box = await modal(page).boundingBox(); expect(box).not.toBeNull(); expect(box!.x).toBeGreaterThanOrEqual(0); expect(box!.x + box!.width).toBeLessThanOrEqual(360);
});

test('an operator has no receipt action or lookup reads', async ({ page }) => {
  const state = await fixture(page, 'normal', 'operator'); await page.goto('/'); await page.locator('.sidebar nav').getByRole('button').nth(2).click();
  await expect(page.locator('.receipt-launch')).toHaveCount(0); expect(state.reads.some(read => read.path === '/inventory/lookup')).toBe(false); expect(state.writes).toHaveLength(0);
});

test('receipt auth expiry returns to login while preserving the pending actor/key journal', async ({ page }) => {
  const state = await fixture(page, 'expired'); await page.goto('/'); await launch(page); await scan(page, state.items[0]); await review(page); await confirm(page);
  await expect(page.locator('.receipt-launch')).toHaveCount(0); expect((await journal(page)).entries).toHaveLength(1);
  expect((await journal(page)).entries[0].key).toBe(state.writes[0].key);
});

test('blocked journal persistence fails before stock dispatch', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await launch(page); await scan(page, state.items[0]); await review(page);
  await page.evaluate(name => { const original = Storage.prototype.setItem; Storage.prototype.setItem = function (this: Storage, key: string, value: string) { if (key === name) throw new Error('Synthetic storage blocked'); return original.call(this, key, value); }; }, journalName);
  await confirm(page); await expect(modal(page).getByRole('alert')).toContainText('güvenle saklanamadı');
  expect(state.writes).toHaveLength(0); expect((await journal(page)).entries).toEqual([]);
});
