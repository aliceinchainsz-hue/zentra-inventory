import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Db, audit, hash, idempotent, type Tx } from './db.js';
import type { Actor } from './auth.js';
import { requireCapability } from './permissions.js';
import {queueWebsiteProductChange} from './website-publication-events.js';
import { lockCatalogBarcodes } from './catalog-barcode-locks.js';
import {
  VARIANT_CORRECTION_INTEGER_MAX, VARIANT_CORRECTION_RESPONSE_BYTES_MAX,
  variantCorrectionIntent, variantCorrectionIntentJson, variantCorrectionOperationKey,
  variantCorrectionRecordedRejectionProjection, variantCorrectionRejectionProjection,
  variantCorrectionRecordedResultProjection, variantCorrectionResultProjection,
  variantCorrectionSchema, variantCorrectionTargetId,
  type VariantCorrectionAttemptResult, type VariantCorrectionResult, type VariantCorrectionSnapshot,
} from './variant-correction-input.js';

const scope = (actorId: string, variantId: string) => `variant-correction:${actorId}:${variantId}`;
const conflict = (code: string, message: string) => new ConflictException({ code, message });
const incomplete = () => conflict('VARIANT_CORRECTION_UNVERIFIED', 'Özgün varyant düzeltmesi bütünüyle doğrulanamadı. Aynı işlem anahtarını koruyarak kaydı yöneticinizle inceleyin.');
const ineligible = () => conflict('VARIANT_CORRECTION_INELIGIBLE', 'Yalnız kullanılmamış, sıfır stoklu taslak varyantın katalog bilgileri düzeltilebilir.');
const identityConflict = () => conflict('VARIANT_CORRECTION_IDENTITY_CONFLICT', 'SKU, barkod veya aynı ürünün seçenekleri zaten kullanılıyor.');
const identityConstraints = new Set(['variants_sku_key', 'variants_barcode_key', 'variants_product_id_options_key']);
const identityViolation = (error: unknown) => error !== null && typeof error === 'object' &&
  'code' in error && error.code === '23505' && 'table' in error && error.table === 'variants' &&
  'constraint' in error && typeof error.constraint === 'string' && identityConstraints.has(error.constraint);
async function currentActor(c: Tx, actorId: string, lock = false) {
  await requireCapability(c,{id:actorId},'catalog.edit',{lock});
}

@Injectable()
export class VariantCorrectionsService {
  constructor(@Inject(Db) private readonly db: Db) {}

  async update(rawId: unknown, raw: unknown, actor: Actor, rawKey: string | undefined): Promise<VariantCorrectionResult> {
    if (!['admin', 'operator'].includes(actor.role)) throw new ForbiddenException('Varyant düzeltme yetkisi gerekli.');
    const variantId = variantCorrectionTargetId.parse(rawId), actorId = variantCorrectionTargetId.parse(actor.id);
    const input = variantCorrectionSchema.parse(raw), key = variantCorrectionOperationKey(rawKey), intent = variantCorrectionIntent(input);
    try {
      const response = await this.db.tx(async c => {
        await currentActor(c, actorId, true);
        const result = await idempotent(c, scope(actorId, variantId), key, intent, async () => {
          const seed = (await c.query('SELECT product_id,barcode FROM variants WHERE id=$1', [variantId])).rows[0];
          if (!seed) throw new NotFoundException('Varyant bulunamadı.');
          // Inbox INSERT commits separately from order processing. Serializing
          // its retained barcodes makes that durable footprint authoritative.
          await lockCatalogBarcodes(c, [seed.barcode, intent.barcode]);
          // Stock owns B before FK references on V/P; mapping owns P then V.
          // Never wait while holding business rows here. Orders keep their
          // existing balance order; their durable inbox already pins identity.
          const parent = (await c.query('SELECT id,status,website_published,trendyol_desired,version FROM products WHERE id=$1 FOR UPDATE NOWAIT', [seed.product_id])).rows[0];
          const variant = (await c.query('SELECT id,product_id,sku,barcode,options,version FROM variants WHERE id=$1 FOR UPDATE NOWAIT', [variantId])).rows[0];
          const balance = (await c.query('SELECT * FROM inventory_balances WHERE variant_id=$1 FOR UPDATE NOWAIT', [variantId])).rows[0];
          if (!parent || !variant || variant.product_id !== parent.id) throw new NotFoundException('Varyant bulunamadı.');
          if (variant.version !== input.version || parent.version !== input.productVersion || variant.barcode !== seed.barcode) {
            throw conflict('VARIANT_CORRECTION_REVIEW_CHANGED', 'Ürün veya varyant değişti. Aynı düzeltmeyi güncel bilgilerle yeniden inceleyin.');
          }
          if (parent.status !== 'draft' || parent.website_published !== false || parent.trendyol_desired !== false ||
              !balance || balance.version !== 1 || balance.balance !== 0 || balance.reserved !== 0 ||
              balance.allocated !== 0 || balance.safety !== 0 || balance.suspended !== false) throw ineligible();
          const listing = (await c.query('SELECT * FROM channel_listings WHERE variant_id=$1', [variantId])).rows[0];
          if (!listing || JSON.stringify(listing.external_ids) !== '{}' || JSON.stringify(listing.mapping) !== '{}' ||
              listing.observed_state !== 'not_connected' || listing.observed_quantity !== null ||
              listing.observed_price_cents !== null || listing.verified_at !== null) throw ineligible();
          const openings = (await c.query('SELECT kind,delta,reserved_delta,allocated_delta,balance_after,reference,actor_id FROM inventory_movements WHERE variant_id=$1', [variantId])).rows;
          if (openings.length !== 1 || openings[0].kind !== 'opening' || openings[0].delta !== 0 ||
              openings[0].reserved_delta !== 0 || openings[0].allocated_delta !== 0 || openings[0].balance_after !== 0 ||
              openings[0].reference !== parent.id || openings[0].actor_id === null) throw ineligible();
          const retained = (await c.query(`SELECT
            EXISTS(SELECT 1 FROM sale_lines WHERE variant_id=$1) OR
            EXISTS(SELECT 1 FROM inventory_reservations WHERE variant_id=$1) OR
            EXISTS(SELECT 1 FROM stock_issues WHERE variant_id=$1) OR
            EXISTS(SELECT 1 FROM external_order_lines WHERE variant_id=$1 OR barcode=ANY($3::text[])) OR
            EXISTS(SELECT 1 FROM integration_inbox i, LATERAL jsonb_array_elements(
              CASE WHEN jsonb_typeof(i.payload->'lines')='array' THEN i.payload->'lines' ELSE '[]'::jsonb END) line
              WHERE line->>'barcode'=ANY($3::text[])) OR
            EXISTS(SELECT 1 FROM sync_jobs WHERE (product_id=$2 OR variant_id=$1) AND
              (dispatch_token IS NOT NULL OR dispatch_payload IS NOT NULL OR dispatched_at IS NOT NULL OR batch_id IS NOT NULL OR batch_received_at IS NOT NULL)) OR
            EXISTS(SELECT 1 FROM sync_dispatches d JOIN sync_jobs j ON j.id=d.job_id WHERE j.product_id=$2 OR j.variant_id=$1) OR
            EXISTS(SELECT 1 FROM sync_dispatches d, LATERAL jsonb_array_elements(
              CASE WHEN jsonb_typeof(d.payload->'items')='array' THEN d.payload->'items' ELSE '[]'::jsonb END) item
              WHERE item->>'barcode'=ANY($3::text[])) AS used`, [variantId, parent.id, [variant.barcode, intent.barcode]])).rows[0];
          if (retained.used) throw ineligible();
          const before: VariantCorrectionSnapshot = { sku: variant.sku, barcode: variant.barcode, options: variant.options, version: variant.version, productVersion: parent.version };
          const changed = variantCorrectionIntentJson(before) !== variantCorrectionIntentJson(intent);
          if (changed && (before.version >= VARIANT_CORRECTION_INTEGER_MAX || before.productVersion >= VARIANT_CORRECTION_INTEGER_MAX)) {
            throw conflict('VARIANT_CORRECTION_LIMIT_EXCEEDED', 'Varyant kaydı desteklenen sürüm sınırına ulaştı.');
          }
          const after: VariantCorrectionSnapshot = { ...intent, version: before.version + (changed ? 1 : 0), productVersion: before.productVersion + (changed ? 1 : 0) };
          const ack = { ok: true as const, actorId, variantId, productId: parent.id as string, idempotencyKey: key, changed, intent, before, after };
          // Legacy/current fields can also be malformed or oversized. Validate
          // the exact bounded transition before any write or durable success.
          const projected = variantCorrectionResultProjection(ack, actorId, variantId, key, intent);
          if (!projected) throw incomplete();
          if (changed) {
            // The original key lock and all eligibility locks precede this
            // savepoint. Recover only this catalog UPDATE's known uniqueness
            // failure; later product/audit/key/COMMIT errors remain ambiguous.
            await c.query('SAVEPOINT variant_correction_identity');
            try {
              await c.query('UPDATE variants SET sku=$2,barcode=$3,options=$4,version=version+1 WHERE id=$1', [variantId, intent.sku, intent.barcode, JSON.stringify(intent.options)]);
              await c.query('RELEASE SAVEPOINT variant_correction_identity');
            } catch (error) {
              await c.query('ROLLBACK TO SAVEPOINT variant_correction_identity');
              await c.query('RELEASE SAVEPOINT variant_correction_identity');
              if (!identityViolation(error)) throw error;
              const rejection = variantCorrectionRejectionProjection({ ok: false, actorId, variantId, productId: parent.id,
                idempotencyKey: key, code: 'VARIANT_CORRECTION_IDENTITY_CONFLICT', intent }, actorId, variantId, key, intent);
              if (!rejection) throw incomplete();
              return rejection;
            }
            await c.query('UPDATE products SET version=version+1,updated_at=now() WHERE id=$1', [parent.id]);
            await queueWebsiteProductChange(c,[parent.id],actorId,`variant-correction:${actorId}:${variantId}:${key}`);
            await audit(c, actorId, 'variant.catalog-correction', variantId, { productId: parent.id, before, after });
          }
          return projected;
        });
        const projected = variantCorrectionResultProjection(result, actorId, variantId, key, intent) ??
          variantCorrectionRejectionProjection(result, actorId, variantId, key, intent);
        // The original parent is an immutable relationship, unlike review
        // revisions and catalog values which may legitimately change later.
        const binding = (await c.query('SELECT product_id FROM variants WHERE id=$1', [variantId])).rows[0];
        if (!projected || !binding || projected.productId !== binding.product_id) throw incomplete();
        return projected;
      });
      // Throw only after the rejection and its request hash have committed.
      // The same key remains rejected even if the identity later becomes free.
      if (!response.ok) throw identityConflict();
      return response;
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      if (code === '55P03') throw conflict('VARIANT_CORRECTION_BUSY', 'Eşzamanlı işlem var. Aynı düzeltme anahtarıyla yeniden deneyin.');
      if (code === '23505') throw identityConflict();
      throw error;
    }
  }

  async attempt(rawId: unknown, actor: Actor, rawKey: string | undefined): Promise<VariantCorrectionAttemptResult> {
    if (!['admin', 'operator'].includes(actor.role)) throw new ForbiddenException('Varyant düzeltme yetkisi gerekli.');
    const variantId = variantCorrectionTargetId.parse(rawId), actorId = variantCorrectionTargetId.parse(actor.id), key = variantCorrectionOperationKey(rawKey);
    return this.db.tx(async c => {
      await c.query('SET TRANSACTION READ ONLY');
      await currentActor(c, actorId);
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`${scope(actorId, variantId)}:${key}`]);
      await currentActor(c, actorId);
      const old = (await c.query(`SELECT request_hash,CASE WHEN octet_length(response::text)<=$3 THEN response ELSE NULL END AS response
        FROM idempotency_records WHERE scope=$1 AND key=$2`, [scope(actorId, variantId), key, VARIANT_CORRECTION_RESPONSE_BYTES_MAX])).rows[0];
      if (!old) return { state: 'unconfirmed', actorId, variantId, idempotencyKey: key };
      const result = variantCorrectionRecordedResultProjection(old.response, actorId, variantId, key, old.request_hash, hash) ??
        variantCorrectionRecordedRejectionProjection(old.response, actorId, variantId, key, old.request_hash, hash);
      const binding = (await c.query('SELECT product_id FROM variants WHERE id=$1', [variantId])).rows[0];
      if (!result || !binding || result.productId !== binding.product_id) throw incomplete();
      if (!result.ok) return { state: 'rejected', actorId, variantId, idempotencyKey: key, rejection: result };
      return { state: 'committed', actorId, variantId, idempotencyKey: key, result };
    });
  }
}
