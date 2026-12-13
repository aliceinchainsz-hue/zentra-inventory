import test from 'node:test';
import assert from 'node:assert/strict';
import { api, ApiError } from '../lib/api.ts';

test('an unresponsive management request stops at the timeout and remains an unknown outcome', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  context.mock.method(globalThis, 'fetch', (_url: string, options: RequestInit) => new Promise((_resolve, reject) => options.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))));
  const promise = api('/inventory/id/adjust', { method: 'POST', body: { delta: 5 }, idempotencyKey: 'unchanged-key' });
  context.mock.timers.tick(15001);
  await assert.rejects(promise, error => error instanceof ApiError && error.status === 0 && /zamanında/.test(error.message));
});
test('a truncated successful response is not reported as a successful stock mutation', async context => {
  context.mock.method(globalThis, 'fetch', async () => new Response('{', { status: 200, headers: { 'Content-Type': 'application/json' } }));
  await assert.rejects(api('/inventory/id/adjust', { method: 'POST' }), error => error instanceof ApiError && error.status === 0);
});
test('the response body is also covered by the timeout', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  context.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => new Response(new ReadableStream({ start(controller) { options.signal?.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError'))); } })));
  const promise = api('/products');
  await Promise.resolve();
  context.mock.timers.tick(15001);
  await assert.rejects(promise, error => error instanceof ApiError && error.status === 0);
});
