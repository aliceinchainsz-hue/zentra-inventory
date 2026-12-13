import { ConflictException, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { Db, audit, enqueue } from './db.js';
import type { Actor } from './auth.js';
import { requireCapability } from './permissions.js';

/** INV-005: set a variant's Trendyol price policy directly.
 * linked=true copies the website price pair to the Trendyol pair (one price job when it changes);
 * linked=false keeps the current Trendyol pair and stops website edits from moving it. */
export async function setTrendyolPricePolicy(db: Db, variantId: string, raw: unknown, actor: Actor) {
  const input = z.object({ linked: z.boolean() }).strict().parse(raw);
  return db.tx(async c => {
    await requireCapability(c, { id: actor.id }, 'price.edit', { lock: true });
    const parentId = (await c.query('SELECT product_id FROM variants WHERE id=$1', [variantId])).rows[0]?.product_id as string | undefined;
    if (!parentId) throw new NotFoundException('Varyant bulunamadı.');
    await c.query('SELECT id FROM products WHERE id=$1 FOR UPDATE', [parentId]);
    const v = (await c.query('SELECT id,price_cents,list_price_cents,trendyol_price_cents,trendyol_list_price_cents,trendyol_price_linked,version FROM variants WHERE id=$1 FOR UPDATE', [variantId])).rows[0];
    if (!input.linked && (await c.query('SELECT 1 FROM managed_products WHERE product_id=$1', [parentId])).rowCount)
      throw new ConflictException({ code: 'PRICE_POLICY_MANAGED', message: 'Yönetilen kanal ürünlerinde Trendyol fiyatı her zaman web fiyatına bağlıdır.' });
    if (v.trendyol_price_linked === input.linked) return { ok: true as const, variantId, linked: input.linked, changed: false, trendyolPriceCents: v.trendyol_price_cents, trendyolListPriceCents: v.trendyol_list_price_cents, priceJobId: null };
    let priceJobId: string | null = null, trendyol = [v.trendyol_price_cents, v.trendyol_list_price_cents];
    if (input.linked && (v.trendyol_price_cents !== v.price_cents || v.trendyol_list_price_cents !== v.list_price_cents)) {
      await c.query('UPDATE variants SET trendyol_price_cents=price_cents,trendyol_list_price_cents=list_price_cents,trendyol_price_linked=true,version=version+1 WHERE id=$1', [variantId]);
      await c.query('UPDATE products SET version=version+1,updated_at=now() WHERE id=$1', [parentId]);
      priceJobId = await enqueue(c, 'price', parentId, variantId, v.version + 1);
      trendyol = [v.price_cents, v.list_price_cents];
    } else await c.query('UPDATE variants SET trendyol_price_linked=$2 WHERE id=$1', [variantId, input.linked]);
    await audit(c, actor.id, 'variant.trendyol_price_policy', variantId, { productId: parentId, linked: input.linked, before: { trendyol: [v.trendyol_price_cents, v.trendyol_list_price_cents] }, after: { trendyol } });
    return { ok: true as const, variantId, linked: input.linked, changed: true, trendyolPriceCents: trendyol[0], trendyolListPriceCents: trendyol[1], priceJobId };
  });
}
