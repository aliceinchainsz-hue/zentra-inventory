import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import * as argon2 from 'argon2';
import type { Request, Response } from 'express';
import { ConflictException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { AuthService, type Actor } from '../src/auth.js';
import { Db, hash } from '../src/db.js';
import { settings } from '../src/config.js';

const enabled = process.env.ZENTRA_INTEGRATION_TEST === 'true';

// Each test has its own schema inside the acceptance database. No ordinary
// catalog, existing users or external service is a fixture for these tests.
async function isolated(run: (db: Db, auth: AuthService) => Promise<void>) {
  assert.match(new URL(settings.databaseUrl).pathname, /^\/zentra_test_[0-9]+$/);
  const schema = `zn_user_access_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: settings.databaseUrl });
  let db: Db | undefined;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    db = Object.create(Db.prototype) as Db;
    Object.defineProperty(db, 'pool', { value: new pg.Pool({ connectionString: settings.databaseUrl, options: `-c search_path=${schema}` }) });
    await db.query(await readFile(new URL('../migrations/001_core.sql', import.meta.url), 'utf8'));
    await db.query(await readFile(new URL('../migrations/015_user_permissions.sql', import.meta.url), 'utf8'));
    await run(db, new AuthService(db));
  } finally {
    await db?.onModuleDestroy();
    assert.match(schema, /^zn_user_access_test_[0-9a-f]{32}$/);
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
}

async function user(db: Db, role: Actor['role'] = 'admin', active = true, passwordHash = 'not-a-login-hash'): Promise<Actor> {
  const actor: Actor = { id: randomUUID(), email: `${randomUUID()}@example.invalid`, name: 'Access test', role };
  await db.query('INSERT INTO users(id,email,name,password_hash,role,active) VALUES($1,$2,$3,$4,$5,$6)', [actor.id, actor.email, actor.name, passwordHash, role, active]);
  return actor;
}
async function session(db: Db, actor: Actor) {
  const token = randomUUID() + randomUUID();
  await db.query("INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [hash(token), actor.id, randomUUID()]);
  return { cookies: { zn_session: token } } as unknown as Request;
}
async function access(db: Db, id: string) { return (await db.query('SELECT role,active FROM users WHERE id=$1', [id])).rows[0]; }
async function sessions(db: Db, id: string) { return (await db.query('SELECT count(*)::int AS count FROM sessions WHERE user_id=$1', [id])).rows[0].count as number; }
async function accessAudits(db: Db, id: string) { return (await db.query("SELECT detail FROM audit_logs WHERE action='users.access' AND entity_id=$1 ORDER BY created_at", [id])).rows; }

test('operators and stale or inactive administrators cannot manage account access', { skip: !enabled }, async () => isolated(async (db, auth) => {
  const target = await user(db, 'operator'), operator = await user(db, 'operator'), inactive = await user(db, 'admin', false);
  await assert.rejects(() => auth.updateUserAccess(target.id, { active: false }, operator, randomUUID()), ForbiddenException);
  await assert.rejects(() => auth.updateUserAccess(target.id, { active: false }, { ...operator, role: 'admin' }, randomUUID()), ForbiddenException);
  await assert.rejects(() => auth.updateUserAccess(target.id, { active: false }, inactive, randomUUID()), ForbiddenException);
  assert.deepEqual(await access(db, target.id), { role: 'operator', active: true });
  assert.equal((await accessAudits(db, target.id)).length, 0);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM idempotency_records')).rows[0].count, 0);
}));

test('the final active administrator survives disable and demotion, including self changes', { skip: !enabled }, async () => isolated(async (db, auth) => {
  const admin = await user(db), inactive = await user(db, 'admin', false);
  const ownSession = await session(db, admin);
  await assert.rejects(() => auth.updateUserAccess(admin.id, { active: false }, admin, randomUUID()), ConflictException);
  await assert.rejects(() => auth.updateUserAccess(admin.id, { role: 'operator' }, admin, randomUUID()), ConflictException);
  assert.deepEqual(await access(db, admin.id), { role: 'admin', active: true });
  assert.deepEqual(await access(db, inactive.id), { role: 'admin', active: false });
  assert.equal((await auth.session(ownSession)).user.role, 'admin');
  assert.equal((await accessAudits(db, admin.id)).length, 0);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM idempotency_records')).rows[0].count, 0);
}));

test('concurrent self demotions leave one active administrator and commit one access audit', { skip: !enabled }, async () => isolated(async (db, auth) => {
  const first = await user(db), second = await user(db);
  const results = await Promise.allSettled([
    auth.updateUserAccess(first.id, { role: 'operator' }, first, randomUUID()),
    auth.updateUserAccess(second.id, { role: 'operator' }, second, randomUUID()),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal((await db.query("SELECT count(*)::int AS count FROM users WHERE active=true AND role='admin'")).rows[0].count, 1);
  assert.equal((await db.query("SELECT count(*)::int AS count FROM audit_logs WHERE action='users.access'")).rows[0].count, 1);
}));

test('concurrent mutual demotions recheck the acting administrator under the management lock', { skip: !enabled }, async () => isolated(async (db, auth) => {
  const first = await user(db), second = await user(db);
  const results = await Promise.allSettled([
    auth.updateUserAccess(second.id, { role: 'operator' }, first, randomUUID()),
    auth.updateUserAccess(first.id, { role: 'operator' }, second, randomUUID()),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const rejected = results.find(result => result.status === 'rejected');
  assert.ok(rejected?.status === 'rejected' && rejected.reason instanceof ForbiddenException);
  assert.equal((await db.query("SELECT count(*)::int AS count FROM users WHERE active=true AND role='admin'")).rows[0].count, 1);
}));

test('role changes revoke every target session while preserving unrelated sessions and limited audit data', { skip: !enabled }, async () => isolated(async (db, auth) => {
  const admin = await user(db), target = await user(db);
  const targetOne = await session(db, target), targetTwo = await session(db, target), adminSession = await session(db, admin);
  const result = await auth.updateUserAccess(target.id, { role: 'operator' }, admin, randomUUID());
  assert.equal(result.changed, true); assert.equal(result.revokedSessions, 2);
  assert.deepEqual(Object.keys(result.user).sort(), ['active', 'email', 'id', 'name', 'role']);
  assert.deepEqual(await access(db, target.id), { role: 'operator', active: true });
  await assert.rejects(() => auth.session(targetOne), UnauthorizedException);
  await assert.rejects(() => auth.session(targetTwo), UnauthorizedException);
  assert.equal((await auth.session(adminSession)).user.id, admin.id);
  assert.deepEqual((await accessAudits(db, target.id))[0].detail, { before: { role: 'admin', active: true }, after: { role: 'operator', active: true }, revokedSessions: 2 });
}));

test('disabled users cannot log in and reactivation never restores revoked sessions', { skip: !enabled }, async () => isolated(async (db, auth) => {
  const admin = await user(db), target = await user(db, 'operator'), targetSession = await session(db, target);
  const result = await auth.updateUserAccess(target.id, { active: false }, admin, randomUUID());
  assert.equal(result.revokedSessions, 1);
  await assert.rejects(() => auth.login({ email: target.email, password: 'irrelevant-password' }, {} as Response), UnauthorizedException);
  await assert.rejects(() => auth.session(targetSession), UnauthorizedException);
  await auth.updateUserAccess(target.id, { active: true }, admin, randomUUID());
  assert.equal(await sessions(db, target.id), 0);
  await assert.rejects(() => auth.session(targetSession), UnauthorizedException);
}));

test('a no-op retains sessions and records no access-change audit', { skip: !enabled }, async () => isolated(async (db, auth) => {
  const admin = await user(db), ownSession = await session(db, admin);
  const result = await auth.updateUserAccess(admin.id, { role: 'admin', active: true }, admin, randomUUID());
  assert.equal(result.changed, false); assert.equal(result.revokedSessions, 0);
  assert.equal(await sessions(db, admin.id), 1);
  assert.equal((await auth.session(ownSession)).user.role, 'admin');
  assert.equal((await accessAudits(db, admin.id)).length, 0);
}));

test('entity-canonical replay preserves newer access while operation-key case remains opaque', { skip: !enabled }, async () => isolated(async (db, auth) => {
  const admin = await user(db), target = await user(db, 'operator'), key = 'abcdefab-' + randomUUID().slice(9);
  const first = await auth.updateUserAccess(target.id, { active: false, role: 'operator' }, admin, key);
  // These two opaque operation keys carry separate, intentional changes.
  await auth.updateUserAccess(target.id, { active: true }, admin, key.toUpperCase());
  const newSession = await session(db, target);
  const replay = await auth.updateUserAccess(target.id.toUpperCase(), { role: 'operator', active: false }, { ...admin, id: admin.id.toUpperCase() }, key);
  assert.deepEqual(replay, first);
  assert.deepEqual(await access(db, target.id), { role: 'operator', active: true });
  assert.equal((await auth.session(newSession)).user.id, target.id);
  assert.equal((await accessAudits(db, target.id)).length, 2);
  await assert.rejects(() => auth.updateUserAccess(target.id, { active: true }, admin, key), failure => failure instanceof ConflictException && (failure.getResponse() as { code?: string }).code === 'IDEMPOTENCY_CONFLICT');
}));

test('access input rejects unsupported fields, empty updates and missing operation keys', { skip: !enabled }, async () => isolated(async (db, auth) => {
  const admin = await user(db), target = await user(db, 'operator');
  await assert.rejects(() => auth.updateUserAccess(target.id, { active: false, password: 'unsupported-secret' }, admin, randomUUID()));
  await assert.rejects(() => auth.updateUserAccess(target.id, {}, admin, randomUUID()));
  await assert.rejects(() => auth.updateUserAccess(target.id, { active: false }, admin, undefined));
  assert.deepEqual(await access(db, target.id), { role: 'operator', active: true });
  assert.equal((await accessAudits(db, target.id)).length, 0);
}));

test('login that read an active account before deactivation cannot recreate a session afterward', { skip: !enabled }, async () => isolated(async (db, auth) => {
  const admin = await user(db), password = randomUUID() + randomUUID();
  const target = await user(db, 'operator', true, await argon2.hash(password, { type: argon2.argon2id }));
  const originalQuery = db.query.bind(db);
  let selected!: () => void, resume!: () => void;
  const read = new Promise<void>(resolve => { selected = resolve; });
  const gate = new Promise<void>(resolve => { resume = resolve; });
  Object.defineProperty(db, 'query', { value: async (sql: string, values?: unknown[]) => {
    const result = await originalQuery(sql, values);
    if (sql.startsWith('SELECT * FROM users WHERE email=')) { selected(); await gate; }
    return result;
  } });
  const login = auth.login({ email: target.email, password }, { cookie() { assert.fail('Disabled user received a session cookie.'); } } as unknown as Response);
  const rejectedLogin = assert.rejects(() => login, UnauthorizedException);
  try {
    await read;
    await auth.updateUserAccess(target.id, { active: false }, admin, randomUUID());
  } finally { resume(); }
  await rejectedLogin;
  assert.equal(await sessions(db, target.id), 0);
}));
