import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Db, audit, enqueue, hash, idempotent, type Tx } from './db.js';
import type { Actor } from './auth.js';
import { requireCapability } from './permissions.js';
import {changedContentFields,mergeContentFields} from './channel-content-fields.js';
import {queueWebsiteProductChange} from './website-publication-events.js';
import {
  PRODUCT_EDIT_INTEGER_MAX, PRODUCT_EDIT_RESPONSE_BYTES_MAX, productEditIntent, productEditOperationKey,
  productEditRecordedResultProjection, productEditResultProjection, productEditSchema, productEditTargetId,
  type ProductEditAttemptResult, type ProductEditResult,
} from './product-edit-input.js';

const scope = (actorId: string, productId: string) => `product-edit:${actorId}:${productId}`;
const incomplete = () => new ConflictException('Özgün ürün düzenlemesi bütünüyle doğrulanamadı. Aynı işlem anahtarını koruyarak kaydı yöneticinizle inceleyin.');
async function currentActor(c: Tx, actorId: string, lock = false) {
  return requireCapability(c,{id:actorId},'catalog.edit',{lock});
}

@Injectable()
export class ProductEditsService {
  constructor(@Inject(Db) private readonly db: Db) {}

  async update(rawId: unknown, raw: unknown, actor: Actor, rawKey: string | undefined): Promise<ProductEditResult> {
    if (!['admin', 'operator'].includes(actor.role)) throw new ForbiddenException('Ürün yönetimi yetkisi gerekli.');
    const productId = productEditTargetId.parse(rawId), actorId = productEditTargetId.parse(actor.id);
    const input = productEditSchema.parse(raw), key = productEditOperationKey(rawKey), intent = productEditIntent(input);
    return this.db.tx(async c => {
      // Access changes lock the user FOR UPDATE. Keep its current active staff
      // authorization authoritative until this transaction has committed.
      const current=await currentActor(c, actorId, true);
      const result = await idempotent(c, scope(actorId, productId), key, intent, async () => {
        // Replay has already been checked. Later edits or archival cannot
        // obscure an original committed acknowledgement.
        const product = (await c.query('SELECT * FROM products WHERE id=$1 FOR UPDATE', [productId])).rows[0];
        if (!product) throw new NotFoundException();
        if (product.version !== input.version) throw new ConflictException({ code: 'PRODUCT_EDIT_REVIEW_CHANGED', message: 'Ürün başka bir işlemde değişti; aynı düzenlemeyi güncel bilgilerle yeniden inceleyin.' });
        if (product.version >= PRODUCT_EDIT_INTEGER_MAX) throw new ConflictException({ code: 'PRODUCT_EDIT_LIMIT_EXCEEDED', message: 'Ürün kaydı desteklenen sürüm sınırına ulaştı. Aynı düzenlemeyi göndermeden önce kaydı inceleyin.' });
        await c.query('UPDATE products SET name=$2,description=$3,brand=$4,category=$5,images=$6,version=version+1,updated_at=now() WHERE id=$1', [productId, input.name ?? product.name, input.description ?? product.description, input.brand ?? product.brand, input.category ?? product.category, JSON.stringify(input.images ?? product.images)]);
        const contentFields=changedContentFields(product,{...product,...input});
        const canPublish=current.capabilities.includes('channel.publish');
        const contentJobId = product.trendyol_desired && contentFields.length && canPublish ? await enqueue(c, 'content', productId, null, product.version + 1,{contentFields}) : null;
        if(product.trendyol_desired&&contentFields.length&&!canPublish){
          const pending=mergeContentFields(product.trendyol_content_fields,contentFields);
          await c.query('UPDATE products SET trendyol_content_pending=true,trendyol_content_fields=$2 WHERE id=$1',[productId,JSON.stringify(pending)]);
        }
        await queueWebsiteProductChange(c,[productId],actorId,`product-edit:${actorId}:${productId}:${key}`,{includeTrendyolMedia:true});
        // Preserve the existing audit shape and always-revision semantics,
        // including identical values and an empty submitted editable patch.
        await audit(c, actorId, 'product.edit', productId, { before: { name: product.name, brand: product.brand, category: product.category }, after: input });
        return { ok: true as const, actorId, productId, idempotencyKey: key, intent, beforeVersion: product.version, afterVersion: product.version + 1, contentJobId };
      });
      const projected = productEditResultProjection(result, actorId, productId, key, intent);
      if (!projected) throw incomplete();
      return projected;
    });
  }

  async attempt(rawId: unknown, actor: Actor, rawKey: string | undefined): Promise<ProductEditAttemptResult> {
    if (!['admin', 'operator'].includes(actor.role)) throw new ForbiddenException('Ürün yönetimi yetkisi gerekli.');
    const productId = productEditTargetId.parse(rawId), actorId = productEditTargetId.parse(actor.id), key = productEditOperationKey(rawKey);
    return this.db.tx(async c => {
      // READ COMMITTED sees a writer committed while this same-key advisory
      // lock was awaited. Absence remains unconfirmed, never permission to
      // replace an uncertain key or dispatch a new edit automatically.
      await c.query('SET TRANSACTION READ ONLY');
      await currentActor(c, actorId);
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`${scope(actorId, productId)}:${key}`]);
      await currentActor(c, actorId);
      const old = (await c.query('SELECT request_hash,CASE WHEN octet_length(response::text)<=$3 THEN response ELSE NULL END AS response FROM idempotency_records WHERE scope=$1 AND key=$2', [scope(actorId, productId), key, PRODUCT_EDIT_RESPONSE_BYTES_MAX])).rows[0];
      if (!old) return { state: 'unconfirmed', actorId, productId, idempotencyKey: key };
      const result = productEditRecordedResultProjection(old.response, actorId, productId, key, old.request_hash, hash);
      if (!result) throw incomplete();
      return { state: 'committed', actorId, productId, idempotencyKey: key, result };
    });
  }
}
