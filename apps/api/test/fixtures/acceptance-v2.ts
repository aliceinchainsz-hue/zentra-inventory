import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { Db, hash } from '../../src/db.js';
import { settings } from '../../src/config.js';
import { CatalogService } from '../../src/catalog.js';
import { validateTestEnvironment } from '../../src/test-environment.js';
import { ZENTRA_COMPANY_ID } from '../../src/company-boundary.js';
import type { Actor } from '../../src/auth.js';
import type { ApprovedReadPort } from '../../src/external-v2-adapter.js';
import { syntheticIntegration } from './integration-binding.js';
import { approvedPage, categoryRules } from './approved-page.js';

// Only the IPC-owned acceptance API imports this fixture. No provider transport,
// normal profile, account creation or real credential discovery is available.
export async function acceptanceV2(root: string, runId: string, file: string) {
  assert.match(runId, /^[a-f0-9-]{36}$/);
  assert.equal(process.env.ZENTRA_ACCEPTANCE_MANAGED, 'true');
  assert.equal(process.env.ZENTRA_ACCEPTANCE_RUN_ID, runId);
  for (const flag of ['TRENDYOL_WRITES_ENABLED', 'TRENDYOL_PRODUCTION_WRITES_ENABLED', 'TRENDYOL_ORDER_INGEST_ENABLED']) assert.equal(process.env[flag], 'false');
  assert.equal(settings.host, '127.0.0.1'); assert.equal(settings.sessionCookieName, 'zn_session');
  const config: unknown = JSON.parse(await fs.readFile(path.join(root, '.local/test-env.json'), 'utf8'));
  validateTestEnvironment(config); assert.equal(settings.databaseUrl, config.databaseUrl);
  assert.equal(path.resolve(file), path.join(root, '.local/acceptance-artifacts', runId, 'v2-fixture.json'));
  let current = root;
  for (const part of ['.local', 'acceptance-artifacts', runId]) {
    current = path.join(current, part); await fs.mkdir(current, { recursive: true, mode: 0o700 });
    assert.equal((await fs.lstat(current)).isSymbolicLink(), false); assert.equal(await fs.realpath(current), current);
  }
  const db = new Db();
  try {
    const actual = (await db.query('SELECT current_database() AS name,host(inet_server_addr()) AS host,inet_server_port() AS port')).rows[0];
    assert.equal(actual.name, config.databaseName); assert.equal(actual.host, '127.0.0.1'); assert.equal(actual.port, 54329);
    const actor = (await db.query("SELECT id,email,name,role FROM users WHERE email='test@zentra.local' AND role='admin' AND active=true")).rows[0] as Actor | undefined;
    assert.ok(actor, 'The existing synthetic acceptance account must be seeded first');
    await syntheticIntegration(db);
    const modelCode = 'V2-' + runId.replaceAll('-', '').slice(0, 24), skuM = modelCode + '-M', skuL = modelCode + '-L';
    const product = await new CatalogService(db).create({ name: 'TEST/SENTETİK V2 source', description: 'TEST/SENTETİK only', brand: 'Fixture', category: 'Gömlek', modelCode, images: [], variants: [{ sku: skuM, barcode: modelCode + '-BC-M', options: { color: 'Beyaz', size: 'M' }, priceCents: 22000, initialStock: 17 }] }, actor, randomUUID());
    const original = (await db.query('SELECT id FROM variants WHERE product_id=$1', [product.id])).rows[0];
    const raw = approvedPage(); const item = raw.content[0]!; item.variants = item.variants.slice(1);
    const barcodeL=modelCode + '-BC-L',contentId=Number.parseInt(runId.replaceAll('-','').slice(0,12),16)+1;
    Object.assign(item, { productMainId: modelCode, contentId, lastModifiedDate: 1000 });
    Object.assign(item.variants[0]!, { stockCode: skuL, barcode: barcodeL });
    const sessionToken = randomBytes(32).toString('hex'), csrf = randomBytes(32).toString('hex');
    await db.query("INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [hash(sessionToken), actor.id, csrf]);
    const port: ApprovedReadPort = { identity: { companyId: ZENTRA_COMPANY_ID, sellerId: '123', environment: 'stage' }, rules: categoryRules, async read(_query, signal) { signal.throwIfAborted(); return structuredClone(raw); } };
    await fs.writeFile(file, JSON.stringify({ format: 'zn-owned-v2-browser-fixture-v1', apiBase: `http://127.0.0.1:${settings.port}/api`, runId, companyId: ZENTRA_COMPANY_ID, skuL, barcodeL, sessionToken, productId: product.id, originalVariant: original.id, cookieName: settings.sessionCookieName, providerContacted: false }), { flag: 'wx', mode: 0o600 });
    return { port, close: () => db.onModuleDestroy() };
  } catch (error) { await db.onModuleDestroy(); throw error; }
}
