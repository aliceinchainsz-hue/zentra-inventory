import 'reflect-metadata';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Db, hash } from '../src/db.js';
import { AuthService } from '../src/auth.js';
import { ChannelRuntimeController } from '../src/channel-runtime-controller.js';
import { SyncService } from '../src/sync.js';
import { ZENTRA_COMPANY_ID } from '../src/company-boundary.js';
import type { Request } from 'express';
const enabled = process.env.ZENTRA_INTEGRATION_TEST === 'true', db = new Db(), actor = randomUUID(), token = randomUUID(), csrf = randomUUID();
const controller = new ChannelRuntimeController(db, new AuthService(db), new SyncService(db));
const oldConfigurationApproval=process.env.INVENTORY_CONFIGURATION_ACTIONS_ALLOWED;
before(async () => { if (!enabled) return; await db.query("INSERT INTO users(id,email,name,password_hash,role) VALUES($1,'binding@example.invalid','Synthetic binding owner','synthetic-no-login','admin')", [actor]); await db.query("INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [hash(token), actor, csrf]); });
after(async () => { if(oldConfigurationApproval===undefined)delete process.env.INVENTORY_CONFIGURATION_ACTIONS_ALLOWED;else process.env.INVENTORY_CONFIGURATION_ACTIONS_ALLOWED=oldConfigurationApproval;await db.onModuleDestroy(); });
function request(key = randomUUID(), encrypted = true, csrfValue = csrf): Request { return { method: 'POST', cookies: { zn_session: token }, socket: { encrypted }, get: (name: string) => name.toLowerCase() === 'x-csrf-token' ? csrfValue : name.toLowerCase() === 'idempotency-key' ? key : undefined } as unknown as Request; }
const input = { version: 0, environment: 'stage', sellerId: '123', reviewedPermanentBinding: true };
test('first immutable binding rejects HTTP, missing CSRF and client-selected company before configuration', { skip: !enabled }, async () => {
  delete process.env.INVENTORY_CONFIGURATION_ACTIONS_ALLOWED;
  await assert.rejects(controller.bind(input,request()));
  process.env.INVENTORY_CONFIGURATION_ACTIONS_ALLOWED='true';
  await assert.rejects(controller.bind(input, request(randomUUID(), false)));
  await assert.rejects(controller.bind(input, request(randomUUID(), true, 'wrong')));
  await assert.rejects(controller.bind({ ...input, companyId: randomUUID() }, request()));
  assert.equal((await db.query('SELECT count(*)::int AS n FROM inventory_integrations')).rows[0].n, 0);
});
test('concurrent same-account binding creates one record, is idempotent and never contacts provider', { skip: !enabled }, async () => {
  const key = randomUUID(), a = controller.bind(input, request(key)), b = controller.bind(input, request(key));
  const [first, replay] = await Promise.all([a, b]); assert.deepEqual(first, replay); assert.equal(first.companyId, ZENTRA_COMPANY_ID); assert.equal(first.providerContacted, false); assert.equal(first.restartRequired, true); assert.equal(first.writesEnabled, false);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM inventory_integrations')).rows[0].n, 1);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM audit_logs WHERE action='integration.first_binding'")).rows[0].n, 1);
  const observed = await controller.bind(input, request()); assert.equal(observed.created, false);
  const receipt=await controller.operation('binding',key,{...request(),method:'GET'} as Request);assert.equal(receipt.state,'committed');assert.equal(receipt.companyId,ZENTRA_COMPANY_ID);assert.deepEqual(receipt.result,first);assert.equal(typeof receipt.requestHash,'string');
  assert.equal((await controller.operation('queue-pause',key,{...request(),method:'GET'} as Request)).state,'unconfirmed');
  const otherActor=randomUUID(),otherToken=randomUUID();await db.query("INSERT INTO users(id,email,name,password_hash,role) VALUES($1,'other-binding@example.invalid','Other synthetic owner','synthetic-no-login','admin')",[otherActor]);await db.query("INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",[hash(otherToken),otherActor,csrf]);
  assert.equal((await controller.operation('binding',key,{...request(),method:'GET',cookies:{zn_session:otherToken}} as Request)).state,'unconfirmed');
});
test('existing binding cannot change account/environment or be enabled by operator', { skip: !enabled }, async () => {
  await assert.rejects(controller.bind({ ...input, sellerId: '456' }, request()));
  await assert.rejects(controller.bind({ ...input, environment: 'production' }, request()));
  await assert.rejects(controller.bind({ ...input, version: 1 }, request()));
  await db.query("UPDATE users SET role='operator' WHERE id=$1", [actor]); await assert.rejects(controller.bind(input, request()));
  assert.deepEqual((await db.query('SELECT company_id::text,environment,seller_id FROM inventory_integrations')).rows, [{ company_id: ZENTRA_COMPANY_ID, environment: 'stage', seller_id: '123' }]);
});
