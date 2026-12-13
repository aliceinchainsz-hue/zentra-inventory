import { syntheticCompanyProfile } from './fixtures/company-profile';
import { unavailableLocalBackups } from './fixtures/local-backup-status';
import { test, expect, type Page, type Route, type TestInfo } from '@playwright/test';

const apiBase = process.env.ZENTRA_REAL_API_URL || 'http://127.0.0.1:4100/api';
const consoleOrigin = `http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT || 3000}`;
const id = (n: number) => `91000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const jobId = id(100), journalKeys = ['zentra.console.operations.v1', 'zentra.console.receipts.v1', 'zentra.console.prices.v1'];
const preservedJournal = JSON.stringify({ ['a'.repeat(64)]: { key: id(80) } });
const menu = (page: Page, name: string) => page.getByRole('navigation', { name: 'Ana menü', exact: true }).getByRole('button').filter({ has: page.getByText(name, { exact: true }) });
const row = (page: Page, target = jobId) => page.locator(`tr[data-sync-job="${target}"]`);
const retry = (page: Page, target = jobId) => row(page, target).getByRole('button', { name: 'Yeniden dene', exact: true });
const refresh = (page: Page) => page.locator('.page-heading').getByRole('button', { name: 'Yenile', exact: true });
type Plan = { hold?: boolean; network?: boolean; status?: number; body?: unknown };
type Held = { path: string; route: Route; body: unknown; status: number };
const guards = new WeakMap<Page, Awaited<ReturnType<typeof fixture>>>();
const summary = (marker = 1, failed = 1) => ({ itemCount: failed + 1, successfulItemCount: 1, failedItemCount: failed,
  failedBarcodes: Array.from({ length: Math.min(failed, 50) }, (_, index) => `FAILED-${marker}-${index}`), omittedFailedBarcodeCount: Math.max(0, failed - 50) });
const job = (marker = 1, status = 'partial_failed') => ({ id: jobId, kind: 'publish', channel: 'trendyol', status, phase: 'poll', batchId: 'synthetic-batch', attempts: marker,
  createdAt: '2026-10-06T08:00:00Z', lastError: `SYNTHETIC-JOB-${marker}`, batchSummary: summary(marker) });

async function fixture(page: Page, role = 'admin') {
  const actor = { id: id(1), name: 'Synthetic retry staff', email: 'retry@example.invalid', role };
  let jobs: Record<string, unknown>[] = [job()], authRead = 0;
  const reads: { path: string; actor: string; role: string; key?: string; csrf?: string }[] = [];
  const writes: { path: string; method: string; actor: string; role: string; key?: string; csrf?: string; body: unknown }[] = [];
  const foreign: string[] = [], unexpected: string[] = [], pageErrors: string[] = [], held: Held[] = [], plans = new Map<string, Plan[]>();
  const headers = { 'access-control-allow-origin': consoleOrigin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'Content-Type, X-CSRF-Token, Idempotency-Key', 'access-control-allow-methods': 'GET,POST,OPTIONS' };
  const reply = (route: Route, body: unknown, status = 200) => route.fulfill({ status, json: body, headers });
  await page.addInitScript(({ journalKeys, preservedJournal }) => {
    if (sessionStorage.getItem(journalKeys[0]) === null) sessionStorage.setItem(journalKeys[0], preservedJournal);
    for (const key of journalKeys.slice(1)) if (sessionStorage.getItem(key) === null) sessionStorage.setItem(key, '{}');
  }, { journalKeys, preservedJournal });
  page.on('pageerror', error => pageErrors.push(error.message));
  const base = new URL(apiBase);
  await page.route('**/*', async route => {
    if (await unavailableLocalBackups(route, apiBase, new URL(page.url()).origin)) return;
    if (await syntheticCompanyProfile(route, apiBase, new URL(page.url()).origin)) return;
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname + '/')) {
      if (url.origin === consoleOrigin && ['GET', 'HEAD'].includes(request.method())) return route.continue();
      foreign.push(request.url()); return route.abort('blockedbyclient');
    }
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const path = url.pathname.slice(base.pathname.length), key = request.headers()['idempotency-key'], csrf = request.headers()['x-csrf-token'];
    let body: unknown;
    if (request.method() !== 'GET') {
      writes.push({ path, method: request.method(), actor: actor.id, role: actor.role, key, csrf, body: request.postDataJSON() });
      if (request.method() !== 'POST' || !(path === '/auth/logout' || /^\/sync\/jobs\/[\da-f-]{36}\/retry$/i.test(path))) { unexpected.push(`${request.method()} ${path}`); return route.abort('blockedbyclient'); }
      body = path === '/auth/logout' ? { ok: true } : { ok: true, state: 'pending' };
    } else {
      reads.push({ path, actor: actor.id, role: actor.role, key, csrf });
      if (path === '/auth/me') body = { user: structuredClone(actor), csrfToken: `synthetic-retry-csrf-${++authRead}-${actor.id}-${actor.role}` };
      else if (path === '/auth/status') body = { setupRequired: false };
      else if (path === '/dashboard') body = { products: 1, variants: 2, stockUnits: 0, availableUnits: 0, openIssues: 1, pendingJobs: 1 };
      else if (path === '/sync/jobs') body = { items: structuredClone(jobs) };
      else if (path === '/settings/status') body = { environment: 'synthetic-retry', payment: { mode: 'test' }, trendyol: { configured: true, writesEnabled: false } };
      else if (path === '/products' || path === '/inventory/movements' || path === '/audit') body = { items: [], total: 0, pageCursor: 'synthetic.empty', nextCursor: null, asOf: '2026-10-06T08:00:00.000001Z' };
      else if (path === '/orders/review') body = { items: [], total: 0, pageCursor: 'synthetic.empty', nextCursor: null, asOf: '2026-10-06T08:00:00.000001Z', summary: { sales: 0, statuses: [] } };
      else if (path === '/users') body = { items: [] };
      else { unexpected.push(`GET ${path}`); return route.abort('blockedbyclient'); }
    }
    const plan = plans.get(path)?.shift();
    if (plan?.network) return route.abort('failed');
    const status = plan?.status ?? 200, response = plan?.body ?? (status === 200 ? body : { message: `Synthetic retry refusal ${status}` });
    if (plan?.hold) { held.push({ path, route, body: structuredClone(response), status }); return; }
    return reply(route, response, status);
  });
  const state = { actor, reads, writes, foreign, unexpected, pageErrors, held,
    next: (path: string, plan: Plan) => { const values = plans.get(path) ?? []; values.push(plan); plans.set(path, values); },
    jobs: (values: Record<string, unknown>[]) => { jobs = values; },
    release: async (index: number, status?: number, body?: unknown) => { const entry = held[index]; await reply(entry.route, body ?? (status && status !== 200 ? { message: `Synthetic retry refusal ${status}` } : entry.body), status ?? entry.status); },
  };
  guards.set(page, state); return state;
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const retryPath = `/sync/jobs/${jobId}/retry`;
async function queue(page: Page) { await expect(refresh(page)).toBeEnabled(); await menu(page, 'Senkronizasyon').click(); await expect(row(page)).toBeVisible(); }
async function flush(page: Page) { await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))); }
async function expireDuringWrite(page: Page, state: Fixture) {
  state.next('/dashboard', { status: 401 });
  await row(page).getByRole('button', { name: 'Kuyruğu yeniden oku', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Giriş yap', exact: true })).toBeVisible();
}
async function admit(page: Page) {
  await page.getByRole('button', { name: 'Bağlantı durumunu yeniden kontrol et', exact: true }).click();
  await expect(page.locator('.app-shell')).toBeVisible(); await expect(refresh(page)).toBeEnabled(); await menu(page, 'Senkronizasyon').click();
}
test.afterEach(async ({ page }, info: TestInfo) => {
  const state = guards.get(page); if (!state) return;
  const journalBytes = await page.evaluate(keys => keys.map(key => sessionStorage.getItem(key)), journalKeys);
  await info.attach('synthetic-retry-guard', { body: JSON.stringify({ reads: state.reads, writes: state.writes, foreign: state.foreign, unexpected: state.unexpected, pageErrors: state.pageErrors, journalBytes }, null, 2), contentType: 'application/json' });
  expect(state.foreign).toEqual([]); expect(state.unexpected).toEqual([]); expect(state.pageErrors).toEqual([]);
  expect(state.reads.every(read => read.key === undefined && read.csrf === undefined)).toBe(true);
  expect(journalBytes).toEqual([preservedJournal, '{}', '{}']);
  for (const write of state.writes) { expect(write.method).toBe('POST'); expect(write.body).toEqual({}); expect(write.key).toMatch(/^[\da-f-]{36}$/i); expect(write.csrf).toMatch(/^synthetic-retry-csrf-/); }
});

test('partial failure shows exact bounded failed barcodes/counts and honest whole-job scope', async ({ page }) => {
  const state = await fixture(page); state.jobs([{ ...job(), batchSummary: summary(1, 60) }]); await page.goto('/'); await queue(page);
  await expect(row(page)).toContainText('Kısmi hata'); await expect(row(page)).toContainText('61 öğenin 1 tanesi başarılı, 60 tanesi başarısız');
  await row(page).getByText('Başarısız barkodları göster (60)', { exact: true }).click(); await expect(row(page).locator('li')).toHaveCount(50);
  await expect(row(page)).toContainText('10 başarısız barkod daha var'); await expect(row(page)).toContainText('yalnız başarısız barkodlar için bir yeniden gönderim değildir');
  await expect(retry(page)).toBeEnabled(); expect(state.writes).toEqual([]);
});
for (const malformed of [false, true]) test(`missing/malformed summary ${malformed}: details unavailable rather than invented empty/complete result`, async ({ page }) => {
  const state = await fixture(page); state.jobs([{ ...job(), batchSummary: malformed ? { ...summary(), failedItemCount: 0 } : undefined }]); await page.goto('/'); await queue(page);
  await expect(row(page)).toContainText('Öğe ayrıntıları doğrulanamadı'); await expect(row(page).getByText(/Son toplu sonuç:/)).toHaveCount(0);
  await expect(row(page).locator('details')).toHaveCount(0); await expect(retry(page)).toBeEnabled(); expect(state.writes).toEqual([]);
});
test('admin eligibility excludes uncertain/inflight/unknown/RETRY; operator sees details without retry actions', async ({ page }) => {
  const state = await fixture(page); const statuses = ['blocked', 'failed', 'partial_failed', 'pending', 'retry', 'retrying', 'unknown', 'manual_review', 'processing', 'dispatching', 'polling', 'verifying', 'future_status'];
  state.jobs(statuses.map((status, index) => ({ ...job(), id: id(100 + index), status }))); await page.goto('/'); await queue(page);
  for (const [index, status] of statuses.entries()) await expect(retry(page, id(100 + index))).toHaveCount(['blocked', 'failed', 'partial_failed'].includes(status) ? 1 : 0);
  state.next('/dashboard', { status: 401 }); await refresh(page).click(); await expect(page.getByRole('button', { name: 'Giriş yap', exact: true })).toBeVisible(); state.actor.role = 'operator'; await admit(page);
  await expect(page.getByRole('button', { name: 'Yeniden dene', exact: true })).toHaveCount(0); await expect(row(page)).toContainText('Son toplu sonuç:'); expect(state.writes).toEqual([]);
});
test('synchronous repeated clicks dispatch once; acknowledged retry plus failed refresh cannot redispatch the retained old snapshot', async ({ page }) => {
  const state = await fixture(page); state.next(retryPath, { hold: true }); await page.goto('/'); await queue(page);
  await retry(page).evaluate(element => { const button = element as HTMLButtonElement; button.click(); button.click(); }); await expect.poll(() => state.writes.length).toBe(1);
  await expect(retry(page)).toBeDisabled(); await expect(row(page)).toContainText('henüz alındığı doğrulanmadı');
  state.next('/sync/jobs', { status: 503 }); await state.release(0); await expect(refresh(page)).toBeEnabled();
  await expect(row(page)).toContainText('Yeniden deneme talebi alındı'); await expect(row(page)).toContainText('İşlem tamamlandı anlamına gelmez'); await expect(retry(page)).toBeDisabled();
  await expect(page.locator('main.main-content > .notice.error')).toContainText('503'); await retry(page).evaluate(element => (element as HTMLButtonElement).click()); expect(state.writes).toHaveLength(1);
  await menu(page, 'Genel bakış').click(); await menu(page, 'Senkronizasyon').click(); await expect(retry(page)).toBeDisabled();
  state.jobs([job(2, 'pending')]); await row(page).getByRole('button', { name: 'Kuyruğu yeniden oku', exact: true }).click(); await expect(row(page)).toContainText('Bekliyor');
  await expect(retry(page)).toHaveCount(0); expect(state.writes).toHaveLength(1);
});
for (const ack of ['pending', 'polling', 'verifying']) test(`ACK ${ack}: accepted request is distinct from completion and poll/verify resumes only reads`, async ({ page }) => {
  const state = await fixture(page); state.next(retryPath, { body: { ok: true, state: ack } }); await page.goto('/'); await queue(page); state.next('/sync/jobs', { status: 503 });
  await retry(page).click(); await expect(row(page)).toContainText('Yeniden deneme talebi alındı'); await expect(row(page)).toContainText('İşlem tamamlandı anlamına gelmez');
  if (ack !== 'pending') await expect(row(page)).toContainText('yeni gönderim başlatılmaz');
  await expect(refresh(page)).toBeEnabled(); await expect(retry(page)).toBeDisabled(); expect(state.writes).toHaveLength(1);
});
for (const refusal of [403, 409]) test(`retry refusal ${refusal}: explicit rejected outcome requires read confirmation before another request`, async ({ page }) => {
  const state = await fixture(page); state.next(retryPath, { status: refusal }); await page.goto('/'); await queue(page); await retry(page).click();
  await expect(row(page)).toContainText(refusal === 403 ? 'yönetici yetkisi gerekli' : 'talebi kabul edilmedi'); await expect(retry(page)).toBeDisabled(); expect(state.writes).toHaveLength(1);
  const reads = state.reads.length; await row(page).getByRole('button', { name: 'Kuyruğu yeniden oku', exact: true }).click(); await expect(retry(page)).toBeEnabled();
  expect(state.reads.length).toBeGreaterThan(reads); expect(state.writes).toHaveLength(1);
  state.jobs([job(2, 'pending')]); await retry(page).click(); await expect(row(page)).toContainText('Bekliyor'); expect(state.writes).toHaveLength(2); expect(state.writes[1].key).toBe(state.writes[0].key);
});
for (const fault of ['network', 'server', 'invalid-ack'] as const) test(`${fault}: unknown outcome never autoPOSTs and failed confirmation keeps redispatch blocked`, async ({ page }) => {
  const state = await fixture(page); state.next(retryPath, fault === 'network' ? { network: true } : fault === 'server' ? { status: 503 } : { body: { ok: true, state: 'finished' } });
  await page.goto('/'); await queue(page); if (fault === 'invalid-ack') state.next('/sync/jobs', { status: 503 }); await retry(page).click();
  await expect(row(page)).toContainText('talep alınmış olabilir'); await expect(retry(page)).toBeDisabled(); await expect(refresh(page)).toBeEnabled(); expect(state.writes).toHaveLength(1);
  state.next('/sync/jobs', { status: 503 }); await row(page).getByRole('button', { name: 'Kuyruğu yeniden oku', exact: true }).click(); await expect(refresh(page)).toBeEnabled(); await expect(retry(page)).toBeDisabled(); expect(state.writes).toHaveLength(1);
  state.jobs([job(2, 'unknown')]); await row(page).getByRole('button', { name: 'Kuyruğu yeniden oku', exact: true }).click(); await expect(row(page)).toContainText('Sonucu belirsiz'); await expect(retry(page)).toHaveCount(0); expect(state.writes).toHaveLength(1);
});
for (const transition of ['same-account', 'different-actor', 'role-change'] as const) for (const oldStatus of [200, 401]) test(`${transition}/old${oldStatus}: late retry reply cannot replace new lifetime data/receipt or expire auth`, async ({ page }) => {
  const state = await fixture(page); state.next(retryPath, { hold: true }); await page.goto('/'); await queue(page); await retry(page).click(); await expect.poll(() => state.held.length).toBe(1);
  await expireDuringWrite(page, state); if (transition === 'different-actor') state.actor.id = id(2); if (transition === 'role-change') state.actor.role = 'operator';
  state.jobs([job(2)]); await admit(page); await expect(row(page)).toContainText('SYNTHETIC-JOB-2'); await expect(page.getByText('SYNTHETIC-JOB-1', { exact: true })).toHaveCount(0);
  if (transition !== 'role-change') { state.next(retryPath, { hold: true }); await retry(page).click(); await expect.poll(() => state.held.length).toBe(2); }
  await state.release(0, oldStatus); await flush(page); await expect(page.locator('.app-shell')).toBeVisible(); await expect(page.getByRole('button', { name: 'Giriş yap', exact: true })).toHaveCount(0);
  await expect(row(page)).toContainText('SYNTHETIC-JOB-2'); await expect(page.locator('main.main-content > .notice.success')).toHaveCount(0);
  if (transition !== 'role-change') {
    await expect(row(page)).toContainText('henüz alındığı doğrulanmadı'); await expect(retry(page)).toBeDisabled(); await expect(page.locator('.page-heading button').filter({ hasText: 'Yenile' })).toBeDisabled();
    state.jobs([job(3, 'pending')]); await state.release(1); await expect(row(page)).toContainText('Bekliyor'); expect(state.writes).toHaveLength(2);
  } else { await expect(retry(page)).toHaveCount(0); expect(state.writes).toHaveLength(1); }
});
test('read from a prior admission cannot release sending latch or overwrite acknowledged result', async ({ page }) => {
  const state = await fixture(page); state.next('/sync/jobs', { hold: true }); state.next('/products', { status: 401 }); await page.goto('/'); await expect.poll(() => state.held.length).toBe(1);
  // Admit a complete newer snapshot before exercising the previous admission's held read.
  await expect(page.getByRole('button', { name: 'Giriş yap', exact: true })).toBeVisible(); state.jobs([job(2)]); await admit(page);
  state.next(retryPath, { hold: true }); await retry(page).click(); await expect.poll(() => state.held.length).toBe(2); await state.release(0); await flush(page);
  await expect(row(page)).toContainText('SYNTHETIC-JOB-2'); await expect(retry(page)).toBeDisabled(); await expect(row(page)).toContainText('henüz alındığı doğrulanmadı');
  state.next('/sync/jobs', { status: 503 }); await state.release(1); await expect(row(page)).toContainText('talebi alındı'); await expect(refresh(page)).toBeEnabled(); await expect(retry(page)).toBeDisabled(); expect(state.writes).toHaveLength(1);
});
test('fresh same-lifetime read during held POST keeps sending latch and lets its ACK settle without stale redispatch', async ({ page }) => {
  const state = await fixture(page); state.next(retryPath, { hold: true }); await page.goto('/'); await queue(page); await retry(page).click(); await expect.poll(() => state.held.length).toBe(1);
  state.jobs([job(2)]); await row(page).getByRole('button', { name: 'Kuyruğu yeniden oku', exact: true }).click(); await expect(row(page)).toContainText('SYNTHETIC-JOB-2');
  await expect(row(page)).toContainText('henüz alındığı doğrulanmadı'); await expect(retry(page)).toBeDisabled(); expect(state.writes).toHaveLength(1);
  state.next('/sync/jobs', { status: 503 }); await state.release(0); await expect(row(page)).toContainText('talebi alındı'); await expect(refresh(page)).toBeEnabled(); await expect(retry(page)).toBeDisabled();
  state.jobs([job(3, 'pending')]); await row(page).getByRole('button', { name: 'Kuyruğu yeniden oku', exact: true }).click(); await expect(row(page)).toContainText('Bekliyor'); expect(state.writes).toHaveLength(1);
});
test('current retry401 expires summaries and same-account admission does not inherit old receipt or dispatch automatically', async ({ page }) => {
  const state = await fixture(page); state.next(retryPath, { status: 401 }); await page.goto('/'); await queue(page); await retry(page).click();
  await expect(page.getByRole('button', { name: 'Giriş yap', exact: true })).toBeVisible(); await expect(page.locator('tr[data-sync-job]')).toHaveCount(0);
  state.jobs([job(2)]); await admit(page); await expect(retry(page)).toBeEnabled(); await expect(row(page)).toContainText('SYNTHETIC-JOB-2'); await expect(row(page).getByRole('status')).toHaveCount(0); expect(state.writes).toHaveLength(1);
});
test('logout after acknowledged retry retires its latch and same-account admission requires a fresh explicit action', async ({ page }) => {
  const state = await fixture(page); await page.goto('/'); await queue(page); state.next('/sync/jobs', { status: 503 }); await retry(page).click();
  await expect(row(page)).toContainText('talebi alındı'); await expect(refresh(page)).toBeEnabled(); await expect(retry(page)).toBeDisabled();
  await page.getByRole('button', { name: 'Çıkış', exact: true }).click(); await expect(page.getByRole('button', { name: 'Giriş yap', exact: true })).toBeVisible();
  state.jobs([job(2)]); await admit(page); await expect(retry(page)).toBeEnabled(); await expect(row(page).getByRole('status')).toHaveCount(0);
  expect(state.writes.map(write => write.path)).toEqual([retryPath, '/auth/logout']);
});
test('390px keyboard details and retry/read confirmation remain usable without additional POST', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); const state = await fixture(page); await page.goto('/'); await queue(page);
  const details = row(page).locator('summary'); await details.focus(); await page.keyboard.press('Enter'); await expect(row(page).getByText('FAILED-1-0', { exact: true })).toBeVisible();
  state.next(retryPath, { network: true }); await retry(page).focus(); await page.keyboard.press('Enter'); await expect(row(page)).toContainText('talep alınmış olabilir');
  const read = row(page).getByRole('button', { name: 'Kuyruğu yeniden oku', exact: true }); state.jobs([job(2, 'pending')]); await read.focus(); await page.keyboard.press('Enter');
  await expect(row(page)).toContainText('Bekliyor'); await expect(retry(page)).toHaveCount(0); expect(state.writes).toHaveLength(1);
});
test('390px repeated Enter/Space while POST is held dispatches only one request and retains the waiting state', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); const state = await fixture(page); state.next(retryPath, { hold: true }); await page.goto('/'); await queue(page);
  await retry(page).focus(); await page.keyboard.press('Enter'); await expect.poll(() => state.held.length).toBe(1); await expect(retry(page)).toBeDisabled();
  await page.keyboard.press('Enter'); await page.keyboard.press('Space'); await page.keyboard.press('Enter'); await flush(page);
  expect(state.writes).toHaveLength(1); await expect(row(page)).toContainText('henüz alındığı doğrulanmadı');
  state.jobs([job(2, 'pending')]); await state.release(0); await expect(row(page)).toContainText('Bekliyor'); await expect(retry(page)).toHaveCount(0); expect(state.writes).toHaveLength(1);
});
