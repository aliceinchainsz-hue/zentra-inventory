import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Db, canonicalUuid, hash, type Tx } from '../src/db.js';
import { StaffListsService } from '../src/staff-lists.js';
import { settings } from '../src/config.js';
import type { Actor } from '../src/auth.js';

const enabled = process.env.ZENTRA_INTEGRATION_TEST === 'true';
const readModes: Array<{ isolation: string; readOnly: string }> = [];
class ProbeDb extends Db {
  override async tx<T>(fn: (client: Tx) => Promise<T>): Promise<T> {
    return super.tx(async client => {
      const result = await fn(client);
      readModes.push({ isolation: (await client.query('SHOW transaction_isolation')).rows[0].transaction_isolation,
        readOnly: (await client.query('SHOW transaction_read_only')).rows[0].transaction_read_only });
      return result;
    });
  }
}
const db = new ProbeDb(), lists = new StaffListsService(db);
const admin: Actor = { id: randomUUID(), email: `sales-review-${randomUUID()}@example.invalid`, name: 'Sales review test', role: 'admin' };
const operator: Actor = { id: randomUUID(), email: `sales-review-operator-${randomUUID()}@example.invalid`, name: 'Sales review operator', role: 'operator' };
const session = randomBytes(32).toString('hex'), csrf = randomBytes(32).toString('hex');
let app: INestApplication | undefined, base = '';
const headers = { Cookie: `zn_session=${session}` };

before(async () => {
  if (!enabled) return;
  assert.match(new URL(settings.databaseUrl).pathname, /^\/zentra_test_[0-9]+$/, 'Sales review fixtures require the configured isolated acceptance database.');
  assert.match((await db.query('SELECT current_database() AS name')).rows[0].name, /^zentra_test_[0-9]+$/, 'Verify the connected database before any fixture write.');
  for (const actor of [admin, operator]) await db.query('INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,$4,$5)', [actor.id, actor.email, actor.name, 'not-a-login-hash', actor.role]);
  await db.query("INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [hash(session), operator.id, csrf]);
  process.env.ZENTRA_NO_LISTEN = 'true';
  const { bootstrap } = await import('../src/main.js');
  app = await bootstrap(0); base = (await app.getUrl()) + '/api';
});
after(async () => { await app?.close(); await db.onModuleDestroy(); });

type Sale = { id: string; status: string; channel: 'website' | 'trendyol'; externalId: string };
const tiedAt = '2025-01-02T03:04:05.123456Z';
async function fixtures(statuses: string[], prefix = `SR-${randomUUID()} İPEK %_ `) {
  const sales: Sale[] = [];
  for (const [index, status] of statuses.entries()) {
    const id = randomUUID(), channel = status === 'confirmed' ? 'trendyol' : 'website', externalId = `${prefix}${index}`;
    await db.query('INSERT INTO sales(id,channel,external_id,status,total_cents,created_at) VALUES($1,$2,$3,$4,13700,$5)', [id, channel, externalId, status, tiedAt]);
    sales.push({ id, status, channel, externalId });
  }
  return { prefix, sales };
}
const decode = (cursor: string) => JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { resource: string; scope: string; asOf: string; revision: string; after: { id: string; createdAt: string } | null };
async function snapshot(ids: string[]) {
  return {
    sales: (await db.query('SELECT id,channel,external_id,status,total_cents,expires_at,created_at,updated_at FROM sales WHERE id=ANY($1::uuid[]) ORDER BY id', [ids])).rows,
    movements: (await db.query('SELECT id,kind,delta,reserved_delta,allocated_delta,balance_after FROM inventory_movements WHERE reference=ANY($1::text[]) ORDER BY id', [ids])).rows,
    audit: (await db.query('SELECT id,action,entity_id,md5(detail::text) AS detail_fingerprint FROM audit_logs WHERE entity_id=ANY($1::text[]) ORDER BY id', [ids])).rows,
    operations: (await db.query("SELECT scope,key,request_hash,md5(response::text) AS response_fingerprint FROM idempotency_records WHERE scope='orders-review' OR response->>'id'=ANY($1::text[]) ORDER BY scope,key", [ids])).rows,
  };
}
function privateFieldsAbsent(value: unknown) {
  const encoded = JSON.stringify(value);
  assert.doesNotMatch(encoded, /token_hash|password_hash|csrf_token|customer|address|request_hash|idempotency/);
  assert.equal(encoded.includes(session), false); assert.equal(encoded.includes(csrf), false);
}
function assertChanged(error: unknown) {
  const candidate = error as { getStatus?: () => number; getResponse?: () => unknown };
  assert.equal(candidate.getStatus?.(), 409);
  assert.equal((candidate.getResponse?.() as { code?: string })?.code, 'STAFF_LIST_CHANGED');
  return true;
}

test('review counts partition the entire literal search before filtering and retain every raw status including long/prototype/blank codes', { skip: !enabled }, async () => {
  const statuses = ['pending', 'paid', 'paid', 'failed', 'expired', 'needs_review', 'confirmed', '', 'all', '__proto__', ' PAID ', 'PAID', `future_${'x'.repeat(240)}`];
  const { prefix, sales } = await fixtures(statuses);
  const before = await snapshot(sales.map(sale => sale.id)); readModes.length = 0;
  const page = await lists.orderReview({ search: prefix }, admin);
  assert.deepEqual(readModes, [{ isolation: 'repeatable read', readOnly: 'on' }]);
  assert.equal(page.total, statuses.length); assert.equal(page.items.length, statuses.length); assert.equal(page.summary!.sales, statuses.length);
  assert.equal(page.summary!.statuses.reduce((sum, row) => sum + row.count, 0), statuses.length);
  const expected = [...new Set(statuses)].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  assert.deepEqual(page.summary!.statuses.map(row => row.status), expected);
  for (const status of expected) assert.equal(page.summary!.statuses.find(row => row.status === status)!.count, statuses.filter(value => value === status).length);
  assert.ok(page.items.some(row => row.status === statuses.at(-1)), 'All preserves an untruncated stored status beyond the query bound.');
  const confirmed = page.items.find(row => row.status === 'confirmed')!; assert.equal(confirmed.channel, 'trendyol'); assert.equal(confirmed.totalCents, null);
  assert.equal(page.items.find(row => row.status === 'paid')!.totalCents, 13700);
  assert.deepEqual(Object.keys(page).sort(), ['items', 'total', 'pageCursor', 'nextCursor', 'asOf', 'summary'].sort());
  privateFieldsAbsent(page); assert.deepEqual(await snapshot(sales.map(sale => sale.id)), before);
});

test('omitted All is distinct from literal blank/all/prototype/space/case statuses and each exact filter retains prefilter counts', { skip: !enabled }, async () => {
  const raw = ['', 'all', '__proto__', 'paid', 'PAID', ' paid ', 'future_state'];
  const { prefix } = await fixtures(raw);
  const all = await lists.orderReview({ search: prefix }, operator); assert.equal(all.total, raw.length);
  for (const status of raw) {
    const selected = await lists.orderReview({ search: prefix, status }, operator);
    assert.equal(selected.total, 1); assert.equal(selected.items.length, 1); assert.equal(selected.items[0]!.status, status);
    assert.deepEqual(selected.summary, all.summary); assert.notEqual(decode(selected.pageCursor).scope, decode(all.pageCursor).scope);
  }
  const none = await lists.orderReview({ search: prefix, status: 'missing-raw-state' }, operator);
  assert.equal(none.total, 0); assert.deepEqual(none.items, []); assert.deepEqual(none.summary, all.summary);
});

test('review literal Turkish/wildcard search uses the existing sale ID/channel/external reference/order number fields', { skip: !enabled }, async () => {
  const { prefix, sales } = await fixtures(['needs_review', 'confirmed']);
  await fixtures(['needs_review'], prefix.replace('%_', 'ab'));
  const literal = await lists.orderReview({ search: prefix.toLocaleLowerCase('tr') }, admin);
  assert.equal(literal.total, 2); assert.equal(literal.summary!.sales, 2);
  const provider = sales.find(sale => sale.channel === 'trendyol')!, number = `Özel ${randomUUID()} %_ `;
  await db.query('INSERT INTO external_orders(sale_id,seller_id,order_number) VALUES($1,$2,$3)', [provider.id, `test-seller-${randomUUID()}`, number]);
  const byNumber = await lists.orderReview({ search: number }, admin);
  assert.equal(byNumber.total, 1); assert.equal(byNumber.items[0]!.id, provider.id); assert.equal(byNumber.items[0]!.totalCents, null);
  assert.equal((await lists.orderReview({ search: sales[0]!.id.toUpperCase() }, admin)).total, 1);
});

test('more than one page of tied timestamps is complete, stable and reversible with six-digit cursor positions', { skip: !enabled }, async () => {
  const { prefix, sales } = await fixtures([...Array.from({ length: 75 }, () => 'needs_review'), 'paid', 'pending', 'confirmed']);
  const expected = sales.filter(sale => sale.status === 'needs_review').sort((a, b) => a.id < b.id ? 1 : a.id > b.id ? -1 : 0).map(sale => sale.id);
  const first = await lists.orderReview({ search: prefix, status: 'needs_review', limit: '50' }, admin);
  assert.equal(first.total, 75); assert.equal(first.items.length, 50); assert.equal(first.summary!.sales, 78); assert.ok(first.nextCursor);
  assert.equal(decode(first.nextCursor!).after!.createdAt, tiedAt);
  const second = await lists.orderReview({ search: prefix, status: 'needs_review', limit: '50', cursor: first.nextCursor! }, admin);
  assert.equal(second.items.length, 25); assert.equal(second.nextCursor, null); assert.equal(second.asOf, first.asOf);
  assert.deepEqual([...first.items, ...second.items].map(row => row.id), expected);
  const previous = await lists.orderReview({ search: prefix, status: 'needs_review', limit: '50', cursor: first.pageCursor }, admin);
  assert.deepEqual(previous.items, first.items); assert.equal(previous.pageCursor, first.pageCursor);
});

test('snapshot insertions stay outside retained pages and a fresh review sees them', { skip: !enabled }, async () => {
  const { prefix } = await fixtures(Array.from({ length: 4 }, () => 'needs_review'));
  const first = await lists.orderReview({ search: prefix, status: 'needs_review', limit: '2' }, admin);
  await db.query("INSERT INTO sales(id,channel,external_id,status,created_at) VALUES($1,'website',$2,'needs_review',$3::timestamptz+interval '1 microsecond')", [randomUUID(), `${prefix}after-snapshot`, first.asOf]);
  const next = await lists.orderReview({ search: prefix, status: 'needs_review', limit: '2', cursor: first.nextCursor! }, admin);
  assert.equal(next.total, 4); assert.equal(next.summary!.sales, 4); assert.equal(next.asOf, first.asOf);
  const fresh = await lists.orderReview({ search: prefix, status: 'needs_review', limit: '2' }, admin);
  assert.equal(fresh.total, 5); assert.equal(fresh.summary!.sales, 5);
});

test('outside-selected state changes update counts while selected entry or exit requires the known membership restart', { skip: !enabled }, async () => {
  const { prefix, sales } = await fixtures(['needs_review', 'needs_review', 'needs_review', 'needs_review', 'pending']);
  const first = await lists.orderReview({ search: prefix, status: 'needs_review', limit: '2' }, admin), outside = sales[4]!;
  await db.query("UPDATE sales SET status='failed',updated_at=now() WHERE id=$1", [outside.id]);
  const next = await lists.orderReview({ search: prefix, status: 'needs_review', limit: '2', cursor: first.nextCursor! }, admin);
  assert.equal(next.total, 4); assert.equal(next.summary!.sales, 5); assert.equal(next.summary!.statuses.find(row => row.status === 'failed')!.count, 1);
  assert.equal(next.summary!.statuses.some(row => row.status === 'pending'), false);
  await db.query("UPDATE sales SET status='paid',updated_at=now() WHERE id=$1", [sales[0]!.id]);
  await assert.rejects(() => lists.orderReview({ search: prefix, status: 'needs_review', limit: '2', cursor: first.nextCursor! }, admin), assertChanged);
  const refreshed = await lists.orderReview({ search: prefix, status: 'needs_review', limit: '2' }, admin);
  await db.query("UPDATE sales SET status='needs_review',updated_at=now() WHERE id=$1", [outside.id]);
  await assert.rejects(() => lists.orderReview({ search: prefix, status: 'needs_review', limit: '2', cursor: refreshed.nextCursor! }, admin), assertChanged);
});

test('All membership remains stable while its live row statuses and counts change within the same cohort', { skip: !enabled }, async () => {
  const { prefix } = await fixtures(['pending', 'pending', 'pending']);
  const first = await lists.orderReview({ search: prefix, limit: '2' }, admin), id = first.items[0]!.id;
  await db.query("UPDATE sales SET status='paid',updated_at=now() WHERE id=$1", [id]);
  const same = await lists.orderReview({ search: prefix, limit: '2', cursor: first.pageCursor }, admin);
  assert.equal(same.items[0]!.status, 'paid'); assert.equal(same.summary!.statuses.find(row => row.status === 'paid')!.count, 1);
  assert.equal(decode(same.pageCursor).revision, decode(first.pageCursor).revision); assert.equal(same.asOf, first.asOf);
});

test('review cursors bind resource, actor, role, literal search/status and limit without normalizing opaque status values', { skip: !enabled }, async () => {
  const { prefix } = await fixtures(['needs_review', 'needs_review', 'needs_review', '']);
  const query = { search: prefix, status: 'needs_review', limit: '2' }, first = await lists.orderReview(query, admin);
  for (const changed of [{ ...query, status: '' }, { ...query, status: 'all' }, { search: prefix, limit: '2' }, { ...query, search: prefix + ' ' }, { ...query, limit: '3' }]) {
    await assert.rejects(() => lists.orderReview({ ...changed, cursor: first.pageCursor }, admin), error => (error as { getStatus?: () => number }).getStatus?.() === 400);
  }
  await assert.rejects(() => lists.orderReview({ ...query, cursor: first.pageCursor }, operator), error => (error as { getStatus?: () => number }).getStatus?.() === 400);
  await assert.rejects(() => lists.orderReview({ ...query, cursor: first.pageCursor }, { ...admin, role: 'operator' }), error => (error as { getStatus?: () => number }).getStatus?.() === 400);
  assert.deepEqual((await lists.orderReview({ ...query, cursor: first.pageCursor }, { ...admin, id: admin.id.toUpperCase() })).items, first.items);
  await assert.rejects(() => lists.orders({ search: prefix, limit: '2', cursor: first.pageCursor }, admin));
  const old = await lists.orders({ search: prefix, limit: '2' }, admin);
  await assert.rejects(() => lists.orderReview({ search: prefix, limit: '2', cursor: old.pageCursor }, admin));
  for (const invalid of [{ status: 'x'.repeat(201) }, { status: ['paid'] }, { limit: '101' }, { search: 'x'.repeat(201) }, { cursor: '!' }, { state: 'paid' }]) await assert.rejects(() => lists.orderReview(invalid, admin));
});

test('the original five readers retain exact keys, strict queries and their original cursor scope formula', { skip: !enabled }, async () => {
  const { prefix } = await fixtures(['paid']);
  const readers = [
    { resource: 'products', query: { limit: '2', search: prefix }, call: () => lists.products({ limit: '2', search: prefix }, admin) },
    { resource: 'orders', query: { limit: '2', search: prefix }, call: () => lists.orders({ limit: '2', search: prefix }, admin) },
    { resource: 'movements', query: { limit: '2' }, call: () => lists.movements({ limit: '2' }, admin) },
    { resource: 'audit', query: { limit: '2' }, call: () => lists.audit({ limit: '2' }, admin) },
    { resource: 'issues', query: { limit: '2' }, call: () => lists.issues({ limit: '2' }, admin) },
  ];
  for (const reader of readers) {
    const page = await reader.call(), token = decode(page.pageCursor);
    assert.deepEqual(Object.keys(page).sort(), ['items', 'total', 'pageCursor', 'nextCursor', 'asOf'].sort());
    const search = 'search' in reader.query ? reader.query.search : null;
    assert.equal(token.scope, hash(JSON.stringify({ resource: reader.resource, actorId: canonicalUuid(admin.id), role: admin.role, limit: 2, search, variantId: null, asOf: page.asOf })));
    assert.equal(token.resource, reader.resource);
  }
  await assert.rejects(() => lists.orders({ search: prefix, status: 'paid' }, admin));
});

test('literal review route authenticates active operators without CSRF, returns no secrets and leaves the old endpoint schema intact', { skip: !enabled }, async () => {
  const { prefix, sales } = await fixtures(['needs_review', 'confirmed']);
  const path = `/orders/review?search=${encodeURIComponent(prefix)}&status=needs_review&limit=50`, before = await snapshot(sales.map(sale => sale.id));
  assert.equal((await fetch(base + path)).status, 401); assert.equal((await fetch(base + '/orders/review?status=' + 'x'.repeat(201))).status, 401);
  const response = await fetch(base + path, { headers }); assert.equal(response.status, 200, 'Literal review must resolve before the UUID detail route.');
  assert.equal(response.headers.get('cache-control'), 'no-store'); const result = await response.json();
  assert.equal(result.total, 1); assert.equal(result.summary.sales, 2); privateFieldsAbsent(result);
  assert.deepEqual(await snapshot(sales.map(sale => sale.id)), before);
  for (const query of ['status=' + 'x'.repeat(201), 'status=paid&status=failed', 'limit=0', 'state=paid', 'cursor=!']) {
    const bad = await fetch(base + '/orders/review?' + query, { headers }); assert.equal(bad.status, 400); assert.deepEqual(Object.keys(await bad.json()), ['message']);
  }
  assert.equal((await fetch(base + '/orders?status=paid', { headers })).status, 400, 'No status opt-in was added to the existing endpoint.');
  const old = await fetch(base + '/orders?search=' + encodeURIComponent(prefix), { headers }); assert.equal(old.status, 200);
  assert.deepEqual(Object.keys(await old.json()).sort(), ['items', 'total', 'pageCursor', 'nextCursor', 'asOf'].sort());
});

test('review HTTP rejects a deactivated staff session and never converts that denial into a blank queue', { skip: !enabled }, async () => {
  await db.query('UPDATE users SET active=false WHERE id=$1', [operator.id]);
  const response = await fetch(base + '/orders/review', { headers }); assert.equal(response.status, 401);
  assert.deepEqual(Object.keys(await response.json()), ['message']);
});
