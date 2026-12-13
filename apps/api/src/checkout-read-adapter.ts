import { ConflictException, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { checkoutSummaryLines } from './checkout-summary.js';

/** A trusted read-only transaction boundary; production supplies Db.tx. */
export interface CheckoutReadQuery {
  query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}
export interface CheckoutReadStore {
  tx<T>(read: (client: CheckoutReadQuery) => Promise<T>): Promise<T>;
}
/** Production injects the existing helpers; opaque capabilities keep their case. */
export interface CheckoutReadSecrets {
  hash(value: string): string;
  equalSecret(first: string, second: string): boolean;
}

export async function readCheckoutSnapshot(store: CheckoutReadStore, secrets: CheckoutReadSecrets, rawId: unknown, token: unknown) {
  const id = z.string().uuid().parse(rawId).toLowerCase();
  if (typeof token !== 'string' || !/^[0-9a-f]{64}$/i.test(token)) throw new NotFoundException('Ödeme kaydı bulunamadı.');
  return store.tx(async client => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const sale = (await client.query("SELECT id,status,total_cents,expires_at,token_hash FROM sales WHERE id=$1 AND channel='website'", [id])).rows[0];
    if (!sale || typeof sale.token_hash !== 'string' || !secrets.equalSecret(secrets.hash(token), sale.token_hash)) throw new NotFoundException('Ödeme kaydı bulunamadı.');
    const rows = (await client.query('SELECT l.variant_id,l.quantity,l.unit_price_cents,p.name AS product_name,v.sku,v.options FROM sale_lines l LEFT JOIN variants v ON v.id=l.variant_id LEFT JOIN products p ON p.id=v.product_id WHERE l.sale_id=$1 ORDER BY l.variant_id,l.id LIMIT 31', [id])).rows;
    const lines = checkoutSummaryLines(rows, sale.total_cents);
    if (!lines) throw new ConflictException('İşlemin kaydedilmiş satır özeti bütünüyle doğrulanamadı. Yeni bir test ödemesi başlatmadan önce kaydı yönetimde inceleyin.');
    return { id: sale.id, status: sale.status, totalCents: sale.total_cents, expiresAt: sale.expires_at, paymentMode: 'test', lines };
  });
}
