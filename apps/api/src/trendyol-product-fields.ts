import {selectedBrand,validBrandName} from './channels/brand-identity.js';
import {BadRequestException,ConflictException} from '@nestjs/common';
import {z} from 'zod';
import type {Tx} from './db.js';
import {asObject,validateCreateProducts,TrendyolValidationError,type CreateReferenceData} from './channels/index.js';
const attribute=z.object({attributeId:z.number().int().positive(),attributeValueId:z.number().int().positive().optional(),attributeValueIds:z.array(z.number().int().positive()).min(1).max(100).optional(),customAttributeValue:z.string().trim().min(1).max(500).optional()}).strict();
export const trendyolMappingInput=z.object({categoryId:z.number().int().positive(),brandId:z.number().int().positive(),attributes:z.array(attribute).max(100),dimensionalWeight:z.number().min(0).max(10000).optional()}).strict();
export type ProductTrendyolMapping=z.infer<typeof trendyolMappingInput>;
type QueryPort={query(text:string,values?:unknown[]):Promise<{rows:Record<string,unknown>[]}>};
/** Known values come only from the current immutable seller's fresh cache.
 * This never calls a provider or infers dictionary ids from names. */
export async function readFreshTaxonomyReferences(db:QueryPort,prefix:string,mappings:Record<string,unknown>[]):Promise<CreateReferenceData|null>{
 if(!/^trendyol:(stage|production):[1-9][0-9]{0,18}:$/.test(prefix))return null;
 const rows=(await db.query("SELECT cache_key,payload FROM channel_taxonomy_cache WHERE cache_key LIKE $1 AND refreshed_at>now()-interval '7 days'",[prefix+'%'])).rows;
 const cache=new Map(rows.map(row=>[String(row.cache_key).slice(prefix.length),asObject(row.payload)]));
 const categories=cache.get('categories')?.categories;
 const brands=[...cache.entries()].flatMap(([key,payload])=>{if(!/^brands:[0-9]+$/.test(key)&&!key.startsWith('brand-name:'))return [];const values=payload.brands;return Array.isArray(values)?values.flatMap(v=>{const {id,name}=asObject(v);return Number.isSafeInteger(id)&&Number(id)>0&&validBrandName(name)&&(!key.startsWith('brand-name:')||key==='brand-name:'+encodeURIComponent(name))?[{id:Number(id),name}]:[];}):[];});
 if(!Array.isArray(categories)||!brands.length)return null;
 const refs:CreateReferenceData={categories:categories as never,brands,brandIds:[...new Set(brands.map(b=>b.id))],attributesByCategory:{},valuesByAttribute:{}};
 for(const mapping of mappings){
  const categoryId=Number(mapping.categoryId),attributes=cache.get(`attributes:${categoryId}`)?.categoryAttributes;if(!Array.isArray(attributes))return null;
  (refs.attributesByCategory as Record<number,unknown>)[categoryId]=attributes;
  for(const definition of attributes){
   const attributeId=asObject(asObject(definition).attribute).id;
   const values=[...cache.entries()].filter(([key])=>key.startsWith(`values:${categoryId}:${attributeId}:`)).flatMap(([,payload])=>Array.isArray(payload.content)?payload.content.flatMap(item=>{const id=asObject(item).attributeValueId;return Number.isSafeInteger(id)&&Number(id)>0?[Number(id)]:[];}):[]);
   if(values.length)(refs.valuesByAttribute as Record<string,number[]>)[`${categoryId}:${attributeId}`]=[...new Set(values)];
  }
 }
 return refs;
}
export function checkDraftBrand(local:string,ids:readonly unknown[],refs:CreateReferenceData):void {
 try{selectedBrand(local,ids,refs.brands);}catch(error){if(error instanceof TrendyolValidationError)throw new BadRequestException(error.issues[0].message);throw error;}
}
export async function validateNewProductMappings(c:Tx,product:{name:string;description:string;brand:string;modelCode:string;images:string[];variants:Array<{sku:string;barcode:string;priceCents:number;listPriceCents?:number;trendyolPriceCents?:number;trendyolListPriceCents?:number;origin:string;vatRate:number;trendyolMapping?:ProductTrendyolMapping}>}){
 const selected=product.variants.filter(variant=>variant.trendyolMapping);if(!selected.length)return;
 const binding=(await c.query("SELECT environment,seller_id FROM inventory_integrations WHERE provider='trendyol'")).rows[0];
 if(!binding)throw new ConflictException('Trendyol satıcı bağı ve güncel kategori sözlükleri doğrulanmadan eşleme kaydedilemez. Eşleme eklemeden ürünü Inventory olarak kaydedebilirsiniz.');
 const refs=await readFreshTaxonomyReferences(c,`trendyol:${binding.environment}:${binding.seller_id}:`,selected.map(variant=>variant.trendyolMapping!));
 if(!refs)throw new ConflictException('Trendyol kategori, marka veya özellik sözlükleri eksik ya da güncel değil. Taslağı koruyup sözlükleri tamamlayın.');
 checkDraftBrand(product.brand,selected.map(v=>v.trendyolMapping!.brandId),refs);
 const issues=validateCreateProducts(selected.map(v=>({barcode:v.barcode,stockCode:v.sku,productMainId:product.modelCode,title:product.name,description:product.description,categoryId:v.trendyolMapping!.categoryId,brandId:v.trendyolMapping!.brandId,attributes:v.trendyolMapping!.attributes,dimensionalWeight:v.trendyolMapping!.dimensionalWeight,origin:v.origin,vatRate:v.vatRate,listPrice:(v.trendyolListPriceCents??v.trendyolPriceCents??v.listPriceCents??v.priceCents)/100,salePrice:(v.trendyolPriceCents??v.priceCents)/100,images:product.images.map(url=>({url}))})),refs).filter(issue=>/brandId|categoryId|attributes/.test(issue.field));
 if(issues.length)throw new BadRequestException(issues.slice(0,10).map(issue=>`${issue.field}: ${issue.message}`).join(' · '));
}
