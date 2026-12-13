import test from 'node:test';
import assert from 'node:assert/strict';
import { readPricePolicy, readSettle, readShortfalls, settleable } from '../lib/stock-shortfalls.ts';
import { issueResolutionOutcomeMatches } from '../lib/inventory-outcome.ts';

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const item = { id: id(1), variantId: id(2), productId: id(3), sku: 'SKU-1', barcode: '0001', productName: 'Ürün', kind: 'paid_stock_shortfall', reference: 'r', quantity: 5, settled: 2, open: 3, balance: 1, detail: 'd', createdAt: '2026-12-01T00:00:00Z', resolvedAt: null };

test('shortfall list replies are validated strictly', () => {
  assert.equal(readShortfalls({ items: [item] })[0]!.open, 3);
  for (const bad of [{ ...item, open: 4 }, { ...item, settled: 6, open: -1 }, { ...item, id: 'x' }, { ...item, balance: -1 }]) assert.throws(() => readShortfalls({ items: [bad] }));
  assert.throws(() => readShortfalls({}));
});
test('settle button only offers physically present stock', () => {
  assert.equal(settleable(item), 1); assert.equal(settleable({ open: 3, balance: 0 }), 0); assert.equal(settleable({ open: 2, balance: 9 }), 2);
  assert.deepEqual(readSettle({ ok: true, settled: 1, open: 2 }), { ok: true, settled: 1, open: 2 }); assert.throws(() => readSettle({ ok: true, settled: -1, open: 0 }));
});
test('price policy result must match the requested variant and policy', () => {
  const ok = { ok: true, variantId: id(2), linked: true, changed: true, trendyolPriceCents: 100, trendyolListPriceCents: 100, priceJobId: id(9) };
  assert.equal(readPricePolicy(ok, id(2), true).linked, true);
  assert.throws(() => readPricePolicy(ok, id(3), true)); assert.throws(() => readPricePolicy(ok, id(2), false)); assert.throws(() => readPricePolicy({ ...ok, priceJobId: 'x' }, id(2), true));
});

test('audited shortfall write-off receipt is accepted only with writeOff exactly true', () => {
  const reason = 'Sayımda kayıp doğrulandı';
  assert.equal(issueResolutionOutcomeMatches({ reason, writeOff: true }, { ok: true }), true);
  assert.equal(issueResolutionOutcomeMatches({ reason, writeOff: false }, { ok: true }), false);
  assert.equal(issueResolutionOutcomeMatches({ reason, writeOff: 'yes' }, { ok: true }), false);
  assert.equal(issueResolutionOutcomeMatches({ reason, writeOff: true, extra: 1 }, { ok: true }), false);
});
