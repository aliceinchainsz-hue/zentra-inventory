import path from 'node:path';
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { readConfig, connectedClient, assertSampleDatabase } from './sample-preview-database.mjs';
import { sampleProducts, seedDescription } from './sample-preview-data.mjs';
import { beginClaimedRecoverySeed } from './sample-preview-recovery.mjs';

const repoRoot = path.resolve(process.argv[2] ?? ''), config = await readConfig(repoRoot);
if (process.env.DATABASE_URL !== config.databaseUrl || process.env.SETUP_TOKEN_FILE !== config.setupTokenFile || process.env.PAYMENT_MODE !== 'test' || process.env.TRENDYOL_WRITES_ENABLED !== 'false' || process.env.TRENDYOL_ORDER_INGEST_ENABLED !== 'false') throw new Error('Seed environment does not match the guarded synthetic configuration.');
const client = await connectedClient(repoRoot, config.databaseUrl);
const recoveryIndex = process.argv.indexOf('--recovery-attempt'), recoveryAttempt = recoveryIndex < 0 ? undefined : process.argv[recoveryIndex + 1];
let db, auth, setupSession, cookie, activatedSeed = false;
try {
  if (recoveryAttempt) await beginClaimedRecoverySeed(client, config, repoRoot, recoveryAttempt);
  else {
    await assertSampleDatabase(client, config, repoRoot, { seed: true });
    const started = await client.query("UPDATE zentra_synthetic_environment SET seed_status='seeding',updated_at=now() WHERE singleton=true AND environment_id=$1 AND seed_status='unseeded' RETURNING environment_id", [config.environmentId]);
    if (started.rowCount !== 1) throw new Error('Synthetic seed was already activated; reseeding is forbidden.');
  }
  activatedSeed = true;
  const api = path.join(repoRoot, 'apps/api'), require = createRequire(path.join(api, 'package.json'));
  require('reflect-metadata');
  const load = name => import(pathToFileURL(path.join(api, 'src', name + '.ts')).href);
  const [{ Db }, { AuthService }, { CatalogService }, { InventoryService }, { CheckoutService }] = await Promise.all([load('db'), load('auth'), load('catalog'), load('inventory'), load('checkout')]);
  db = new Db(); auth = new AuthService(db);
  const accounts = JSON.parse(await fs.readFile(config.accountFile, 'utf8')), token = (await fs.readFile(config.setupTokenFile, 'utf8')).trim();
  const response = { cookie: (_name, value) => { cookie = value; }, clearCookie: () => { cookie = undefined; } };
  setupSession = await auth.setup({ ...accounts.admin, token }, response);
  // This uses first-admin setup, password hashing and logout. It never bypasses authentication or auto-logs in a browser.
  await auth.createUser({ ...accounts.operator, role: 'operator' }, setupSession.user);
  const catalog = new CatalogService(db), inventory = new InventoryService(db), checkout = new CheckoutService(db), actor = setupSession.user;
  const products = [], variants = [];
  for (const payload of sampleProducts) {
    const product = await catalog.create(payload, actor, randomUUID());
    await catalog.publish(product.id, { channel: 'website', publish: true }, actor, randomUUID());
    products.push({ id: product.id, name: product.name, modelCode: product.modelCode, image: payload.images[0] });
    variants.push(...product.variants.map(variant => ({ id: variant.id, sku: variant.sku, productId: product.id })));
  }
  const find = sku => { const variant = variants.find(row => row.sku === sku); if (!variant) throw new Error('Required synthetic variant is missing.'); return variant.id; };
  const representative = find('SYNTHETIC-KADIFE-1-36');
  await inventory.safety(representative, { quantity: 1, reason: 'TEST/SENTETİK: sayım farkı için güvenlik payı' }, actor, randomUUID());
  await inventory.allocate(representative, { quantity: 2, reason: 'TEST/SENTETİK: yerel tahsis örneği; dış kanala yazılmaz' }, actor, randomUUID());
  await inventory.adjust(find('SYNTHETIC-PELERIN-1-38'), { delta: 2, reason: 'TEST/SENTETİK: yerel depo sayım düzeltmesi' }, actor, randomUUID());
  const pending = await checkout.create({ items: [{ variantId: representative, quantity: 1 }] }, randomUUID());
  const paid = await checkout.create({ items: [{ variantId: representative, quantity: 1 }] }, randomUUID());
  await checkout.complete(paid.id, { token: paid.token, outcome: 'success' }, randomUUID());
  const failed = await checkout.create({ items: [{ variantId: find('SYNTHETIC-SATEN-1-36'), quantity: 1 }] }, randomUUID());
  await checkout.complete(failed.id, { token: failed.token, outcome: 'failure' }, randomUUID());
  const request = { cookies: { zn_session: cookie }, method: 'POST', get: name => name === 'X-CSRF-Token' ? setupSession.csrfToken : undefined };
  await auth.logout(request, response); setupSession = undefined;
  const manifest = { ...seedDescription, products, variants, orders: [{ id: pending.id, status: 'pending', expiresAt: pending.expiresAt }, { id: paid.id, status: 'paid' }, { id: failed.id, status: 'failed' }], sampleStock: { variantId: representative, balance: 11, reserved: 1, safety: 1, allocated: 2, available: 7 }, seededAt: new Date().toISOString() };
  await client.query("UPDATE zentra_synthetic_environment SET seed_status='ready',seed_manifest=$1,updated_at=now() WHERE singleton=true AND environment_id=$2", [JSON.stringify(manifest), config.environmentId]);
  await assertSampleDatabase(client, config, repoRoot);
  await fs.writeFile(path.join(config.sampleRoot, 'seed-manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx', mode: 0o600 });
  console.log('Synthetic sample seed completed: 4 products, 24 variants, 3 local test orders. Credentials remain private.');
} catch (error) {
  if (activatedSeed) try { await client.query("UPDATE zentra_synthetic_environment SET seed_status='failed',updated_at=now() WHERE singleton=true AND environment_id=$1 AND seed_status IN ('seeding','ready')", [config.environmentId]); } catch { /* Preserve original failure; never reset data. */ }
  if (activatedSeed && recoveryAttempt) try { await client.query("UPDATE system_state SET value=value||$1::jsonb WHERE key='synthetic_recovery_v1' AND value->>'attemptId'=$2", [JSON.stringify({ phase: 'failed', failedAt: new Date().toISOString() }), recoveryAttempt]); } catch { /* Preserve the once-only claim and original exception. */ }
  throw error;
} finally {
  if (auth && setupSession && cookie) {
    try { await auth.logout({ cookies: { zn_session: cookie }, method: 'POST', get: name => name === 'X-CSRF-Token' ? setupSession.csrfToken : undefined }, { clearCookie() {} }); } catch { /* The runner refuses incomplete seeds and preserves evidence. */ }
  }
  if (db) await db.onModuleDestroy(); await client.end();
}
