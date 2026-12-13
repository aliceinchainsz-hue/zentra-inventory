import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Db, audit, enqueue, hash, idempotent, type Tx } from './db.js';
import type { Actor } from './auth.js';
import { requireCapability } from './permissions.js';
import {queueWebsiteProductChange} from './website-publication-events.js';
import {
  PRICE_INTEGER_MAX, priceIntent, priceOperationKey, priceRecordedResultProjection, priceResultProjection, priceTargetId, priceUpdateSchema,
  type PriceAttemptResult, type PriceResult, type PriceSnapshot,
} from './price-update-input.js';

const scope = (actorId: string, variantId: string) => `variant-price:${actorId}:${variantId}`;
const incomplete = () => new ConflictException('Özgün fiyat işlemi bütünüyle doğrulanamadı. Aynı işlem anahtarını koruyarak kaydı yöneticinizle inceleyin.');
async function currentActor(c: Tx, actorId: string, lock = false) {
  await requireCapability(c,{id:actorId},'price.edit',{lock});
}

@Injectable()
export class PriceUpdatesService {
  constructor(@Inject(Db) private readonly db: Db) {}

  async update(rawId: unknown, raw: unknown, actor: Actor, rawKey: string | undefined): Promise<PriceResult> {
    if (!['admin', 'operator'].includes(actor.role)) throw new ForbiddenException('Fiyat yönetimi yetkisi gerekli.');
    const variantId = priceTargetId.parse(rawId), actorId = priceTargetId.parse(actor.id);
    const input = priceUpdateSchema.parse(raw), key = priceOperationKey(rawKey), intent = priceIntent(input);
    return this.db.tx(async c => {
      // Access changes take this user FOR UPDATE. Keep its current staff role and
      // active state authoritative through the price transaction's commit.
      await currentActor(c, actorId, true);
      const result = await idempotent(c, scope(actorId, variantId), key, intent, async () => {
        const parentId = (await c.query('SELECT product_id FROM variants WHERE id=$1', [variantId])).rows[0]?.product_id as string | undefined;
        if (!parentId) throw new NotFoundException('Varyant bulunamadı.');
        // Mapping and product edits lock the parent before the variant. Dispatch
        // keeps a shared parent lock while recording its immutable send intent.
        const parent = (await c.query('SELECT id,version FROM products WHERE id=$1 FOR UPDATE', [parentId])).rows[0];
        const variant = (await c.query('SELECT id,product_id,price_cents,list_price_cents,trendyol_price_linked,version FROM variants WHERE id=$1 FOR UPDATE', [variantId])).rows[0];
        if (!parent || !variant || variant.product_id !== parentId) throw new NotFoundException('Varyant bulunamadı.');
        if (variant.version !== input.version) throw new ConflictException({ code: 'PRICE_REVIEW_CHANGED', message: 'Varyant değişti. Aynı fiyat işlemini güncel bilgilerle yeniden inceleyin.' });
        const before: PriceSnapshot = { priceCents: variant.price_cents, listPriceCents: variant.list_price_cents, version: variant.version, productVersion: parent.version };
        const changed = before.priceCents !== intent.priceCents || before.listPriceCents !== intent.listPriceCents;
        if (!changed) return { ok: true as const, actorId, variantId, productId: parentId, idempotencyKey: key, changed: false, intent, before, after: { ...before }, priceJobId: null };
        // Reuse the established resumable-publication boundary. A parked
        // manual_review is not retried; its evidence and all old jobs stay intact.
        const dispatched = await c.query("SELECT 1 FROM sync_jobs WHERE product_id=$1 AND variant_id IS NULL AND kind='publish' AND dispatch_token IS NOT NULL AND status NOT IN ('succeeded','superseded','manual_review') LIMIT 1", [parentId]);
        if (dispatched.rowCount) throw new ConflictException({ code: 'PRICE_PUBLISH_PENDING', message: 'Gönderilmiş ürün yayınının sonucu önce kontrol edilmeli. Aynı fiyat işlemini bu kayıt sonuçlandıktan sonra yeniden inceleyin.' });
        if (before.version >= PRICE_INTEGER_MAX || before.productVersion >= PRICE_INTEGER_MAX) throw new ConflictException({ code: 'PRICE_LIMIT_EXCEEDED', message: 'Fiyat kaydı desteklenen sürüm sınırına ulaştı. Aynı işlemi göndermeden önce kaydı inceleyin.' });
        const after: PriceSnapshot = { ...intent, version: before.version + 1, productVersion: before.productVersion + 1 };
        // INV-005: a linked variant moves its Trendyol pair with the website price;
        // an independent one keeps its separately managed marketplace price.
        const linked = variant.trendyol_price_linked !== false;
        if (linked) await c.query('UPDATE variants SET price_cents=$2,list_price_cents=$3,trendyol_price_cents=$2,trendyol_list_price_cents=$3,version=version+1 WHERE id=$1', [variantId, intent.priceCents, intent.listPriceCents]);
        else await c.query('UPDATE variants SET price_cents=$2,list_price_cents=$3,version=version+1 WHERE id=$1', [variantId, intent.priceCents, intent.listPriceCents]);
        // Prepared product-create payloads use this parent revision guard.
        await c.query('UPDATE products SET version=version+1,updated_at=now() WHERE id=$1', [parentId]);
        await queueWebsiteProductChange(c,[parentId],actorId,`variant-price:${actorId}:${variantId}:${key}`);
        await audit(c, actorId, 'variant.price', variantId, { productId: parentId, before, after });
        // An independent Trendyol price did not change, so no marketplace price job is queued.
        const priceJobId = linked ? await enqueue(c, 'price', parentId, variantId, after.version) : null;
        return { ok: true as const, actorId, variantId, productId: parentId, idempotencyKey: key, changed: true, intent, before, after, priceJobId, ...(linked ? {} : { trendyolPrice: 'independent' as const }) };
      });
      const projected = priceResultProjection(result, actorId, variantId, key, intent);
      if (!projected) throw incomplete();
      return projected;
    });
  }

  async attempt(rawId: unknown, actor: Actor, rawKey: string | undefined): Promise<PriceAttemptResult> {
    if (!['admin', 'operator'].includes(actor.role)) throw new ForbiddenException('Fiyat yönetimi yetkisi gerekli.');
    const variantId = priceTargetId.parse(rawId), actorId = priceTargetId.parse(actor.id), key = priceOperationKey(rawKey);
    return this.db.tx(async c => {
      // READ COMMITTED can see a committed writer after waiting on its identical
      // advisory lock. Absence remains unconfirmed: another request may not yet
      // have reached that lock, so the client must retain its original key.
      await c.query('SET TRANSACTION READ ONLY');
      await currentActor(c, actorId);
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`${scope(actorId, variantId)}:${key}`]);
      await currentActor(c, actorId);
      const old = (await c.query('SELECT request_hash,CASE WHEN octet_length(response::text)<=16384 THEN response ELSE NULL END AS response FROM idempotency_records WHERE scope=$1 AND key=$2', [scope(actorId, variantId), key])).rows[0];
      if (!old) return { state: 'unconfirmed', actorId, variantId, idempotencyKey: key };
      const result = priceRecordedResultProjection(old.response, actorId, variantId, key, old.request_hash, hash);
      if (!result) throw incomplete();
      return { state: 'committed', actorId, variantId, idempotencyKey: key, result };
    });
  }
}
