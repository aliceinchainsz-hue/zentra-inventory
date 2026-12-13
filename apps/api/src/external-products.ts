import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Db, audit, hash, idempotent } from './db.js';
import type { Actor } from './auth.js';
import { assertIntegration, type IntegrationIdentity } from './company-integration.js';
import { approvedDrafts, type CategoryDimensions, type ExternalObservation } from './external-product-input.js';
import { catalogueFields, draftCompletionInput, draftAcceptanceInput, effectiveCatalogue, reviewDigest } from './external-draft-input.js';
import { draftAdmin } from './external-draft-security.js';

function dto(row: Record<string, any>) {
  const observation = row.observation as ExternalObservation;
  const catalogue=effectiveCatalogue(observation,row.catalogue_completion),validated=catalogueFields.safeParse(catalogue);
  const missing = ['warehouseCount','imageReview'];
  if(!validated.success)for(const issue of validated.error.issues)if(issue.path[0]&&!missing.includes(String(issue.path[0])))missing.push(String(issue.path[0]));
  if(typeof catalogue.salePriceCents==='number'&&typeof catalogue.listPriceCents==='number'&&catalogue.listPriceCents<catalogue.salePriceCents)missing.push('listPriceCents');
  if (row.wholesale_price_cents == null) missing.push('wholesalePrice');
  if (row.cost_cents == null) missing.push('cost');
  const reviewHash=reviewDigest({observation,catalogue_completion:row.catalogue_completion,wholesale_price_cents:row.wholesale_price_cents,cost_cents:row.cost_cents});
  return { id:row.id,companyId:row.company_id,source:'trendyol',state:row.accepted_at?'accepted-local':'incomplete',version:row.version,catalogue,reviewHash,
    readyForCatalogue:!row.accepted_at&&missing.every(key=>['warehouseCount','imageReview'].includes(key)),
    accepted:row.accepted_at?{productId:row.accepted_product_id,variantId:row.accepted_variant_id,reviewHash:row.accepted_review_hash,stockBalanceAtAcceptance:0}:null,
    observation,wholesalePriceCents:row.wholesale_price_cents,costCents:row.cost_cents,
    warehouseQuantity:null,missing,observedAt:row.observed_at instanceof Date?row.observed_at.toISOString():row.observed_at };
}

function matchesLocal(observed: ExternalObservation, local: {model_code: string; sku: string}) {
  return (observed.modelCode==null || observed.modelCode===local.model_code)
    && (observed.stockCode==null || observed.stockCode===local.sku);
}

@Injectable()
export class ExternalProductsService {
  constructor(@Inject(Db) private readonly db: Db) {}

  /** Trusted read-adapter entry, intentionally not a public ingestion endpoint.
   * This slice has no provider poller and performs no outbound network operation.
   */
  async stageApprovedPage(identity: IntegrationIdentity, raw: unknown, rules: CategoryDimensions[] = [],fence?:{requestId:string;generation:string;signal:AbortSignal;nextPageToken:string|null;actor:Actor}) {
    await assertIntegration(this.db,identity);
    const observations = approvedDrafts(raw,identity.sellerId,rules);
    return this.db.tx(async c => {
      if(fence) {
        await draftAdmin(c,fence.actor);
        fence.signal.throwIfAborted();
        const current=(await c.query("SELECT s.generation,s.current_request,r.status,r.expires_at>now() AS live FROM external_read_state s JOIN external_read_requests r ON r.id=$1 WHERE s.provider='trendyol' FOR UPDATE OF s",[fence.requestId])).rows[0];
        if(!current||!current.live||String(current.generation)!==fence.generation||current.current_request!==fence.requestId||current.status!=='reading')
          throw new ConflictException({code:'EXTERNAL_READ_SUPERSEDED',message:'Daha yeni okuma bu yanıtı geçersiz kıldı.'});
      }
      const results: Array<{barcode:string;state:'staged'|'unchanged'|'already-local'|'already-accepted';id?:string}> = [];
      // Stable order avoids deadlocks between concurrent overlapping page ingests.
      const locks=observations.flatMap(v=>['external-draft:barcode:'+v.barcode,'external-draft:identity:'+v.contentId+':'+v.variantId]);
      for (const lock of [...new Set(locks)].sort())
        await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[lock]);
      for (const observed of observations) {
        fence?.signal.throwIfAborted();
        // Never feed an existing warehouse variant back into creation or sync.
        const local=(await c.query('SELECT p.model_code,v.sku FROM variants v JOIN products p ON p.id=v.product_id WHERE v.barcode=$1',[observed.barcode])).rows[0];
        if (local) {
          if (!matchesLocal(observed,local)) throw new ConflictException('Yerel barkodun model/SKU kimliği dış ürünle çakışıyor; mevcut kayıt korunuyor.');
          results.push({barcode:observed.barcode,state:'already-local'}); continue;
        }
        const old=(await c.query('SELECT * FROM external_product_drafts WHERE barcode=$1 OR (external_content_id=$2 AND external_variant_id=$3) FOR UPDATE',
          [observed.barcode,observed.contentId,observed.variantId])).rows;
        if (old.length > 1 || old[0] && (old[0].barcode!==observed.barcode || old[0].external_content_id!==observed.contentId || old[0].external_variant_id!==observed.variantId
          || old[0].company_id!==identity.companyId || old[0].seller_id!==identity.sellerId || old[0].environment!==identity.environment
          || old[0].observation.modelCode!=null && old[0].observation.modelCode!==observed.modelCode))
          throw new ConflictException('Dış ürün kimliği çakışıyor; mevcut kayıt korunarak inceleme gerekli.');
        if(old[0]) {
          for(const field of ['modelCode','stockCode'] as const) {
            const completed=old[0].catalogue_completion?.[field];
            if(completed!=null&&observed[field]!=null&&completed!==observed[field])throw new ConflictException('Tamamlanan ürün kimliği dış kayıtla çakışıyor.');
          }
          if(old[0].accepted_at){results.push({barcode:observed.barcode,state:'already-accepted',id:old[0].id});continue;}
          for(const field of ['contentModifiedAt','variantModifiedAt'] as const) {
            const previous=old[0].observation[field];
            if(previous!=null&&(observed[field]==null||observed[field]!<previous))throw new ConflictException('Eski sağlayıcı gözlemi taslağı değiştiremez.');
          }
        }
        const digest=hash(JSON.stringify(observed));
        if (old[0]?.observation_hash===digest) { results.push({barcode:observed.barcode,state:'unchanged',id:old[0].id});continue; }
        const id=old[0]?.id ?? randomUUID();
        if (old[0]) await c.query('UPDATE external_product_drafts SET observation=$2,observation_hash=$3,version=version+1,observed_at=now() WHERE id=$1',[id,JSON.stringify(observed),digest]);
        else await c.query(`INSERT INTO external_product_drafts(id,company_id,environment,seller_id,external_content_id,external_variant_id,barcode,observation,observation_hash)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[id,identity.companyId,identity.environment,identity.sellerId,observed.contentId,observed.variantId,observed.barcode,JSON.stringify(observed),digest]);
        results.push({barcode:observed.barcode,state:'staged',id});
      }
      fence?.signal.throwIfAborted();
      if(fence) {
        const receipt={requestId:fence.requestId,companyId:identity.companyId,generation:fence.generation,status:'applied',items:results,nextPageToken:fence.nextPageToken};
        await c.query("UPDATE external_read_requests SET status='applied',result=$2,completed_at=now() WHERE id=$1 AND status='reading'",[fence.requestId,JSON.stringify(receipt)]);
        fence.signal.throwIfAborted();return receipt;
      }
      return {items:results};
    });
  }

  async list() {
    const rows=(await this.db.query(`SELECT d.*,v.id AS local_variant_id,v.sku AS local_sku,p.model_code AS local_model_code
      FROM external_product_drafts d LEFT JOIN variants v ON v.barcode=d.barcode LEFT JOIN products p ON p.id=v.product_id
      ORDER BY d.observed_at DESC,d.id LIMIT 300`)).rows;
    return {companyId:(await this.db.companyProfile()).id,items:rows.map(row=>({...dto(row),state:row.accepted_at?'accepted-local':!row.local_variant_id?'incomplete':matchesLocal(row.observation,{sku:row.local_sku,model_code:row.local_model_code})?'already-local':'identity-conflict'}))};
  }

  async complete(rawId: string, raw: unknown, actor: Actor,key?:string) {
    const id=z.string().uuid().parse(rawId), input=draftCompletionInput.parse(raw);
    return this.db.tx(async c => {
      await draftAdmin(c,actor);
      const apply=async()=>{
      const row=(await c.query('SELECT * FROM external_product_drafts WHERE id=$1 FOR UPDATE',[id])).rows[0];
      if (!row) throw new NotFoundException('Dış ürün taslağı bulunamadı.');
      if ((await c.query('SELECT 1 FROM variants WHERE barcode=$1',[row.barcode])).rowCount)
        throw new ConflictException('Barkod zaten yerel varyanta bağlı; mevcut katalog kaydını inceleyin.');
      if (row.version!==input.version) throw new ConflictException({code:'EXTERNAL_DRAFT_CHANGED',message:'Taslak değişti; güncel kaydı inceleyin.'});
      const catalogue={...row.catalogue_completion,...input.catalogue};
      for(const field of ['modelCode','stockCode'] as const)if(row.observation[field]!=null&&catalogue[field]!==undefined&&row.observation[field]!==catalogue[field])throw new ConflictException('Dış model/SKU kimliği değiştirilemez.');
      const wholesale=input.wholesalePriceCents===undefined?row.wholesale_price_cents:input.wholesalePriceCents;
      const cost=input.costCents===undefined?row.cost_cents:input.costCents;
      if (wholesale===row.wholesale_price_cents && cost===row.cost_cents&&JSON.stringify(catalogue)===JSON.stringify(row.catalogue_completion)) return dto(row);
      const updated=(await c.query('UPDATE external_product_drafts SET wholesale_price_cents=$2,cost_cents=$3,catalogue_completion=$4,version=version+1 WHERE id=$1 RETURNING *',[id,wholesale,cost,JSON.stringify(catalogue)])).rows[0];
      await audit(c,actor.id,'external_draft.complete',id,{wholesalePriceCents:wholesale,costCents:cost,catalogue});
      return dto(updated);
      };
      const {version,...intent}=input;
      return key?idempotent(c,`external-draft-complete:${actor.id.toLowerCase()}:${id}`,key,intent,apply):apply();
    });
  }

  async detail(rawId:string) {
    const id=z.string().uuid().parse(rawId),row=(await this.db.query('SELECT * FROM external_product_drafts WHERE id=$1',[id])).rows[0];
    if(!row)throw new NotFoundException('Dış ürün taslağı bulunamadı.');
    const draft=dto(row),candidate=(await this.db.query('SELECT id,model_code AS "modelCode",name,brand,category,status,version FROM products WHERE model_code=$1',[draft.catalogue.modelCode])).rows[0]??null;
    const local=(await this.db.query<{id:string;sku:string;model_code:string}>('SELECT v.id,v.sku,p.model_code FROM variants v JOIN products p ON p.id=v.product_id WHERE v.barcode=$1',[row.barcode])).rows[0];
    const options={color:draft.catalogue.color,size:draft.catalogue.size};
    const variantOptionsConflict=!!candidate&&!!(await this.db.query('SELECT 1 FROM variants WHERE product_id=$1 AND options=$2::jsonb',[candidate.id,JSON.stringify(options)])).rowCount;
    return {...draft,state:row.accepted_at?'accepted-local':local?matchesLocal(row.observation,local)?'already-local':'identity-conflict':'incomplete',readyForCatalogue:draft.readyForCatalogue&&!local&&!variantOptionsConflict,productCandidate:candidate,variantOptionsConflict};
  }

  async accept(rawId:string,raw:unknown,actor:Actor,key:string|undefined) {
    const id=z.string().uuid().parse(rawId).toLowerCase(),input=draftAcceptanceInput.parse(raw);
    const {version,...intent}=input;const semantic={...intent} as Record<string,unknown>;delete semantic.productVersion;
    return this.db.tx(async c=>{
      await draftAdmin(c,actor);
      return idempotent(c,`external-draft-accept:${actor.id.toLowerCase()}:${id}`,key,semantic,async()=>{
        const row=(await c.query('SELECT * FROM external_product_drafts WHERE id=$1 FOR UPDATE',[id])).rows[0];
        if(!row)throw new NotFoundException('Dış ürün taslağı bulunamadı.');
        if(row.company_id!==input.companyId)throw new ConflictException('Taslağın firma bağı değiştirilemez.');
        if(row.accepted_at)throw new ConflictException('Bu taslak zaten kabul edildi; kayıtlı kabul sonucunu inceleyin.');
        if(row.version!==version||reviewDigest(row)!==input.reviewHash)throw new ConflictException({code:'EXTERNAL_DRAFT_CHANGED',message:'Taslak değişti; güncel bilgileri yeniden inceleyin.'});
        const catalogue=catalogueFields.parse(effectiveCatalogue(row.observation,row.catalogue_completion));
        if(catalogue.listPriceCents<catalogue.salePriceCents||row.wholesale_price_cents==null||row.cost_cents==null)throw new ConflictException('Yerel katalog fiyatı, toptan fiyat ve maliyet tamamlanmalı.');
        await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['external-accept:model:'+catalogue.modelCode]);
        if((await c.query('SELECT 1 FROM variants WHERE barcode=$1 OR sku=$2',[row.barcode,catalogue.stockCode])).rowCount)throw new ConflictException('SKU/barkod zaten yerel katalogda; mevcut kayıt korunuyor.');
        let product=(await c.query('SELECT * FROM products WHERE model_code=$1 FOR UPDATE',[catalogue.modelCode])).rows[0];
        if(input.mode==='new-product') {
          if(product)throw new ConflictException({code:'EXTERNAL_PRODUCT_TARGET_CHANGED',message:'Model artık mevcut ürüne bağlı; ürünü yeniden inceleyin.'});
          product={id:randomUUID(),version:0};
          await c.query('INSERT INTO products(id,name,description,brand,category,model_code,images) VALUES($1,$2,$3,$4,$5,$6,$7)',[product.id,catalogue.title,catalogue.description,catalogue.brand,catalogue.category,catalogue.modelCode,JSON.stringify(catalogue.images)]);
        } else {
          if(!product||product.id!==input.productId.toLowerCase()||product.version!==input.productVersion||product.status==='archived')throw new ConflictException({code:'EXTERNAL_PRODUCT_TARGET_CHANGED',message:'Hedef ürün değişti; yeniden inceleyin.'});
          if((await c.query('SELECT 1 FROM variants WHERE product_id=$1 AND options=$2::jsonb',[product.id,JSON.stringify({color:catalogue.color,size:catalogue.size})])).rowCount)
            throw new ConflictException({code:'EXTERNAL_VARIANT_OPTIONS_CONFLICT',message:'Bu üründe aynı renk/beden zaten mevcut. Mevcut varyant korunuyor; taslağın renk ve bedenini yeniden inceleyin.'});
          if(Number((await c.query('SELECT count(*) AS n FROM variants WHERE product_id=$1',[product.id])).rows[0].n)>=200)throw new ConflictException('Ürün varyant sınırına ulaştı.');
          const busy=await c.query("SELECT 1 FROM sync_jobs j WHERE j.product_id=$1 AND j.dispatch_token IS NOT NULL AND j.status NOT IN ('succeeded','superseded') AND NOT EXISTS(SELECT 1 FROM sync_dispatches d WHERE d.id=j.dispatch_token AND d.status='rejected') LIMIT 1",[product.id]);
          if(busy.rowCount)throw new ConflictException('Önce gönderilmiş ürün işleminin sonucu uzlaştırılmalı.');
          await c.query('UPDATE products SET version=version+1,updated_at=now() WHERE id=$1',[product.id]);
        }
        const variantId=randomUUID();
        await c.query(`INSERT INTO variants(id,product_id,sku,barcode,options,price_cents,list_price_cents,vat_rate,origin,wholesale_price_cents,cost_cents)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,[variantId,product.id,catalogue.stockCode,row.barcode,JSON.stringify({color:catalogue.color,size:catalogue.size}),catalogue.salePriceCents,catalogue.listPriceCents,catalogue.vatRate,catalogue.origin,row.wholesale_price_cents,row.cost_cents]);
        await c.query('INSERT INTO inventory_balances(variant_id,balance) VALUES($1,0)',[variantId]);
        await c.query('INSERT INTO channel_listings(variant_id) VALUES($1)',[variantId]);
        await c.query("INSERT INTO inventory_movements(id,variant_id,kind,delta,balance_after,reference,reason,actor_id) VALUES($1,$2,'opening',0,0,$3,'Dış ürün taslağı yerel kataloğa sıfır stokla kabul edildi; depo sayımı bekliyor',$4)",[randomUUID(),variantId,id,actor.id]);
        await c.query('UPDATE external_product_drafts SET accepted_product_id=$2,accepted_variant_id=$3,accepted_review_hash=$4,accepted_at=now(),version=version+1 WHERE id=$1',[id,product.id,variantId,input.reviewHash]);
        const receipt={ok:true,companyId:row.company_id,draftId:id,productId:product.id,variantId,reviewHash:input.reviewHash,state:'accepted-local',stockBalanceAtAcceptance:0,warehouseCountPending:true,version:row.version+1};
        await audit(c,actor.id,'external_draft.accept',id,receipt);return receipt;
      });
    });
  }
}
