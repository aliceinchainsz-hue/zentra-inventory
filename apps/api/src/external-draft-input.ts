import { z } from 'zod';
import { validCatalogImage } from './catalog-image.js';
import type { ExternalObservation } from './external-product-input.js';
import { hash } from './db.js';

const money=z.number().int().positive().max(100000000);
export const catalogueFields=z.object({
  modelCode:z.string().min(1).max(40).refine(v=>!!v.trim()),
  stockCode:z.string().min(1).max(100).refine(v=>!!v.trim()),
  title:z.string().trim().min(2).max(100),description:z.string().max(30000),
  brand:z.string().trim().min(1).max(100),category:z.string().trim().min(1).max(200),
  color:z.string().trim().min(1).max(100),size:z.string().trim().min(1).max(100),
  salePriceCents:money,listPriceCents:money,
  origin:z.string().regex(/^[A-Z]{2}$/),vatRate:z.union([z.literal(0),z.literal(1),z.literal(10),z.literal(20)]),
  images:z.array(z.string().max(2048).refine(validCatalogImage)).max(8),
}).strict();
export const draftCompletionInput=z.object({
  version:z.number().int().positive(),
  wholesalePriceCents:money.nullable().optional(),costCents:z.number().int().min(0).max(100000000).nullable().optional(),
  catalogue:catalogueFields.partial().optional(),
}).strict().refine(v=>v.wholesalePriceCents!==undefined||v.costCents!==undefined||v.catalogue!==undefined);
export const draftAcceptanceInput=z.discriminatedUnion('mode',[
  z.object({mode:z.literal('new-product'),companyId:z.string().uuid().transform(v=>v.toLowerCase()),version:z.number().int().positive(),reviewHash:z.string().regex(/^[a-f0-9]{64}$/),catalogueReviewed:z.literal(true),zeroStockConfirmed:z.literal(true)}).strict(),
  z.object({mode:z.literal('existing-product'),companyId:z.string().uuid().transform(v=>v.toLowerCase()),version:z.number().int().positive(),reviewHash:z.string().regex(/^[a-f0-9]{64}$/),catalogueReviewed:z.literal(true),zeroStockConfirmed:z.literal(true),productId:z.string().uuid(),productVersion:z.number().int().positive()}).strict(),
]);
export function effectiveCatalogue(observed:ExternalObservation,completed:Record<string,unknown>={}) {
  return {
    modelCode:observed.modelCode,stockCode:observed.stockCode,title:observed.title,description:observed.description??'',
    brand:observed.brand?.name??null,category:observed.category?.name??null,color:observed.color,size:observed.size,
    salePriceCents:observed.salePriceCents,listPriceCents:observed.listPriceCents,origin:observed.origin,vatRate:observed.vatRate,images:[],
    ...completed,
  };
}
export function reviewDigest(row:{observation:ExternalObservation;catalogue_completion?:Record<string,unknown>;wholesale_price_cents:number|null;cost_cents:number|null}) {
  return hash(JSON.stringify({barcode:row.observation.barcode,contentId:row.observation.contentId,variantId:row.observation.variantId,
    catalogue:effectiveCatalogue(row.observation,row.catalogue_completion),wholesalePriceCents:row.wholesale_price_cents,costCents:row.cost_cents}));
}
