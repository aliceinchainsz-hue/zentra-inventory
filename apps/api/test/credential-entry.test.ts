import 'reflect-metadata';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ForbiddenException, type INestApplication } from '@nestjs/common';
import type { Request } from 'express';
import { Db, hash } from '../src/db.js';
import { CredentialEntryService, type CredentialEntryPort } from '../src/credential-entry.js';
import type { Actor } from '../src/auth.js';
import { ZENTRA_COMPANY_ID } from '../src/company-boundary.js';
import { syntheticIntegration } from './fixtures/integration-binding.js';

const enabled = process.env.ZENTRA_INTEGRATION_TEST === 'true', db = new Db();
const binding = { companyId: ZENTRA_COMPANY_ID, sellerId: '123', environment: 'stage' as const };
const actor: Actor = { id: randomUUID(), email: 'entry@example.invalid', name: 'Synthetic entry owner', role: 'admin' };
const request = { get: () => 'https', socket: {} } as unknown as Request;
let app: INestApplication | undefined;
type Receipt = Awaited<ReturnType<CredentialEntryPort['submit']>>;
function fakeGateway() {
  let version = 0, configured = false, prepareCalls = 0, submitCalls = 0, secure = true;
  const challenges = new Map<string, { actorId: string; version: number; expiresAt: string }>(), receipts = new Map<string, Receipt>();
  const port: CredentialEntryPort = {
    identity: binding, secureRequest: () => secure,
    async status() { return { configured, version, pending: false }; },
    async prepare(actorId, expected, action) {
      prepareCalls++; if (expected !== version) throw new Error('synthetic version conflict');
      const challengeId = randomUUID(), expiresAt = new Date(Date.now() + 60_000).toISOString();
      challenges.set(challengeId, { actorId, version, expiresAt }); return { challengeId, expiresAt, version,action };
    },
    async submit(input) {
      const c = challenges.get(input.challengeId);
      if (!c || c.actorId !== input.actorId || c.version !== input.version || Date.parse(c.expiresAt) <= Date.now()) throw new Error('synthetic challenge conflict');
      if (receipts.has(input.challengeId)) return receipts.get(input.challengeId)!;
      if (input.version !== version) throw new Error('synthetic old version');
      assert.equal(input.apiKey, 'synthetic-key'); assert.equal(input.apiSecret, 'synthetic-secret');
      submitCalls++; configured = true; version++;
      const receipt: Receipt = { ...binding, challengeId: input.challengeId, version, action:'store', configured: true, writesEnabled: false, providerContacted: false };
      receipts.set(input.challengeId, receipt); return receipt;
    },
    async revoke() { throw new Error('synthetic unsupported revoke'); },
    async cancel(_actorId,challengeId) { return {state:'cancelled',challengeId}; },
    async receipt(actorId, challengeId) { return challenges.get(challengeId)?.actorId === actorId ? receipts.get(challengeId) ?? null : null; }
  };
  return { port, calls: () => ({ prepareCalls, submitCalls }), insecure: () => { secure = false; }, expire: (id: string) => { challenges.get(id)!.expiresAt = new Date(0).toISOString(); } };
}
const payload = (c: { challengeId: string; version: number }) => ({ ...binding, challengeId:c.challengeId, version:c.version, apiKey: 'synthetic-key', apiSecret: 'synthetic-secret' });
before(async () => { if (!enabled) return; await syntheticIntegration(db); await db.query("INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,'synthetic-no-login','admin')", [actor.id, actor.email, actor.name]); });
after(async () => { await app?.close(); await db.onModuleDestroy(); });

test('default entry stays unavailable and never receives secrets into a store', { skip: !enabled }, async () => {
  const service = new CredentialEntryService(db), raw = payload({ challengeId: randomUUID(), version: 0 });
  assert.deepEqual(await service.status(request, actor), { available: false, companyId: binding.companyId, reason: 'SECURE_ENTRY_NOT_CONFIGURED' });
  await assert.rejects(service.submit(raw, request, actor), /bu ortamda hazır değil/); assert.equal('apiKey' in raw, false); assert.equal('apiSecret' in raw, false);
});
test('wrong account identity and plain/forwarded HTTPS claims cannot prepare a challenge', { skip: !enabled }, async () => {
  for (const identity of [{ ...binding, sellerId: '456' }, { ...binding, environment: 'production' as const }, { ...binding, companyId: randomUUID() }]) {
    const fake = fakeGateway(), service = new CredentialEntryService(db, { ...fake.port, identity });
    await assert.rejects(service.prepare({ ...binding, version: 0 }, request, actor), /hazır değil/); assert.equal(fake.calls().prepareCalls, 0);
  }
  const fake = fakeGateway(); fake.insecure();
  await assert.rejects(new CredentialEntryService(db, fake.port).prepare({ ...binding, version: 0 }, request, actor), /HTTPS|doğrulaması/); assert.equal(fake.calls().prepareCalls, 0);
});
test('current database admin role is required even when a caller supplies an old admin actor', { skip: !enabled }, async () => {
  const fake = fakeGateway(), service = new CredentialEntryService(db, fake.port);
  for (const sql of ["UPDATE users SET role='operator' WHERE id=$1", "UPDATE users SET role='admin',active=false WHERE id=$1"]) {
    await db.query(sql, [actor.id]); await assert.rejects(service.prepare({ ...binding, version: 0 }, request, actor), /yönetici doğrulaması/);
  }
  await db.query("UPDATE users SET role='admin',active=true WHERE id=$1", [actor.id]); assert.equal(fake.calls().prepareCalls, 0);
});
test('invalid and foreign form fields fail without echoing values, and request secret properties are cleared', { skip: !enabled }, async () => {
  const fake = fakeGateway(), service = new CredentialEntryService(db, fake.port);
  for (const extra of [{ apiSecret: 'synthetic secret with spaces' }, { companyId: randomUUID() }, { sellerId: '456' }, { environment: 'production' }, { url: 'https://attacker.invalid' }]) {
    const raw = { ...payload({ challengeId: randomUUID(), version: 0 }), ...extra };
    await assert.rejects(service.submit(raw, request, actor), error => error instanceof Error && !error.message.includes('synthetic') && !error.message.includes('attacker'));
    assert.equal('apiKey' in raw, false); assert.equal('apiSecret' in raw, false);
  }
  assert.equal(fake.calls().submitCalls, 0);
});
test('challenge expires and stale version cannot replace credentials', { skip: !enabled }, async () => {
  const fake = fakeGateway(), service = new CredentialEntryService(db, fake.port), c = await service.prepare({ ...binding, version: 0 }, request, actor);
  fake.expire(c.challengeId); await assert.rejects(service.submit(payload(c), request, actor), /hazır değil/);
  await assert.rejects(service.prepare({ ...binding, version: 1 }, request, actor), /hazır değil/); assert.equal(fake.calls().submitCalls, 0);
});
test('duplicate submit is one synthetic store operation; masked status/receipt contains no key, secret or catalogue effects', { skip: !enabled }, async () => {
  const fake = fakeGateway(), service = new CredentialEntryService(db, fake.port), c = await service.prepare({ ...binding, version: 0 }, request, actor);
  const before = (await db.query('SELECT (SELECT count(*) FROM variants)::int AS variants,(SELECT count(*) FROM sync_jobs)::int AS jobs,(SELECT count(*) FROM audit_logs)::int AS audits')).rows[0];
  const [a, b] = await Promise.all([service.submit(payload(c), request, actor), service.submit(payload(c), request, actor)]);
  assert.deepEqual(a, b); assert.equal(fake.calls().submitCalls, 1); assert.deepEqual(await service.receipt(c.challengeId, request, actor), a);
  const output = JSON.stringify([a, await service.status(request, actor)]); assert.equal(output.includes('synthetic-key'), false); assert.equal(output.includes('synthetic-secret'), false);
  assert.deepEqual((await db.query('SELECT (SELECT count(*) FROM variants)::int AS variants,(SELECT count(*) FROM sync_jobs)::int AS jobs,(SELECT count(*) FROM audit_logs)::int AS audits')).rows[0], before);
});
test('gateway errors and malformed receipts are sanitized, including malicious ForbiddenException text', { skip: !enabled }, async () => {
  for (const method of [async () => { throw new ForbiddenException('synthetic-secret'); }, async () => { throw new Error('synthetic-key'); }, async () => ({ ...binding, challengeId: randomUUID(), version: 1, configured: true, writesEnabled: false, providerContacted: false, apiSecret: 'synthetic-secret' })]) {
    const fake = fakeGateway(), port = { ...fake.port, submit: method } as CredentialEntryPort, service = new CredentialEntryService(db, port);
    await assert.rejects(service.submit(payload({ challengeId: randomUUID(), version: 0 }), request, actor), error => error instanceof Error && !error.message.includes('synthetic'));
  }
});
test('actual HTTP entry uses sessions, CSRF and roles; synthetic storage receipt stays private and unavailable default is explicit', { skip: !enabled }, async () => {
  const { bootstrap } = await import('../src/main.js'), token = randomUUID(), csrf = randomUUID(), fake = fakeGateway();
  await db.query("INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [hash(token), actor.id, csrf]);
  app = await bootstrap(0, { credentialEntryPort: fake.port });
  const url = (await app.getUrl()) + '/api/settings/trendyol/credential-entry', headers = { Cookie: 'zn_session=' + token, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' };
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url + '/prepare', { method: 'POST', headers: { Cookie: headers.Cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...binding, version: 0 }) })).status, 403);
  assert.equal((await fetch(url + '/prepare', { method: 'POST', headers: { ...headers, Origin: 'https://attacker.invalid' }, body: JSON.stringify({ ...binding, version: 0 }) })).status, 403);
  const response = await fetch(url + '/prepare', { method: 'POST', headers, body: JSON.stringify({ ...binding, version: 0 }) }); assert.equal(response.status, 201);
  const c = await response.json();
  const submit = await fetch(url + '/submit', { method: 'POST', headers, body: JSON.stringify(payload(c)) }); assert.equal(submit.status, 201); assert.equal(submit.headers.get('cache-control'), 'no-store');
  const receipt = await submit.json(); assert.equal(receipt.providerContacted, false); assert.equal(JSON.stringify(receipt).includes('synthetic-secret'), false);
  assert.deepEqual(await (await fetch(url + '/receipts/' + c.challengeId, { headers })).json(), receipt);
  await db.query("UPDATE users SET role='operator' WHERE id=$1", [actor.id]); assert.equal((await fetch(url, { headers })).status, 403);
  await db.query("UPDATE users SET role='admin' WHERE id=$1", [actor.id]);
  const tooLarge = await fetch(url + '/submit', { method: 'POST', headers, body: JSON.stringify({ apiKey: 'x'.repeat(9000) }) }); assert.equal(tooLarge.status, 413);
  await app.close(); app = await bootstrap(0); assert.equal((await (await fetch((await app.getUrl()) + '/api/settings/trendyol/credential-entry', { headers })).json()).available, false);
});
