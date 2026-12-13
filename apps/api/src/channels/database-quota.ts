import { Db } from '../db.js';
import { assertIntegration, configuredIntegration } from '../company-integration.js';
import type { IntegrationIdentity } from '../company-integration.js';
import { TrendyolError } from './types.js';
import type { TrendyolQuotaGate, TrendyolEnvironment } from './types.js';

/** PostgreSQL coordinates seller budgets across API and worker processes. */
export class DatabaseTrendyolQuota implements TrendyolQuotaGate {
  constructor(private readonly db: Db, private readonly environment: TrendyolEnvironment, private readonly identity?: IntegrationIdentity) {}
  async acquire(request: Parameters<TrendyolQuotaGate['acquire']>[0]): Promise<void> {
    const identity = this.identity ?? configuredIntegration(request.sellerId, this.environment);
    if (identity.sellerId !== request.sellerId || identity.environment !== this.environment) throw new TrendyolError('CONFIGURATION', 'İstek bütçesinin hesap bağı uyuşmuyor.');
    await assertIntegration(this.db, identity);
    const tiers = ['50000', '75000', '150000', '500000', 'unlimited'];
    const tier = Math.max(0, tiers.indexOf(process.env.TRENDYOL_LISTING_LIMIT_TIER ?? '50000'));
    const limits = { productRead: [1000, 1250, 1500, 1750, 2000], productWrite: [200, 300, 400, 500, 600], inventoryPriceWrite: [350, 500, 1000, 1500, 2000], orderRead: [30, 40, 50, 100, 100] };
    const budgets = [{ bucket: `group:${request.group}`, limit: limits[request.group][tier]!, windowMs: 60000 },
      // Retain the older endpoint ceiling conservatively until the seller's
      // current service tier has been confirmed by the provider.
      { bucket: `endpoint:${request.group === 'inventoryPriceWrite' ? 'price-and-inventory' : request.operation}`, limit: 50, windowMs: 10000 },
      ...[...new Set(request.priceBarcodes ?? [])].map(barcode => ({ bucket: `price:${barcode}`, limit: 30, windowMs: 60000 }))];
    await this.db.tx(async c => {
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`trendyol-quota:${this.environment}:${request.sellerId}`]);
      for (const budget of budgets) {
        const row = (await c.query(`SELECT count(*)::int AS count,extract(epoch FROM (min(created_at)+$4*interval '1 millisecond'-clock_timestamp()))*1000 AS wait
          FROM integration_rate_events WHERE seller_id=$1 AND environment=$2 AND bucket=$3 AND created_at>clock_timestamp()-$4*interval '1 millisecond'`, [request.sellerId, this.environment, budget.bucket, budget.windowMs])).rows[0];
        if (row.count >= budget.limit) throw new TrendyolError('RATE_LIMITED', 'Paylaşılan satıcı istek bütçesi doldu.', 429, Math.max(1000, Number(row.wait)));
      }
      for (const budget of budgets) await c.query('INSERT INTO integration_rate_events(seller_id,environment,bucket) VALUES($1,$2,$3)', [request.sellerId, this.environment, budget.bucket]);
      await c.query("DELETE FROM integration_rate_events WHERE seller_id=$1 AND environment=$2 AND created_at<clock_timestamp()-interval '2 minutes'", [request.sellerId, this.environment]);
    });
  }
}
