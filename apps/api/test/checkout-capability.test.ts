import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { Module, NotFoundException, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { Request } from 'express';
import { CHECKOUT_ALLOWED_HEADERS, CHECKOUT_CAPABILITY_HEADER, CHECKOUT_READ_PORT, CheckoutReadController, checkoutReadCapability, type CheckoutReadPort } from '../src/checkout-read.js';
import { readCheckoutSnapshot } from '../src/checkout-read-adapter.js';
import { SyntheticCheckoutStore, syntheticSecrets } from './fixtures/checkout-read-store.js';

// Static opaque test vectors only. No token generation, normal ApiModule,
// settings/config/dotenv, database, setup/auth/account or live service imports.
const id = 'abcdefab-abcd-4abc-8abc-abcdefabcdef';
const otherId = '22222222-2222-4222-8222-222222222222';
const fixtureCapability = 'A'.repeat(64);
const name = CHECKOUT_CAPABILITY_HEADER.toLowerCase();
const allowedOrigin = 'http://zentra-synthetic.invalid';
let readCount = 0;
const reader: CheckoutReadPort = {
  async get(saleId, token) {
    readCount++;
    return readCheckoutSnapshot(new SyntheticCheckoutStore(), syntheticSecrets, saleId, token);
  },
};
@Module({ controllers: [CheckoutReadController], providers: [{ provide: CHECKOUT_READ_PORT, useValue: reader }] })
class SyntheticReadModule {}
let app: INestApplication, base: string, port: number;

before(async () => {
  app = await NestFactory.create(SyntheticReadModule, { logger: false });
  app.enableCors({ origin: [allowedOrigin], credentials: true, allowedHeaders: [...CHECKOUT_ALLOWED_HEADERS], methods: ['GET', 'POST', 'PATCH', 'OPTIONS'] });
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
  port = Number(new URL(base).port);
});
after(async () => {
  await app?.close();
  if (port) {
    const closed = await new Promise<boolean>(resolve => {
      const socket = connect({ host: '127.0.0.1', port });
      socket.setTimeout(1000);
      socket.once('connect', () => { socket.destroy(); resolve(false); });
      socket.once('error', error => { socket.destroy(); resolve('code' in error && error.code === 'ECONNREFUSED'); });
      socket.once('timeout', () => { socket.destroy(); resolve(false); });
    });
    assert.ok(closed, 'owned synthetic HTTP listener must close');
    console.log('SYNTHETIC_CHECKOUT_LISTENER_CLOSED=true');
  }
});

function physical(rawHeaders: string[], headers: Request['headers'] = { [name]: fixtureCapability }, query: unknown = {}, url = `/api/store/checkout/${id}`) {
  return { rawHeaders, headers, query, url, originalUrl: url } as Pick<Request, 'rawHeaders' | 'headers' | 'query' | 'url' | 'originalUrl'>;
}
function denied(input: ReturnType<typeof physical>) {
  let failure: unknown;
  try { checkoutReadCapability(input); } catch (error) { failure = error; }
  assert.ok(failure instanceof NotFoundException, 'malformed transport must use uniform not-found');
  assert.equal(failure.getStatus(), 404);
  assert.ok(!JSON.stringify(failure.getResponse()).includes(fixtureCapability), 'error must omit capability');
}
async function read(path = `/api/store/checkout/${id}`, headers: Record<string, string> = { [CHECKOUT_CAPABILITY_HEADER]: fixtureCapability }) {
  return fetch(`${base}${path}`, { headers });
}

test('pure boundary accepts one exact hex capability without normalizing its opaque case', () => {
  assert.ok(checkoutReadCapability(physical([CHECKOUT_CAPABILITY_HEADER, fixtureCapability])) === fixtureCapability);
  const lower = fixtureCapability.toLowerCase();
  assert.ok(checkoutReadCapability(physical([name, lower], { [name]: lower })) === lower);
});
test('missing capability is uniformly denied', () => denied(physical([], {})));
test('physical duplicates are denied even when normalization hides the duplicate', () => {
  denied(physical([CHECKOUT_CAPABILITY_HEADER, fixtureCapability, name, fixtureCapability]));
  denied(physical([CHECKOUT_CAPABILITY_HEADER, fixtureCapability, name.toUpperCase(), 'b'.repeat(64)]));
});
test('malformed, array, list, whitespace and scalar-versus-raw mismatch are denied', () => {
  for (const token of ['', 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), ` ${fixtureCapability}`, `${fixtureCapability},${fixtureCapability}`]) denied(physical([name, token], { [name]: token }));
  denied(physical([name, fixtureCapability], { [name]: [fixtureCapability] }));
  denied(physical([name, fixtureCapability], { [name]: 'b'.repeat(64) }));
  denied(physical([name], { [name]: fixtureCapability }));
});
test('legacy or ambiguous query shapes never fall back to capability authentication', () => {
  for (const query of [{ token: fixtureCapability }, { token: [fixtureCapability, fixtureCapability] }, { 'token[]': fixtureCapability }, { probe: '1' }, null, []]) denied(physical([name, fixtureCapability], { [name]: fixtureCapability }, query));
  for (const suffix of ['?', '?&&']) denied(physical([name, fixtureCapability], { [name]: fixtureCapability }, {}, `/api/store/checkout/${id}${suffix}`));
});
test('HTTP header read returns original synthetic sale values, no capability and no-store', async () => {
  const response = await read();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const value = await response.json();
  assert.equal(value.id, id);
  assert.equal(value.totalCents, 5000);
  assert.equal(value.lines[0].unitPriceCents, 2500);
  assert.ok(!Object.hasOwn(value, 'token'));
  assert.ok(!JSON.stringify(value).includes(fixtureCapability), 'success must omit capability');
});
test('HTTP legacyquery with validheader is denied before the read port', async () => {
  const beforeReads = readCount;
  const response = await read(`/api/store/checkout/${id}?token=${fixtureCapability}`);
  assert.equal(response.status, 404);
  assert.equal(readCount, beforeReads);
  assert.ok(!(await response.text()).includes(fixtureCapability), 'legacy rejection must omit capability');
  for (const suffix of ['?', '?&&']) {
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path: `/api/store/checkout/${id}${suffix}`, headers: { [CHECKOUT_CAPABILITY_HEADER]: fixtureCapability } }, response => {
        response.resume(); response.once('end', () => resolve(response.statusCode ?? 0));
      });
      req.setTimeout(2000, () => req.destroy(new Error('Synthetic emptyquery timeout')));
      req.once('error', reject); req.end();
    });
    assert.equal(status, 404);
    assert.equal(readCount, beforeReads);
  }
});
test('HTTP query-only request is denied before reader invocation', async () => {
  const beforeReads = readCount;
  assert.equal((await read(`/api/store/checkout/${id}?token=${fixtureCapability}`, {})).status, 404);
  assert.equal(readCount, beforeReads);
});
test('HTTP missing and malformed headers use uniform404 before the read port', async () => {
  for (const headers of [{}, { [CHECKOUT_CAPABILITY_HEADER]: 'invalid' }, { [CHECKOUT_CAPABILITY_HEADER]: `${fixtureCapability},${fixtureCapability}` }]) {
    const beforeReads = readCount;
    const response = await read(undefined, headers);
    assert.equal(response.status, 404);
    assert.equal(readCount, beforeReads);
    assert.ok(!(await response.text()).includes(fixtureCapability), 'header rejection must omit capability');
  }
});
test('HTTP physically duplicated differentlycased headers are denied before the read port', async () => {
  const beforeReads = readCount;
  const status = await new Promise<number>((resolve, reject) => {
    // Raw header arrays bypass Node's automatic Host insertion. Keep this a
    // valid HTTP/1.1 request so duplicate rejection is exercised in the route.
    const req = httpRequest(`${base}/api/store/checkout/${id}`, { headers: ['Host', `127.0.0.1:${port}`, CHECKOUT_CAPABILITY_HEADER, fixtureCapability, name, fixtureCapability] }, response => {
      response.resume(); response.once('end', () => resolve(response.statusCode ?? 0));
    });
    req.setTimeout(2000, () => req.destroy(new Error('Synthetic duplicate probe timeout')));
    req.once('error', reject); req.end();
  });
  assert.equal(status, 404);
  assert.equal(readCount, beforeReads);
});
test('HTTP wrongcapability or wrongsale cannot reveal another sale', async () => {
  const wrongToken = await read(undefined, { [CHECKOUT_CAPABILITY_HEADER]: 'b'.repeat(64) });
  const wrongSale = await read(`/api/store/checkout/${otherId}`);
  assert.equal(wrongToken.status, 404);
  assert.equal(wrongSale.status, 404);
  assert.equal(await wrongToken.text(), await wrongSale.text());
});
test('HTTP invalidsaleid is denied without calling reader and equivalent UUIDcase is canonical', async () => {
  const beforeReads = readCount;
  assert.equal((await read('/api/store/checkout/not-a-sale')).status, 400);
  assert.equal(readCount, beforeReads);
  assert.equal((await read(`/api/store/checkout/${id.toUpperCase()}`)).status, 200);
});
test('CORS permits only the existing explicit origin and advertises the bounded capability header', async () => {
  const response = await fetch(`${base}/api/store/checkout/${id}`, { method: 'OPTIONS', headers: {
    Origin: allowedOrigin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': CHECKOUT_CAPABILITY_HEADER,
  } });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), allowedOrigin);
  assert.equal(response.headers.get('Access-Control-Allow-Credentials'), 'true');
  assert.ok(response.headers.get('Access-Control-Allow-Headers')?.toLowerCase().split(',').map(x => x.trim()).includes(name));
  assert.equal(response.headers.get('Access-Control-Allow-Methods'), 'GET,POST,PATCH,OPTIONS');
  const rejected = await fetch(`${base}/api/store/checkout/${id}`, { method: 'OPTIONS', headers: {
    Origin: 'http://untrusted-synthetic.invalid', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': CHECKOUT_CAPABILITY_HEADER,
  } });
  assert.equal(rejected.headers.get('Access-Control-Allow-Origin'), null);
});
