import test from 'node:test';
import assert from 'node:assert/strict';
import { publicHttpsImage } from '../src/channels/public-images.js';
import { expectedStockAfterSales, intendedChannelStock, remoteStock } from '../src/channel-stock-plan.js';
import { TrendyolClient } from '../src/channels/index.js';

test('provider images reject loopback, private, mapped, local and credential-bearing URLs', () => {
  for (const url of ['/images/dress.jpg','http://images.example.com/dress.jpg','https://localhost/a','https://127.0.0.1/a','https://0x7f000001/a','https://10.2.3.4/a','https://100.64.1.2/a','https://172.16.1.2/a','https://192.168.2.3/a','https://169.254.1.1/a','https://[::1]/a','https://[::ffff:127.0.0.1]/a','https://desktop.local/a','https://host.internal/a','https://host.invalid/a','https://user:secret@images.example.com/a','https://images.example.com/a#credential']) assert.equal(publicHttpsImage(url), false, url);
  assert.equal(publicHttpsImage('https://images.example.com/dress.jpg?revision=2'), true);
});
test('stock target excludes awaiting orders and cannot exceed held physical capacity', () => {
  assert.equal(intendedChannelStock({ heldAllocation: 10, targetAllocation: 8, awaiting: 3, balanceVersion: 4 }), 5);
  assert.throws(() => intendedChannelStock({ heldAllocation: 5, targetAllocation: 6, awaiting: 0, balanceVersion: 1 }));
  assert.throws(() => intendedChannelStock({ heldAllocation: 5, targetAllocation: 2, awaiting: 3, balanceVersion: 1 }));
  assert.equal(expectedStockAfterSales(8, 2), 6); assert.equal(expectedStockAfterSales(1, 3), 0); assert.throws(() => expectedStockAfterSales(8, -1));
});
test('provider stock readback rejects missing, duplicate, wrong and non-integer variant evidence', () => {
  assert.equal(remoteStock({ content: [{ variants: [{ barcode: 'A', quantity: 7 }] }] }, 'A'), 7);
  for (const variants of [[], [{ barcode: 'B', quantity: 7 }], [{ barcode: 'A', quantity: 1 }, { barcode: 'A', quantity: 1 }], [{ barcode: 'A', quantity: '7' }], [{ barcode: 'A', quantity: -1 }]]) assert.throws(() => remoteStock({ content: [{ variants }] }, 'A'));
});
test('scoped client rechecks revocation after quota wait, and destroyed client cannot send or read', async () => {
  let calls = 0, allowed = true;
  const client = new TrendyolClient({ sellerId: '123', key: 'synthetic-key', secret: 'synthetic-secret', writesEnabled: true,
    beforeRequest: async () => { if (!allowed) throw new Error('synthetic-revocation'); }, quotaGate: { acquire: async () => { allowed = false; } } }, async () => { calls++; return new Response('{}'); });
  await assert.rejects(client.updateInventory([{ barcode: 'A', quantity: 1 }])); assert.equal(calls, 0);
  client.destroy(); await assert.rejects(client.getCategories()); assert.equal(calls, 0);
});
