import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AmbiguousWriteError, TrendyolClient, TrendyolError, TrendyolValidationError,
  mapListingState, parseBatchResult, pollBatch, pollOrdersStream, validateCreateProducts,
} from '../src/channels/index.js';
import type { CreateProductInput, CreateReferenceData, TrendyolSettings } from '../src/channels/index.js';

const settings: TrendyolSettings = { sellerId: '123', key: 'test-key', secret: 'test-secret', writesEnabled: true };
const references: CreateReferenceData = {
  categories: [{ id: 10, name: 'Üst', subCategories: [{ id: 11, name: 'Elbise', subCategories: [] }] }],
  brandIds: [5], attributesByCategory: { 11: [
    { attribute: { id: 293, name: 'Beden' }, required: true, allowCustom: false, allowMultipleAttributeValues: false, varianter: true },
    { attribute: { id: 47, name: 'Renk' }, required: true, allowCustom: true, allowMultipleAttributeValues: false, slicer: true },
    { attribute: { id: 100, name: 'Malzeme' }, required: false, allowCustom: false, allowMultipleAttributeValues: true },
  ] }, valuesByAttribute: { '11:293': [1, 2], '11:100': [10, 20] },
};

function product(): CreateProductInput {
  return { barcode: 'ZN-RED-M', productMainId: 'ZN-1', stockCode: 'SKU-RED-M', title: 'Elbise', description: 'Pamuk elbise',
    brandId: 5, categoryId: 11, origin: 'TR', listPrice: 1000, salePrice: 900, vatRate: 10,
    images: [{ url: 'https://images.example.com/product.jpg' }],
    attributes: [{ attributeId: 293, attributeValueId: 1 }, { attributeId: 47, customAttributeValue: 'Kırmızı' }] };
}

function mockTransport(response: unknown = { batchRequestId: 'batch-1' }, status = 200) {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  const transport = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: new URL(String(input)), init: init ?? {} });
    return new Response(JSON.stringify(response), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { calls, transport };
}

test('price-only writes omit quantity, use fixed stage endpoint and required headers', async () => {
  const mock = mockTransport();
  const quotas: unknown[] = [];
  const client = new TrendyolClient({ ...settings, quotaGate: { async acquire(request) { quotas.push(request); } } }, mock.transport);
  const result = await client.updatePrices([{ barcode: 'ZN-1', salePrice: 200, listPrice: 250, quantity: 99 } as never]);
  assert.deepEqual(result, { batchRequestId: 'batch-1' });
  assert.equal(mock.calls[0]!.url.href, 'https://stageapigw.trendyol.com/integration/inventory/sellers/123/products/price-and-inventory');
  const request = mock.calls[0]!.init;
  assert.equal(request.method, 'POST');
  assert.equal(request.redirect, 'error');
  const headers = new Headers(request.headers);
  assert.equal(headers.get('authorization'), `Basic ${Buffer.from('test-key:test-secret').toString('base64')}`);
  assert.equal(headers.get('user-agent'), '123 - SelfIntegration');
  assert.deepEqual(JSON.parse(String(request.body)), { items: [{ barcode: 'ZN-1', listPrice: 250, salePrice: 200 }] });
  assert.deepEqual(quotas, [{ sellerId: '123', group: 'inventoryPriceWrite', operation: 'updatePrices', priceBarcodes: ['ZN-1'] }]);
  assert.equal(JSON.stringify(client).includes('test-secret'), false);
});

test('initial product submission always uses zero stock and checked category references', async () => {
  const mock = mockTransport();
  const input = { ...product(), quantity: 50 };
  const client = new TrendyolClient(settings, mock.transport);
  await client.createProducts([input], references);
  assert.equal(mock.calls[0]!.url.pathname, '/integration/product/sellers/123/v2/products');
  assert.equal(JSON.parse(String(mock.calls[0]!.init.body)).items[0].quantity, 0);
  const invalid = product(); invalid.categoryId = 10;
  await assert.rejects(client.createProducts([invalid], references), TrendyolValidationError);
  assert.equal(mock.calls.length, 1);
});

test('dynamic category rules reject unknown, missing and invalid multiple/custom values', () => {
  const missing = product(); missing.attributes = [];
  assert.ok(validateCreateProducts([missing], references).some((issue) => issue.code === 'REQUIRED_ATTRIBUTE_MISSING'));
  const multiple = product(); multiple.attributes[0] = { attributeId: 293, attributeValueIds: [1, 2] };
  assert.ok(validateCreateProducts([multiple], references).some((issue) => issue.code === 'MULTIPLE_VALUES_NOT_ALLOWED'));
  const custom = product(); custom.attributes[0] = { attributeId: 293, customAttributeValue: 'M' };
  assert.ok(validateCreateProducts([custom], references).some((issue) => issue.code === 'CUSTOM_VALUE_NOT_ALLOWED'));
  const unknown = product(); unknown.attributes[0] = { attributeId: 293, attributeValueId: 99 };
  assert.ok(validateCreateProducts([unknown], references).some((issue) => issue.code === 'UNKNOWN_ATTRIBUTE_VALUE'));
  const valid = product(); valid.attributes.push({ attributeId: 100, attributeValueIds: [10, 20] });
  assert.deepEqual(validateCreateProducts([valid], references), []);
  const malformed = product(); malformed.attributes[1] = { attributeId: 47, customAttributeValue: null } as never;
  assert.ok(validateCreateProducts([malformed], references).some((issue) => issue.code === 'CUSTOM_VALUE_NOT_ALLOWED'));
});

test('batch, quantity, barcode and price validation happens before network access', async () => {
  const mock = mockTransport();
  const client = new TrendyolClient(settings, mock.transport);
  await assert.rejects(client.updateInventory(Array.from({ length: 1001 }, (_, index) => ({ barcode: `ZN-${index}`, quantity: 0 }))), TrendyolValidationError);
  await assert.rejects(client.updateInventory([{ barcode: 'ZN-1', quantity: 20001 }]), TrendyolValidationError);
  await assert.rejects(client.updateInventory([{ barcode: 'ZN-1', quantity: -1 }]), TrendyolValidationError);
  await assert.rejects(client.updateInventory([{ barcode: 'ZN-1', quantity: 0 }, { barcode: 'ZN-1', quantity: 0 }]), TrendyolValidationError);
  await assert.rejects(client.updatePrices([{ barcode: 'ZN-1', listPrice: 100, salePrice: 101 }]), TrendyolValidationError);
  await assert.rejects(client.getProduct('https://evil.example/'), TrendyolValidationError);
  await assert.rejects(client.getProduct('..'), TrendyolValidationError);
  assert.equal(mock.calls.length, 0);
});

test('inventory and archive writes send only their intended fields', async () => {
  const mock = mockTransport(); const client = new TrendyolClient(settings, mock.transport);
  await client.updateInventory([{ barcode: 'ZN-1', quantity: 0, salePrice: 1 } as never]);
  await client.archiveProducts([{ barcode: 'ZN-1', archived: false }]);
  assert.deepEqual(JSON.parse(String(mock.calls[0]!.init.body)), { items: [{ barcode: 'ZN-1', quantity: 0 }] });
  assert.equal(mock.calls[1]!.init.method, 'PUT');
  assert.equal(mock.calls[1]!.url.pathname, '/integration/product/sellers/123/products/archive-state');
  assert.deepEqual(JSON.parse(String(mock.calls[1]!.init.body)), { items: [{ barcode: 'ZN-1', archived: false }] });
});

test('production requires provider confirmation, environment enablement and runtime enablement', async () => {
  const names = ['TRENDYOL_PRODUCTION_WRITES_ENABLED', 'TRENDYOL_PROVIDER_CONFIRMED'] as const;
  const original = names.map((name) => process.env[name]);
  const mock = mockTransport();
  try {
    for (const name of names) delete process.env[name];
    const client = new TrendyolClient({ ...settings, environment: 'production' }, mock.transport);
    await assert.rejects(client.archiveProducts([{ barcode: 'ZN-1', archived: true }]), (e: unknown) => e instanceof TrendyolError && e.code === 'WRITES_DISABLED');
    process.env.TRENDYOL_PRODUCTION_WRITES_ENABLED = 'true';
    await assert.rejects(client.archiveProducts([{ barcode: 'ZN-1', archived: true }]), TrendyolError);
    process.env.TRENDYOL_PROVIDER_CONFIRMED = 'true';
    const disabled = new TrendyolClient({ ...settings, environment: 'production', writesEnabled: false }, mock.transport);
    await assert.rejects(disabled.archiveProducts([{ barcode: 'ZN-1', archived: true }]), TrendyolError);
    assert.equal(mock.calls.length, 0);
    await client.archiveProducts([{ barcode: 'ZN-1', archived: true }]);
    assert.equal(mock.calls[0]!.url.origin, 'https://apigw.trendyol.com');
  } finally {
    names.forEach((name, index) => { if (original[index] === undefined) delete process.env[name]; else process.env[name] = original[index]; });
  }
});

test('stage writes are also disabled unless explicitly enabled', async () => {
  const mock = mockTransport(); const client = new TrendyolClient({ ...settings, writesEnabled: false }, mock.transport);
  await assert.rejects(client.updateInventory([{ barcode: 'ZN-1', quantity: 0 }]), TrendyolError);
  assert.equal(mock.calls.length, 0);
});

test('missing batch-level status is valid for inventory; failed items are retained safely', () => {
  const result = parseBatchResult({ batchRequestId: 'batch-1', itemCount: 2, items: [
    { requestItem: { barcode: 'ZN-1' }, status: 'SUCCESS', failureReasons: [] },
    { requestItem: { barcode: 'ZN-2' }, status: 'FAILED', failureReasons: ['secret customer@example.com'] },
  ] }, ['ZN-1', 'ZN-2']);
  assert.equal(result.terminal, true); assert.equal(result.status, null); assert.equal(result.state, 'PARTIALLY_FAILED');
  assert.equal(result.failedItemCount, 1); assert.equal(JSON.stringify(result).includes('customer@example.com'), false);
});

test('incomplete batch coverage and unknown states never become successful', () => {
  const payload = { batchRequestId: 'batch-1', status: 'COMPLETED', itemCount: 1,
    items: [{ requestItem: { barcode: 'ZN-1' }, status: 'SUCCESS' }] };
  assert.equal(parseBatchResult(payload, ['ZN-1', 'ZN-2']).terminal, false);
  assert.equal(parseBatchResult({ ...payload, items: [{ status: 'NEW_PROVIDER_STATE' }] }).terminal, false);
  assert.equal(parseBatchResult({ ...payload, items: [] }).terminal, false);
  assert.equal(parseBatchResult({ ...payload, status: 'IN_PROGRESS' }).terminal, false);
  assert.equal(parseBatchResult({ ...payload, itemCount: 2, items: [...payload.items, ...payload.items] }).terminal, false);
});

test('approval, publication and provider blocking remain distinct', () => {
  assert.equal(mapListingState({ approved: true }), 'APPROVED');
  assert.equal(mapListingState({ approved: false }), 'UNKNOWN');
  assert.equal(mapListingState({ status: 'pendingApproval' }), 'PENDING_APPROVAL');
  assert.equal(mapListingState({ status: 'rejected' }), 'REJECTED');
  assert.equal(mapListingState({ approved: true, onSale: true }), 'ON_SALE');
  assert.equal(mapListingState({ onSale: true, archived: true }), 'ARCHIVED');
  assert.equal(mapListingState({ onSale: true, locked: true }), 'LOCKED');
  assert.equal(mapListingState({ onSale: true, blacklisted: true }), 'BLOCKED');
});

test('network timeouts and 5xx write errors are ambiguous and never automatically retried', async () => {
  let calls = 0;
  const transport = (async () => { calls++; return await new Promise<Response>(() => {}); }) as typeof fetch;
  const client = new TrendyolClient({ ...settings, timeoutMs: 5 }, transport);
  await assert.rejects(client.updateInventory([{ barcode: 'ZN-1', quantity: 0 }]), AmbiguousWriteError);
  assert.equal(calls, 1);
  const failure = mockTransport({ secret: 'do-not-leak' }, 503);
  await assert.rejects(new TrendyolClient(settings, failure.transport).archiveProducts([{ barcode: 'ZN-1', archived: true }]), (error: unknown) => {
    assert.ok(error instanceof AmbiguousWriteError); assert.equal(JSON.stringify(error).includes('do-not-leak'), false); return true;
  });
});

test('provider rejection bodies and credential-bearing transport errors do not leak', async () => {
  const mock = mockTransport({ message: 'API_SECRET=test-secret customer@example.com' }, 401);
  await assert.rejects(new TrendyolClient(settings, mock.transport).getBatch('batch-1'), (error: unknown) => {
    assert.ok(error instanceof TrendyolError); assert.equal(error.code, 'AUTHENTICATION');
    assert.equal(JSON.stringify(error).includes('test-secret'), false); assert.equal(String(error).includes('customer@'), false); return true;
  });
  const transport = (async () => { throw new Error('API_SECRET=test-secret'); }) as typeof fetch;
  await assert.rejects(new TrendyolClient(settings, transport).getBatch('batch-1'), (error: unknown) => error instanceof TrendyolError && error.code === 'NETWORK_ERROR' && !String(error).includes('test-secret'));
});

test('catalog, status and batch methods use the documented distinct fixed paths', async () => {
  const responses: unknown[] = [{ categories: [] }, { brands: [] }, { id:11,categoryAttributes: [] }, { content: [] },
    { barcode: 'ZN-1', approved: true, archived: false, contentId: 42 }, { batchRequestId: 'batch-1', items: [{ requestItem: { barcode: 'ZN-1' }, status: 'SUCCESS' }] }];
  const paths: string[] = [];
  const transport = (async (input: string | URL | Request) => { paths.push(new URL(String(input)).pathname); return Response.json(responses.shift()); }) as typeof fetch;
  const client = new TrendyolClient(settings, transport);
  await client.getCategories(); await client.getBrands(); await client.getAttributes(11); await client.getAttributeValues(11, 293);
  assert.equal((await client.getProduct('ZN-1')).state, 'APPROVED');
  assert.equal((await client.getBatch('batch-1', ['ZN-1'])).state, 'SUCCEEDED');
  assert.deepEqual(paths, ['/integration/product/product-categories', '/integration/product/brands', '/integration/product/categories/11/attributes',
    '/integration/product/categories/11/attributes/293/values', '/integration/product/sellers/123/product/ZN-1', '/integration/product/sellers/123/products/batch-requests/batch-1']);
});

test('approved/unapproved pagination and attribute values enforce their own limits', async () => {
  const mock = mockTransport({ content: [] }); const client = new TrendyolClient(settings, mock.transport);
  await client.getUnapprovedProducts({ size: 1000, status: 'pendingApproval' });
  await client.getApprovedProducts({ size: 100, nextPageToken: 'opaque+/token=' });
  assert.equal(mock.calls[1]!.url.searchParams.get('nextPageToken'), 'opaque+/token=');
  assert.equal(mock.calls[1]!.url.searchParams.has('page'), false);
  await assert.rejects(client.getApprovedProducts({ size: 101 }), TrendyolValidationError);
  await assert.rejects(client.getUnapprovedProducts({ page: 11, size: 1000 }), TrendyolValidationError);
  await assert.rejects(client.getApprovedProducts({ status: 'pendingApproval' }), TrendyolValidationError);
  await assert.rejects(client.getAttributeValues(11, 293, 0, 1001), TrendyolValidationError);
  await assert.rejects(client.getApprovedProducts({ barcodes: Array.from({ length: 51 }, (_, index) => `ZN-${index}`) }), TrendyolValidationError);
  assert.equal(mock.calls.length, 2);
});

test('batch polling retries only transient reads and preserves partial failure', async () => {
  let time = 0, calls = 0;
  const result = parseBatchResult({ batchRequestId: 'batch-1', items: [{ requestItem: { barcode: 'ZN-1' }, status: 'FAILED', failureReasons: ['failure'] }] });
  const outcome = await pollBatch({ async getBatch() { calls++; if (calls === 1) throw new TrendyolError('RATE_LIMITED', 'safe', 429, 10); return result; } }, 'batch-1', {
    now: () => time, sleep: async (ms) => { time += ms; }, intervalMs: 5, maxIntervalMs: 20, timeoutMs: 100,
  });
  assert.equal(calls, 2); assert.equal(time, 10); assert.equal(outcome.completed, true); assert.equal(outcome.result?.state, 'FAILED');
});

test('batch polling has a bounded deadline and never retries authentication errors', async () => {
  let time = 0;
  const pending = parseBatchResult({ batchRequestId: 'batch-1', items: [{ requestItem: { barcode: 'ZN-1' }, status: 'IN_PROGRESS' }] });
  const result = await pollBatch({ async getBatch() { return pending; } }, 'batch-1', { now: () => time, sleep: async (ms) => { time += ms; }, timeoutMs: 10, intervalMs: 5 });
  assert.equal(result.completed, false); assert.equal(result.reason, 'deadline');
  await assert.rejects(pollBatch({ async getBatch() { throw new TrendyolError('AUTHENTICATION', 'safe'); } }, 'batch-1'), TrendyolError);
});

test('order stream uses the stream path, protects date/size limits and preserves opaque cursor', async () => {
  const mock = mockTransport({ content: [], hasMore: false, size: 0 }); const client = new TrendyolClient(settings, mock.transport);
  await client.getOrdersStream({ nextCursor: 'opaque+/cursor=', size: 200, lastModifiedStartDate: 1000, lastModifiedEndDate: 2000 });
  assert.equal(mock.calls[0]!.url.pathname, '/integration/order/sellers/123/orders/stream');
  assert.equal(mock.calls[0]!.url.searchParams.get('nextCursor'), 'opaque+/cursor=');
  await assert.rejects(client.getOrdersStream({ size: 201 }), TrendyolValidationError);
  await assert.rejects(client.getOrdersStream({ lastModifiedStartDate: 1, lastModifiedEndDate: 15 * 86400000 }), TrendyolValidationError);
  assert.equal(mock.calls.length, 1);
});

test('stream iteration waits five seconds between pages and detects repeated cursors', async () => {
  const queries: unknown[] = [], sleeps: number[] = [];
  const pages = pollOrdersStream({ async getOrdersStream(query) { queries.push(query); return queries.length === 1
    ? { content: [], hasMore: true, nextCursor: 'cursor-1', size: 0 }
    : { content: [], hasMore: false, nextCursor: null, size: 0 }; } }, { size: 10, lastModifiedStartDate: 1000, lastModifiedEndDate: 2000 }, { sleep: async (ms) => { sleeps.push(ms); } });
  const received = []; for await (const page of pages) received.push(page);
  assert.equal(received.length, 2); assert.deepEqual(sleeps, [5000]);
  assert.deepEqual(queries[1], { size: 10, lastModifiedStartDate: 1000, lastModifiedEndDate: 2000, nextCursor: 'cursor-1' });
  await assert.rejects(async () => {
    for await (const _page of pollOrdersStream({ async getOrdersStream() { return { content: [], hasMore: true, nextCursor: 'same', size: 0 }; } }, { nextCursor: 'same' }, { sleep: async () => {} })) { /* exhaust */ }
  }, TrendyolError);
});
