import 'reflect-metadata';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, extname, sep } from 'node:path';
import { createServer } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { Db, hash } from '../src/db.js';
import { settings } from '../src/config.js';
import { ZENTRA_COMPANY_ID } from '../src/company-boundary.js';
import { CredentialEntryService, CREDENTIAL_ENTRY_PORT, type CredentialEntryPort } from '../src/credential-entry.js';
import { ExternalProductsService } from '../src/external-products.js';
import { ExternalReadService, APPROVED_READ_PORT } from '../src/external-read-service.js';
import type { ApprovedReadPort } from '../src/external-v2-adapter.js';
import { SyncService } from '../src/sync.js';
import { OrderPoller } from '../src/order-poller.js';
import { TrendyolClient } from '../src/channels/index.js';
import type { Actor } from '../src/auth.js';
import { syntheticIntegration } from './fixtures/integration-binding.js';
import { approvedPage, categoryRules } from './fixtures/approved-page.js';

// Opt-in, fresh loopback test DB only. Ports below are in-memory fixtures:
// no HTTPS attestation, credential vault or provider is provisioned by this test.
const enabled = process.env.ZENTRA_INTEGRATION_TEST === 'true';
const closed = process.env.STORE_CLOSED_PREVIEW === 'true';
const identity = { companyId: ZENTRA_COMPANY_ID, sellerId: '123', environment: 'stage' as const };
const foreign = 'b87089dd-4fcb-4f22-9795-a1caf3f1447b';
const actor: Actor = { id: randomUUID(), email: 'integrated-owner@example.invalid', name: 'Synthetic integrated owner', role: 'admin' };
const productId = randomUUID(), originalVariant = randomUUID(), suspendedVariant = randomUUID();
const session = randomUUID(), csrf = randomUUID();
const headers = { Cookie: 'zn_session=' + session, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json', 'X-Company-Id': foreign };
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNoSFjwHwAFZAKAEiorpAAAAABJRU5ErkJggg==', 'base64');
const digest = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
let db: Db, app: INestApplication, origin: string, temp: string, webOrigin: string;
let web: ReturnType<typeof createServer> | undefined, acceptedVariant: string;
let syntheticReadCalls = 0, syntheticEntryCalls = 0, syntheticSecureAttestation = false, entryVersion = 0;
let readKey: string, entryReceipt: unknown;
const oldRoot = settings.companyFilesRoot, oldOrigins = [...settings.origins];
const challenges = new Map<string, { actorId: string; version: number }>();
const receipts = new Map<string, Awaited<ReturnType<CredentialEntryPort['submit']>>>();
const raw = approvedPage();
Object.assign(raw.content[0], { productMainId: 'INTEGRATED-MODEL', contentId: 901, lastModifiedDate: 2000 });
for (const [i, v] of raw.content[0]!.variants.entries()) {
  Object.assign(v, { variantId: 9010 + i, barcode: 'INTEGRATED-NEW-' + i, stockCode: 'INTEGRATED-SKU-' + i, stock: { quantity: 999 } });
}
const readPort: ApprovedReadPort = { identity, rules: categoryRules, async read(_query, signal) { signal.throwIfAborted(); syntheticReadCalls++; return structuredClone(raw); } };
const entryPort: CredentialEntryPort = {
  identity, secureRequest: () => syntheticSecureAttestation,
  async status() { return { configured: entryVersion > 0, version: entryVersion, pending: false }; },
  async prepare(actorId, version, action) {
    assert.equal(version, entryVersion); const challengeId = randomUUID(); challenges.set(challengeId, { actorId, version });
    return { challengeId, version, action, expiresAt: new Date(Date.now() + 60_000).toISOString() };
  },
  async submit(input) {
    const challenge = challenges.get(input.challengeId); assert.equal(challenge?.actorId, input.actorId); assert.equal(challenge?.version, input.version);
    if (receipts.has(input.challengeId)) return receipts.get(input.challengeId)!;
    assert.equal(input.version, entryVersion); assert.equal(input.apiKey, 'synthetic-integration-key'); assert.equal(input.apiSecret, 'synthetic-integration-secret');
    syntheticEntryCalls++; entryVersion++;
    const receipt = { ...identity, challengeId: input.challengeId, version: entryVersion, action: 'store' as const, configured: true, writesEnabled: false as const, providerContacted: false as const };
    receipts.set(input.challengeId, receipt); return receipt;
  },
  async revoke() { throw Error('Not exercised by this fixture'); },
  async cancel(_actorId, challengeId) { return { state: 'missing', challengeId }; },
  async receipt(actorId, id) { return challenges.get(id)?.actorId === actorId ? receipts.get(id) ?? null : null; }
};
async function fingerprint() {
  const tables: Record<string, unknown> = {};
  for (const name of ['products', 'variants', 'inventory_balances', 'inventory_movements', 'inventory_reservations', 'sales', 'sale_lines', 'sync_jobs', 'audit_logs', 'idempotency_records'])
    tables[name] = (await db.query('SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text) AS rows FROM ' + name + ' t')).rows[0].rows;
  return digest(JSON.stringify(tables));
}
async function originalStock() {
  return (await db.query('SELECT balance,reserved,allocated,safety,suspended FROM inventory_balances WHERE variant_id=$1', [originalVariant])).rows[0];
}
async function request(path: string, body?: unknown, options: { method?: string; key?: string; auth?: boolean; csrf?: boolean } = {}) {
  return fetch(origin + path, { method: options.method ?? (body === undefined ? 'GET' : 'POST'),
    headers: { ...(options.auth === false ? { 'Content-Type': 'application/json' } : headers), ...(options.key ? { 'Idempotency-Key': options.key } : {}), ...(options.csrf === false ? { 'X-CSRF-Token': 'wrong-synthetic-csrf' } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
const base = '/api/inventory/external-drafts', entry = '/api/settings/trendyol/credential-entry';
before(async () => {
  if (!enabled) return;
  const url = new URL(settings.databaseUrl); assert.equal(url.hostname, '127.0.0.1'); assert.equal(url.port, '54332'); assert.match(url.pathname, /^\/zentra_test_[0-9]+$/); assert.equal(url.password, ''); assert.equal(settings.secureCookies, true);
  temp = await mkdtemp(join(tmpdir(), 'zn-integrated-preview-')); settings.companyFilesRoot = temp;
  for (const id of [identity.companyId, foreign]) { await mkdir(join(temp, id, 'images'), { recursive: true }); await writeFile(join(temp, id, 'images', 'synthetic.png'), id === identity.companyId ? pixel : Buffer.from('foreign-synthetic-file')); }
  db = new Db(); await syntheticIntegration(db);
  await db.query("INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,'synthetic-no-login','admin')", [actor.id, actor.email, actor.name]);
  await db.query("INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [hash(session), actor.id, csrf]);
  await db.query("INSERT INTO products(id,name,brand,category,model_code,status,website_published,images) VALUES($1,'Sentetik entegre ürün','Sentetik','Sentetik','INTEGRATED-MODEL','active',true,'[\"/images/synthetic.png\"]')", [productId]);
  for (const [id, size, stock, suspended] of [[originalVariant, 'M', 17, false], [suspendedVariant, 'S', 20, true]] as const) {
    await db.query("INSERT INTO variants(id,product_id,sku,barcode,options,price_cents,list_price_cents,vat_rate,origin) VALUES($1,$2,$3,$4,$5,22000,25000,10,'TR')", [id, productId, 'LOCAL-' + size, 'LOCAL-BC-' + size, JSON.stringify({ color: 'Beyaz', size })]);
    await db.query('INSERT INTO inventory_balances(variant_id,balance,reserved,allocated,safety,suspended) VALUES($1,$2,$3,$4,$5,$6)', [id, stock, suspended ? 0 : 2, suspended ? 0 : 3, suspended ? 0 : 1, suspended]);
  }
  if (closed) {
    const providedBuild=process.env.ZENTRA_CLOSED_STORE_BUILD; assert.ok(providedBuild, 'An explicit isolated official store build is required'); const build = resolve(providedBuild); assert.ok((await readFile(resolve(build,'index.html'))).length>0, 'The generated store entry must exist');
    web = createServer(async (req, res) => { try { const path = new URL(req.url!, 'http://fixture.invalid').pathname; const file = resolve(build, '.' + (path === '/' || path === '/magaza' ? '/index.html' : path)); assert.ok(file.startsWith(build + sep)); const bytes = await readFile(file); res.setHeader('Content-Type', ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2' } as Record<string, string>)[extname(file)] || 'application/octet-stream'); res.end(bytes); } catch { res.statusCode = 404; res.end(); } });
    await new Promise<void>(done => web!.listen(0, '127.0.0.1', done)); webOrigin = 'http://127.0.0.1:' + (web.address() as { port: number }).port; settings.origins.push(webOrigin);
  }
  const { bootstrap } = await import('../src/main.js'); app = await bootstrap(Number(process.env.ZENTRA_CLOSED_API_PORT), { approvedReadPort: readPort, credentialEntryPort: entryPort }); origin = await app.getUrl();
});
after(async () => { await app?.close(); await db?.onModuleDestroy(); if (web) await new Promise<void>(done => web!.close(() => done())); settings.companyFilesRoot = oldRoot; settings.origins.splice(0, settings.origins.length, ...oldOrigins); if (temp) { assert.ok(temp.startsWith(join(tmpdir(), 'zn-integrated-preview-'))); await rm(temp, { recursive: true, force: true }); } });

test('closed integration: both ports coexist while sessions, CSRF, HTTPS and firm gates reject unsafe entry', { skip: !enabled }, async () => {
  assert.equal(closed, true); assert.equal(app.get(APPROVED_READ_PORT), readPort); assert.equal(app.get(CREDENTIAL_ENTRY_PORT), entryPort);
  const before = await fingerprint();
  assert.equal((await request(entry, undefined, { auth: false })).status, 401);
  assert.equal((await request(entry + '/prepare', { ...identity, version: 0 }, { csrf: false })).status, 403);
  const insecure = await fetch(origin + entry + '/prepare', { method: 'POST', headers: { ...headers, 'X-Forwarded-Proto': 'https' }, body: JSON.stringify({ ...identity, version: 0 }) }); assert.equal(insecure.status, 403);
  const rejected = { ...identity, version: 0, challengeId: randomUUID(), apiKey: 'synthetic-integration-key', apiSecret: 'synthetic-integration-secret' };
  await assert.rejects(app.get(CredentialEntryService).submit(rejected, {} as any, actor)); assert.equal('apiKey' in rejected, false); assert.equal('apiSecret' in rejected, false);
  assert.equal((await request(base + '/read', {}, { key: randomUUID() })).status, 503); assert.equal((await (await request(base)).json()).readAvailable, false);
  const policy = await (await fetch(origin + '/api/store/policy?companyId=' + foreign, { headers })).json(); assert.equal(policy.companyId, identity.companyId); assert.equal(policy.salesEnabled, false);
  const image = await fetch(origin + '/images/synthetic.png?companyId=' + foreign, { headers }); assert.equal(digest(Buffer.from(await image.arrayBuffer())), digest(pixel)); assert.equal((await fetch(origin + '/images/' + foreign + '/synthetic.png')).status, 404);
  const prior = settings.companyId; let wrong: Db; try { settings.companyId = foreign; wrong = new Db(); } finally { settings.companyId = prior; } try { await assert.rejects(wrong!.query('SELECT * FROM products'), /COMPANY_DATABASE_MISMATCH/); } finally { await wrong!.onModuleDestroy(); }
  assert.equal(await fingerprint(), before); assert.equal(syntheticEntryCalls, 0); assert.equal(syntheticReadCalls, 0);
});

async function acceptSiblingThroughRealHttp() {
  const service = app.get(ExternalProductsService), rows = (await service.list()).items;
  const duplicate = rows.find(v => v.observation.barcode === 'INTEGRATED-NEW-0')!, sibling = rows.find(v => v.observation.barcode === 'INTEGRATED-NEW-1')!;
  for (const row of [duplicate, sibling]) {
    assert.equal((await request(base + '/' + row.id, { version: row.version, wholesalePriceCents: 18000, costCents: 12000, catalogue: { images: ['/images/synthetic.png'] } }, { method: 'PATCH', key: randomUUID() })).status, 200);
  }
  const first = await (await request(base + '/' + duplicate.id)).json(), next = await (await request(base + '/' + sibling.id)).json();
  const intent = (d: any) => ({ mode: 'existing-product', companyId: identity.companyId, version: d.version, reviewHash: d.reviewHash, catalogueReviewed: true, zeroStockConfirmed: true, productId, productVersion: d.productCandidate.version });
  assert.equal(first.variantOptionsConflict, true); const before = await fingerprint();
  const collision = await request(base + '/' + duplicate.id + '/accept', intent(first), { key: randomUUID() }); assert.equal(collision.status, 409); assert.equal((await collision.json()).code, 'EXTERNAL_VARIANT_OPTIONS_CONFLICT'); assert.equal(await fingerprint(), before);
  assert.equal((await request(base + '/' + sibling.id + '/accept', intent(next), { auth: false, key: randomUUID() })).status, 401);
  assert.equal((await request(base + '/' + sibling.id + '/accept', intent(next), { csrf: false, key: randomUUID() })).status, 403);
  assert.equal((await request(base + '/' + sibling.id + '/accept', { ...intent(next), companyId: foreign }, { key: randomUUID() })).status, 409);
  assert.equal((await request(base + '/' + sibling.id + '/accept', { ...intent(next), version: 1 }, { key: randomUUID() })).status, 409);
  await db.query("UPDATE users SET role='operator' WHERE id=$1", [actor.id]);
  try { assert.equal((await request(base + '/' + sibling.id + '/accept', intent(next), { key: randomUUID() })).status, 403); assert.equal((await request(entry)).status, 403); } finally { await db.query("UPDATE users SET role='admin' WHERE id=$1", [actor.id]); }
  assert.equal(await fingerprint(), before); const key = randomUUID();
  const responses = await Promise.all([request(base + '/' + sibling.id + '/accept', intent(next), { key }), request(base + '/' + sibling.id + '/accept', intent(next), { key })]); assert.ok(responses.every(r => r.status === 201));
  const [a, b] = await Promise.all(responses.map(r => r.json())); assert.deepEqual(a, b); acceptedVariant = a.variantId; assert.equal(a.stockBalanceAtAcceptance, 0); assert.equal(a.productId, productId);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM audit_logs WHERE action='external_draft.accept'")).rows[0].n, 1);
  assert.deepEqual(await originalStock(), { balance: 17, reserved: 2, allocated: 3, safety: 1, suspended: false });
  assert.equal((await db.query('SELECT balance FROM inventory_balances WHERE variant_id=$1', [acceptedVariant])).rows[0].balance, 0);
  const committed = await fingerprint(); assert.equal((await request(base + '/' + sibling.id + '/accept', intent(next), { key: randomUUID() })).status, 409); assert.equal(await fingerprint(), committed);
  const response = await fetch(origin + '/api/store/products/' + productId); assert.equal(response.status, 200); const { item: product } = await response.json(); assert.equal(product.variants.find((v: any) => v.id === originalVariant).available, 11); assert.equal(product.variants.find((v: any) => v.id === acceptedVariant).available, 0); assert.equal(product.variants.find((v: any) => v.id === suspendedVariant).available, 0); assert.equal(await fingerprint(), committed);
}

test('closed integration: authorized offline V2 acceptance keeps original warehouse stock and creates one zero-stock sibling', { skip: !enabled }, async () => {
  assert.equal(closed, true); await app.get(ExternalProductsService).stageApprovedPage(identity, raw, categoryRules); await acceptSiblingThroughRealHttp();
  const before = await fingerprint(); for (const path of ['/api/store/checkout', '/api/store/contact']) for (let i = 0; i < 2; i++) { const r = await request(path, { companyId: foreign }, { key: randomUUID() }); assert.equal(r.status, 503); assert.equal((await r.json()).code, 'STORE_CLOSED_PREVIEW'); }
  assert.deepEqual(await app.get(SyncService).tick(), { processed: 0 }); assert.equal((await new OrderPoller(db).tick()).status, 'closed_preview'); assert.equal(await fingerprint(), before); assert.equal(syntheticReadCalls, 0); assert.equal(syntheticEntryCalls, 0);
});

test('closed integration: real browser selects warehouse M, accepted zero-stock L and suspended S without writes', { skip: !enabled }, async () => {
  assert.equal(closed, true); assert.ok(acceptedVariant); const before = await fingerprint(); const { chromium } = await import('@playwright/test'); const browser = await chromium.launch({ ...(process.platform==='win32'?{}:{executablePath:'/usr/lib/chromium/chromium'}), headless: true, chromiumSandbox: false });
  try {
    const page = await browser.newPage(), forbidden: string[] = [], errors: string[] = []; page.on('pageerror', e => errors.push(e.message)); page.on('request', r => { if (!r.url().startsWith(webOrigin + '/') && !r.url().startsWith(origin + '/') || r.method() !== 'GET') forbidden.push(r.url()); });
    await page.goto(webOrigin + '/?product=' + productId + '&variant=' + originalVariant); await page.getByTestId('preview-stock').waitFor(); assert.match(await page.getByTestId('preview-stock').innerText(), /11 adet/);
    await page.getByRole('button', { name: /^L — Tükendi$/ }).click(); await page.waitForFunction(() => document.querySelector('[data-testid=preview-stock]')?.textContent?.includes('0 adet')); assert.ok((await page.getByRole('dialog').innerText()).includes('INTEGRATED-SKU-1'));
    await page.getByRole('button', { name: /^S — Tükendi$/ }).click(); await page.waitForFunction(() => document.querySelector('[data-testid=preview-stock]')?.textContent?.includes('0 adet')); assert.ok((await page.getByRole('dialog').innerText()).includes('LOCAL-S'));
    await page.getByRole('button', { name: 'M', exact: true }).click(); await page.waitForFunction(() => document.querySelector('[data-testid=preview-stock]')?.textContent?.includes('11 adet')); assert.equal(await page.getByRole('button', { name: /Sepete|Ödeme|iletişim/i }).count(), 0);
    assert.deepEqual(forbidden, []); assert.deepEqual(errors, []); assert.equal(await fingerprint(), before); assert.equal(syntheticReadCalls, 0); assert.equal(syntheticEntryCalls, 0);
    console.info('CLOSED_BROWSER ' + JSON.stringify({ status: 'PASS', multiOptionSelection: ['M:11', 'L:0', 'S:suspended:0', 'M:11'], acceptedZeroStockSiblingDisplayed: true, warehouseUnchanged: true, externalRequests: 0, mutations: 0, browserVersion: browser.version(), realWindowsAcceptance: false }));
  } finally { await browser.close(); }
});

test('normal integration: both explicit ports keep independent auth/binding and masked synthetic entry cannot enable V2 writes', { skip: !enabled }, async () => {
  assert.equal(closed, false); assert.equal(app.get(APPROVED_READ_PORT), readPort); assert.equal(app.get(CREDENTIAL_ENTRY_PORT), entryPort); const before = await fingerprint();
  assert.equal((await request(base + '/read', {}, { auth: false, key: randomUUID() })).status, 401); assert.equal((await request(base + '/read', {}, { csrf: false, key: randomUUID() })).status, 403);
  readKey = randomUUID(); const read = await request(base + '/read', {}, { key: readKey }); assert.equal(read.status, 201); assert.equal((await read.json()).companyId, identity.companyId); assert.equal(syntheticReadCalls, 1); assert.equal(await fingerprint(), before);
  assert.equal((await request(entry + '/prepare', { ...identity, version: 0 })).status, 403); syntheticSecureAttestation = true;
  try {
    assert.equal((await request(entry + '/prepare', { ...identity, companyId: foreign, version: 0 })).status, 403);
    const challengeResponse = await request(entry + '/prepare', { ...identity, version: 0 }); assert.equal(challengeResponse.status, 201); const challenge = await challengeResponse.json();
    const payload = { ...identity, challengeId: challenge.challengeId, version: 0, apiKey: 'synthetic-integration-key', apiSecret: 'synthetic-integration-secret' };
    const responses = await Promise.all([request(entry + '/submit', payload), request(entry + '/submit', payload)]); assert.ok(responses.every(r => r.status === 201)); const [one, two] = await Promise.all(responses.map(r => r.json())); assert.deepEqual(one, two); entryReceipt = one; assert.equal(one.providerContacted, false); assert.equal(one.writesEnabled, false); assert.equal(syntheticEntryCalls, 1); assert.ok(!JSON.stringify(one).includes('synthetic-integration'));
    assert.deepEqual(await (await request(entry + '/receipts/' + challenge.challengeId)).json(), one);
  } finally { syntheticSecureAttestation = false; }
  assert.equal(await fingerprint(), before); assert.equal((await db.query('SELECT count(*)::int AS n FROM integration_secret_vault')).rows[0].n, 0); assert.equal((await (await request(base)).json()).readAvailable, true);
  const replay = await request(base + '/read', {}, { key: readKey }); assert.equal(replay.status, 201); assert.equal(syntheticReadCalls, 1); assert.equal(await fingerprint(), before);
});

test('normal integration: V2 HTTP acceptance after synthetic entry preserves stock, deduplication and default unavailable gateway', { skip: !enabled }, async () => {
  assert.equal(closed, false); assert.ok(entryReceipt); await acceptSiblingThroughRealHttp();
  const before = await fingerprint(); assert.equal((await request(base + '/read', {}, { key: randomUUID() })).status, 201); assert.equal(syntheticReadCalls, 2); assert.equal(await fingerprint(), before);
  let transportCalls = 0; const client = new TrendyolClient({ sellerId: '123', key: 'synthetic-key', secret: 'synthetic-secret', environment: 'stage', writesEnabled: false }, async () => { transportCalls++; throw Error('Unexpected transport'); }); await assert.rejects(client.updateInventory([{ barcode: 'INTEGRATED-NEW-1', quantity: 999 }])); assert.equal(transportCalls, 0);
  const unavailable = await new CredentialEntryService(db).status({} as any, actor); assert.equal(unavailable.available, false); assert.equal(syntheticEntryCalls, 1); assert.equal((await db.query('SELECT count(*)::int AS n FROM integration_secret_vault')).rows[0].n, 0); assert.equal(await fingerprint(), before);
});
