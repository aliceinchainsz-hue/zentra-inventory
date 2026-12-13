import 'reflect-metadata';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { readFile, readdir, mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve,relative,isAbsolute,basename } from 'node:path';
import pg from 'pg';
import type { INestApplication } from '@nestjs/common';
import { Db } from '../src/db.js';
import { apiRoot, settings } from '../src/config.js';
import { ZENTRA_COMPANY_ID } from '../src/company-boundary.js';
import { assertIntegration, IntegrationOwnershipError } from '../src/company-integration.js';
const enabled = process.env.ZENTRA_INTEGRATION_TEST === 'true' && process.env.ZENTRA_COMPANY_TEST === 'true';
const otherId = 'b87089dd-4fcb-4f22-9795-a1caf3f1447b';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const productA = randomUUID(), productB = randomUUID(), variantA = randomUUID(), variantB = randomUUID();
const tokenA = randomBytes(32).toString('hex'), tokenB = randomBytes(32).toString('hex');
let poolA: pg.Pool | undefined, poolB: pg.Pool | undefined;
let dbA: Db | undefined, dbB: Db | undefined, wrong: Db | undefined, app: INestApplication | undefined;
let imageFixture: string | undefined; const oldImages=settings.companyFilesRoot;
function target(value: string | undefined, kind: 'a' | 'b'): string {
  const u = new URL(value ?? 'invalid');
  assert.equal(u.hostname, '127.0.0.1'); assert.equal(u.port, '54332');
  assert.equal(decodeURIComponent(u.username),process.env.ZENTRA_TEST_PG_ROLE);
  assert.match(u.pathname, new RegExp('^/zentra_test_[0-9]+_company_' + kind + '$'));
  assert.equal(u.search, '');assert.equal(u.hash,'');return u.toString();
}
async function verifyEmptyOwnedDatabase(pool:pg.Pool,url:string){
  // The isolated suite runner (scripts/api-test-suite.mjs) owns the fixture root
  // and the PostgreSQL data directory; both are passed explicitly via env.
  assert.ok(process.env.ZENTRA_TEST_FIXTURE_ROOT,'ZENTRA_TEST_FIXTURE_ROOT is required');
  const root=resolve(process.env.ZENTRA_TEST_FIXTURE_ROOT);assert.equal(process.env.ZENTRA_TEST_DATABASE_PORT,'54332');
  const directory=resolve(process.env.ZENTRA_TEST_PG_DIRECTORY??'');const owned=relative(root,directory);assert.ok(owned&&!owned.startsWith('..')&&!isAbsolute(owned));
  const actual=(await pool.query('SELECT current_database() AS name,current_user AS role,host(inet_server_addr()) AS host,inet_server_port() AS port,current_setting(\'data_directory\') AS directory')).rows[0];
  assert.equal(actual.name,new URL(url).pathname.slice(1));assert.equal(actual.host,'127.0.0.1');assert.equal(actual.port,54332);assert.equal(actual.role,process.env.ZENTRA_TEST_PG_ROLE);assert.equal(resolve(actual.directory),directory);
  assert.deepEqual((await pool.query("SELECT tablename FROM pg_tables WHERE schemaname='public'")).rows,[],'Company migration fixtures require newly created empty databases.');
}
function configuredDb(url: string, id: string) {
  const oldUrl = settings.databaseUrl, oldId = settings.companyId;
  try { settings.databaseUrl = url; settings.companyId = id; return new Db(); }
  finally { settings.databaseUrl = oldUrl; settings.companyId = oldId; }
}
async function snapshot(pool: pg.Pool) {
  const tables = (await pool.query("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename<>'inventory_company' ORDER BY tablename")).rows;
  const values: Record<string, unknown> = {};
  for (const { tablename } of tables) {
    assert.match(tablename, /^[a-z_]+$/);
    values[tablename] = (await pool.query(`SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text) AS rows FROM public.${tablename} t`)).rows[0].rows;
  }
  return values;
}
async function oldSchema(pool: pg.Pool) {
  await pool.query('CREATE TABLE schema_migrations(name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())');
  for (const name of ['001_core.sql', '002_sync.sql', '003_orders.sql', '004_issue_identity.sql']) {
    const sql = await readFile(resolve(apiRoot, 'migrations', name), 'utf8');
    await pool.query(sql); await pool.query('INSERT INTO schema_migrations(name,checksum) VALUES($1,$2)', [name, digest(sql)]);
  }
}
async function fixture(pool: pg.Pool, product: string, variant: string, token: string, name: string) {
  const user = randomUUID();
  await pool.query("INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,'synthetic-not-a-login-hash','admin')", [user, name + '@example.invalid', name]);
  await pool.query("INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES($1,$2,'synthetic-csrf',now()+interval '1 hour')", [digest(token), user]);
  await pool.query("INSERT INTO products(id,name,brand,category,model_code) VALUES($1,$2,'Zentra Inventory','Synthetic','990338')", [product, name]);
  await pool.query("INSERT INTO variants(id,product_id,sku,barcode,price_cents,list_price_cents,vat_rate,origin,options) VALUES($1,$2,'990338-WH-M','INTERNAL-990338-WH-M',100,120,10,'TR','{\"Renk\":\"Beyaz\",\"Beden\":\"M\"}')", [variant, product]);
  await pool.query('INSERT INTO inventory_balances(variant_id,balance) VALUES($1,17)', [variant]);
  await pool.query("INSERT INTO sync_jobs(id,kind,product_id,target_version) VALUES($1,'publish',$2,1)", [randomUUID(), product]);
  await pool.query("INSERT INTO channel_taxonomy_cache(cache_key,payload) VALUES('synthetic',jsonb_build_object('company',$1::text))", [name]);
  await pool.query("INSERT INTO integration_inbox(id,source,event_key,payload) VALUES($1,'synthetic','same-external-key',jsonb_build_object('company',$2::text))", [randomUUID(), name]);
  await pool.query("INSERT INTO idempotency_records(scope,key,request_hash,response) VALUES('synthetic','same-key','same-hash',jsonb_build_object('company',$1::text))", [name]);
}
after(async () => { await app?.close(); settings.companyFilesRoot=oldImages; await Promise.all([dbA?.onModuleDestroy(), dbB?.onModuleDestroy(), wrong?.onModuleDestroy(), poolA?.end(), poolB?.end()]); if(imageFixture){assert.equal(resolve(imageFixture),imageFixture);assert.equal(resolve(imageFixture,'..'),resolve(tmpdir()));assert.ok(basename(imageFixture).startsWith('zentra-http-images-'));await rm(imageFixture,{recursive:true});} });
test('ZN company migration preserves every pre-existing row and immutable binding rejects mutation', { skip: !enabled }, async () => {
  const a = target(process.env.DATABASE_URL, 'a'), b = target(process.env.ZENTRA_COMPANY_TEST_B_URL, 'b');
  assert.equal(settings.databaseUrl, a); assert.equal(settings.companyId, ZENTRA_COMPANY_ID);
  poolA = new pg.Pool({ connectionString: a }); poolB = new pg.Pool({ connectionString: b });
  assert.notEqual(new URL(a).pathname,new URL(b).pathname);await verifyEmptyOwnedDatabase(poolA,a);await verifyEmptyOwnedDatabase(poolB,b);
  await oldSchema(poolA); await oldSchema(poolB);
  await fixture(poolA, productA, variantA, tokenA, 'Synthetic ZN');
  await fixture(poolB, productB, variantB, tokenB, 'Synthetic Other');
  const before = await snapshot(poolA), sql = await readFile(resolve(apiRoot, 'migrations/005_inventory_company.sql'), 'utf8');
  await poolA.query(sql); await poolB.query(sql);
  assert.deepEqual(await snapshot(poolA), before);
  const profile = (await poolA.query('SELECT * FROM inventory_company')).rows;
  assert.deepEqual(profile, [{ singleton: true, id: ZENTRA_COMPANY_ID, slug: 'default-company', display_name: 'Default Company', account_kind: 'owner-free' }]);
  for (const query of ['DELETE FROM inventory_company', 'TRUNCATE inventory_company', "UPDATE inventory_company SET display_name='Other'",
    `INSERT INTO inventory_company VALUES(true,'${otherId}','other','Other','owner-free')`,
    `INSERT INTO inventory_company VALUES(false,'${otherId}','other','Other','owner-free')`]) await assert.rejects(poolA.query(query));
  assert.deepEqual((await poolA.query('SELECT * FROM inventory_company')).rows, profile);
  for(const pool of [poolA,poolB])await pool.query('INSERT INTO schema_migrations(name,checksum)VALUES($1,$2)',['005_inventory_company.sql',digest(sql)]);
  // Deliberate synthetic fixture preparation only. No production reassignment API.
  await poolB.query('ALTER TABLE inventory_company DISABLE TRIGGER inventory_company_immutable');
  await poolB.query("UPDATE inventory_company SET id=$1,slug='synthetic-other',display_name='Synthetic Other'", [otherId]);
  await poolB.query('ALTER TABLE inventory_company ENABLE TRIGGER inventory_company_immutable');
  dbA = configuredDb(a, ZENTRA_COMPANY_ID); dbB = configuredDb(b, otherId); wrong = configuredDb(b, ZENTRA_COMPANY_ID);
});
test('integration bindings require the exact firm, seller and environment and reject reassignment', {skip:!enabled},async()=>{
  assert.ok(dbA&&dbB&&poolA&&poolB);
  const migration=await readFile(resolve(apiRoot,'migrations/006_company_integration.sql'),'utf8');
  await poolA.query(migration);await poolB.query(migration);
  const a={companyId:ZENTRA_COMPANY_ID,sellerId:'123',environment:'stage' as const};
  await assert.rejects(assertIntegration(dbA,a),IntegrationOwnershipError);
  for(const seller of ['123%','0123'])await assert.rejects(poolA.query("INSERT INTO inventory_integrations VALUES('trendyol',$1,'stage',$2)",[a.companyId,seller]));
  await poolA.query("INSERT INTO inventory_integrations VALUES('trendyol',$1,'stage','123')",[a.companyId]);
  await poolB.query("INSERT INTO inventory_integrations VALUES('trendyol',$1,'stage','123')",[otherId]);
  await assertIntegration(dbA,a);await assertIntegration(dbB,{...a,companyId:otherId});
  for(const identity of [{...a,companyId:otherId},{...a,sellerId:'456'},{...a,environment:'production' as const}])
    await assert.rejects(assertIntegration(dbA,identity),IntegrationOwnershipError);
  await assert.rejects(assertIntegration(dbB,a),IntegrationOwnershipError);
  for(const sql of ["UPDATE inventory_integrations SET seller_id='456'",'DELETE FROM inventory_integrations','TRUNCATE inventory_integrations'])await assert.rejects(poolA.query(sql));
  await assertIntegration(dbA,a);
  // Keep the original 001-004 -> 005 preservation assertion above, then bring
  // both isolated company copies to the actual HTTP/runtime schema contract.
  for(const pool of [poolA,poolB]){
    await pool.query('INSERT INTO schema_migrations(name,checksum)VALUES($1,$2)',['006_company_integration.sql',digest(migration)]);
    for(const name of (await readdir(resolve(apiRoot,'migrations'))).filter(name=>name.endsWith('.sql')&&name>'006_company_integration.sql').sort()){
      const sql=await readFile(resolve(apiRoot,'migrations',name),'utf8');await pool.query(sql);await pool.query('INSERT INTO schema_migrations(name,checksum)VALUES($1,$2)',[name,digest(sql)]);
    }
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM schema_migrations')).rows[0].n,19);
  }
});
test('wrong-company connection rejects reads, transactions, queue, cache and inbox before business SQL', { skip: !enabled }, async () => {
  assert.ok(wrong && dbA && dbB && poolB);
  const before = await snapshot(poolB); let entered = false;
  for (const table of ['products', 'sync_jobs', 'channel_taxonomy_cache', 'integration_inbox', 'idempotency_records'])
    await assert.rejects(wrong.query('SELECT * FROM ' + table), /COMPANY_DATABASE_MISMATCH/);
  await assert.rejects(wrong.tx(async () => { entered = true; }), /COMPANY_DATABASE_MISMATCH/);
  await assert.rejects(wrong.connect(), /COMPANY_DATABASE_MISMATCH/);
  await assert.rejects(wrong.companyProfile(), /COMPANY_DATABASE_MISMATCH/);
  assert.equal(entered, false); assert.deepEqual(await snapshot(poolB), before);
  assert.equal((await dbA.query('SELECT id FROM products')).rows[0].id, productA);
  assert.equal((await dbB.query('SELECT id FROM products')).rows[0].id, productB);
  assert.equal((await dbA.query('SELECT id FROM products WHERE id=$1', [productB])).rowCount, 0);
  assert.equal((await dbB.query('SELECT id FROM products WHERE id=$1', [productA])).rowCount, 0);
  assert.equal((await dbA.companyProfile()).accountKind, 'owner-free');
});
test('actual HTTP profile and catalogue ignore foreign selectors; a foreign session cannot authorize ZN', { skip: !enabled }, async t => {
  assert.ok(dbA);
  imageFixture=await mkdtemp(resolve(tmpdir(),'zentra-http-images-'));
  for(const id of [ZENTRA_COMPANY_ID,otherId])await mkdir(resolve(imageFixture,id,'images'),{recursive:true});
  await writeFile(resolve(imageFixture,ZENTRA_COMPANY_ID,'images','same.png'),'synthetic-company-a');
  await writeFile(resolve(imageFixture,otherId,'images','same.png'),'synthetic-company-b');
  await writeFile(resolve(imageFixture,otherId,'images','foreign.png'),'synthetic-company-b');
  settings.companyFilesRoot=imageFixture;
  process.env.ZENTRA_NO_LISTEN = 'true'; const { bootstrap } = await import('../src/main.js');
  app = await bootstrap(0); const base = (await app.getUrl()) + '/api';
  await t.test('HTTP rejects an actual foreign file symbolic link when the native privilege exists',async linkTest=>{
    try{await symlink(resolve(imageFixture!,otherId,'images','foreign.png'),resolve(imageFixture!,ZENTRA_COMPANY_ID,'images','escape.png'),'file');}
    catch(error){if(process.platform==='win32'&&(error as NodeJS.ErrnoException).code==='EPERM'){linkTest.skip('Windows file symlink privilege unavailable; the parent HTTP/tenant checks run, this file-link HTTP subcase remains NOT RUN.');return;}throw error;}
    assert.equal((await fetch((await app!.getUrl())+'/images/escape.png',{headers:{Cookie:'zn_session='+tokenA}})).status,404);
  });
  assert.equal((await fetch(base + '/company/profile')).status, 401);
  assert.equal((await fetch(base + '/company/profile', { headers: { Cookie: 'zn_session=' + tokenB } })).status, 401);
  const headers = { Cookie: 'zn_session=' + tokenA, 'X-Company-Id': otherId };
  const reply = await fetch(base + '/company/profile?companyId=' + otherId, { headers });
  assert.equal(reply.status, 200); assert.deepEqual(await reply.json(), { productName: 'Zentra Inventory', company: {
    id: ZENTRA_COMPANY_ID, slug: 'default-company', displayName: 'Default Company', accountKind: 'owner-free',
  } });
  assert.equal((await fetch(base + '/companies/' + otherId + '/profile', { headers })).status, 404);
  assert.equal((await fetch(base + '/products/' + productB, { headers })).status, 404);
  const product = await fetch(base + '/products/' + productA + '?companyId=' + otherId, { headers });
  assert.equal(product.status, 200); assert.equal((await product.json()).modelCode, '990338');
  const images=(await app.getUrl())+'/images/';
  const image=await fetch(images+'same.png?companyId='+otherId,{headers});
  assert.equal(image.status,200);assert.equal(await image.text(),'synthetic-company-a');assert.equal(image.headers.get('x-content-type-options'),'nosniff');
  for(const path of ['foreign.png','escape.png','%2e%2e%2fforeign.png',otherId+'/same.png'])assert.equal((await fetch(images+path,{headers})).status,404);
  const head=await fetch(images+'same.png',{method:'HEAD'});assert.equal(head.status,200);assert.equal(await head.text(),'');
  assert.equal((await fetch(images+'same.png',{method:'POST'})).status,405);
});
test('HTTP variant proposal creates a unique zero-stock variant without changing existing identity or balance', {skip:!enabled},async()=>{
  assert.ok(app&&dbA);const base=(await app.getUrl())+'/api';
  const headers={Cookie:'zn_session='+tokenA,'X-CSRF-Token':'synthetic-csrf','Content-Type':'application/json'};
  assert.equal((await fetch(base+'/products/'+productA+'/variant-identity?color=Beyaz&size=M')).status,401);
  assert.equal((await fetch(base+'/products/'+productB+'/variant-identity?color=Beyaz&size=M',{headers})).status,404);
  const proposal=await(await fetch(base+'/products/'+productA+'/variant-identity?color=Beyaz&size=M',{headers})).json();
  assert.equal(proposal.modelCode,'990338');assert.equal(proposal.sku,'990338-BYZ-M');assert.match(proposal.barcode,/^ZI-[0-9A-F]{32}$/);
  assert.equal((await dbA.query('SELECT count(*)::int AS n FROM variants')).rows[0].n,1);
  const body={sku:proposal.sku,barcode:proposal.barcode,options:{color:'Beyaz',size:'M'},priceCents:100,listPriceCents:120,vatRate:10,origin:'TR',version:1};
  const created=await fetch(base+'/products/'+productA+'/variants',{method:'POST',headers:{...headers,'Idempotency-Key':randomUUID()},body:JSON.stringify(body)});
  assert.equal(created.status,201);const result=await created.json();assert.equal(result.variant.balance,0);
  const old=(await dbA.query('SELECT v.sku,v.barcode,b.balance FROM variants v JOIN inventory_balances b ON b.variant_id=v.id WHERE v.id=$1',[variantA])).rows[0];
  assert.deepEqual(old,{sku:'990338-WH-M',barcode:'INTERNAL-990338-WH-M',balance:17});
  const duplicate=await fetch(base+'/products/'+productA+'/variants',{method:'POST',headers:{...headers,'Idempotency-Key':randomUUID()},body:JSON.stringify({...body,sku:'OTHER-SKU',version:2})});
  assert.equal(duplicate.status,409);assert.equal((await dbA.query('SELECT count(*)::int AS n FROM variants')).rows[0].n,2);
  assert.equal((await fetch(base+'/products/'+productA+'/variant-identity?color=Beyaz&size=M',{headers})).status,409);
});
