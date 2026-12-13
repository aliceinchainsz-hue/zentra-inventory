import assert from 'node:assert/strict';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { CheckoutReadQuery, CheckoutReadSecrets, CheckoutReadStore } from '../../src/checkout-read-adapter.js';

// Static synthetic data only: no Db/config/auth/account/bootstrap imports.
export const saleId = 'abcdefab-abcd-4abc-8abc-abcdefabcdef';
export const otherSaleId = '22222222-2222-4222-8222-222222222222';
export const capability = 'A'.repeat(64);
export const syntheticSecrets: CheckoutReadSecrets = {
  hash(value) { return createHash('sha256').update(value).digest('hex'); },
  // Match the existing production helper's hash-then-timingSafeEqual recipe.
  equalSecret(first, second) {
    return timingSafeEqual(Buffer.from(syntheticSecrets.hash(first)), Buffer.from(syntheticSecrets.hash(second)));
  },
};
export type FixtureRow = Record<string, unknown>;
export function syntheticSale(overrides: FixtureRow = {}): FixtureRow {
  return { id: saleId, channel: 'website', status: 'paid', total_cents: 5000,
    expires_at: '2026-10-02T09:00:00.000Z', token_hash: syntheticSecrets.hash(capability), ...overrides };
}
export function syntheticLine(overrides: FixtureRow = {}): FixtureRow {
  return { id: '33333333-3333-4333-8333-333333333333', sale_id: saleId, variant_id: otherSaleId,
    quantity: 2, unit_price_cents: 2500, product_name: 'Sentetik ürün', sku: 'SYNTHETIC', options: { beden: 'M' }, ...overrides };
}

/** Deliberately narrow relational fixture: unexpected SQL or transaction order fails. */
export class SyntheticCheckoutStore implements CheckoutReadStore {
  readonly calls: { sql: string; values: unknown[] }[] = [];
  readonly settlements: ('commit' | 'rollback')[] = [];
  transactions = 0;
  constructor(readonly sales: FixtureRow[] = [syntheticSale()], readonly lines: FixtureRow[] = [syntheticLine()]) {}
  async tx<T>(read: (client: CheckoutReadQuery) => Promise<T>): Promise<T> {
    this.transactions++;
    let ready = false;
    const client: CheckoutReadQuery = { query: async (sql, values = []) => {
      this.calls.push({ sql, values: [...values] });
      if (!ready) {
        assert.equal(sql, 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
        assert.deepEqual(values, []);
        ready = true;
        return { rows: [] };
      }
      assert.equal(values.length, 1);
      assert.equal(typeof values[0], 'string');
      if (sql === "SELECT id,status,total_cents,expires_at,token_hash FROM sales WHERE id=$1 AND channel='website'") {
        // Filter the backing relation: do not hand the adapter a preauthorized row.
        return { rows: this.sales.filter(row => row.id === values[0] && row.channel === 'website').map(row => ({
          id: row.id, status: row.status, total_cents: row.total_cents, expires_at: row.expires_at, token_hash: row.token_hash,
        })) };
      }
      assert.equal(sql, 'SELECT l.variant_id,l.quantity,l.unit_price_cents,p.name AS product_name,v.sku,v.options FROM sale_lines l LEFT JOIN variants v ON v.id=l.variant_id LEFT JOIN products p ON p.id=v.product_id WHERE l.sale_id=$1 ORDER BY l.variant_id,l.id LIMIT 31');
      return { rows: this.lines.filter(row => row.sale_id === values[0])
        .sort((a, b) => String(a.variant_id).localeCompare(String(b.variant_id)) || String(a.id).localeCompare(String(b.id)))
        .slice(0, 31).map(row => ({ variant_id: row.variant_id, quantity: row.quantity, unit_price_cents: row.unit_price_cents,
          product_name: row.product_name, sku: row.sku, options: row.options })) };
    } };
    try { const result = await read(client); this.settlements.push('commit'); return result; }
    catch (error) { this.settlements.push('rollback'); throw error; }
  }
}
