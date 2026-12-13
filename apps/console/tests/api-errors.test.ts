import test from 'node:test';
import assert from 'node:assert/strict';
import { apiErrorMessage, statusMessage } from '../lib/api-errors.ts';
import { api, ApiError } from '../lib/api.ts';

test('status messages are Turkish for every handled status', () => {
  for (const [status, pattern] of [[400, /geçersiz/], [401, /Oturumunuz/], [403, /yetkiniz/], [404, /bulunamadı/], [409, /değişti/], [413, /büyük/], [429, /Çok fazla/], [500, /Sunucu/], [503, /Sunucu/], [418, /tamamlanamadı/]] as const)
    assert.match(statusMessage(status), pattern);
});
test('readable server messages are kept, framework defaults and empty bodies are replaced', () => {
  assert.equal(apiErrorMessage(409, { message: 'Bu SKU zaten kullanılıyor.' }), 'Bu SKU zaten kullanılıyor.');
  assert.equal(apiErrorMessage(400, { message: ['sku boş olamaz', 'ad boş olamaz'] }), 'sku boş olamaz · ad boş olamaz');
  assert.equal(apiErrorMessage(401, { message: 'Unauthorized', statusCode: 401 }), statusMessage(401));
  assert.equal(apiErrorMessage(403, { message: 'Forbidden resource' }), statusMessage(403));
  assert.equal(apiErrorMessage(429, { message: 'ThrottlerException: Too Many Requests' }), statusMessage(429));
  assert.equal(apiErrorMessage(500, { message: 'Internal server error' }), statusMessage(500));
  assert.equal(apiErrorMessage(502, null), statusMessage(502));
  assert.equal(apiErrorMessage(500, null, 'Görsel kaydedilemedi.'), 'Görsel kaydedilemedi.');
});
test('raw machine codes become a general message with the code as a small detail', () => {
  assert.equal(apiErrorMessage(403, { message: 'WEBSITE_CURRENT_ADMIN_REQUIRED' }), statusMessage(403) + ' (Kod: WEBSITE_CURRENT_ADMIN_REQUIRED)');
  assert.equal(apiErrorMessage(409, { message: 'WEBSITE_PUBLICATION_REVISION_INVALID' }), statusMessage(409) + ' (Kod: WEBSITE_PUBLICATION_REVISION_INVALID)');
});
test('api() keeps the response code for component translations and maps the message', async context => {
  context.mock.method(globalThis, 'fetch', async () => Response.json({ message: 'IDEMPOTENCY_CONFLICT', code: 'IDEMPOTENCY_CONFLICT' }, { status: 409 }));
  await assert.rejects(api('/users', { method: 'POST', body: {} }), error => error instanceof ApiError && error.status === 409 && error.code === 'IDEMPOTENCY_CONFLICT' && error.message === statusMessage(409) + ' (Kod: IDEMPOTENCY_CONFLICT)');
});
test('api() reports a network failure in Turkish with status 0', async context => {
  context.mock.method(globalThis, 'fetch', async () => { throw new TypeError('fetch failed'); });
  await assert.rejects(api('/products'), error => error instanceof ApiError && error.status === 0 && /bağlanılamadı/.test(error.message));
});
