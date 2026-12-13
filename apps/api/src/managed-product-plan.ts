import {selectedBrand} from './channels/brand-identity.js';
import {ConflictException,NotFoundException} from '@nestjs/common';
import {hash,type Db} from './db.js';
import {asObject,mapCreateProduct,validateCreateProducts,TrendyolValidationError,type CreateProductInput,type CreateReferenceData,type ApprovedContentUpdate} from './channels/index.js';
import {readFreshTaxonomyReferences} from './trendyol-product-fields.js';
import {resolvePublishedChannelImages} from './channel-public-media.js';
import {trendyolWirePrices} from './channel-prices.js';
import type {WebsitePublicationPort} from './website-publication-worker.js';
const stable=(value:unknown):unknown=>Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,stable(v)])):value;
export const managedHash=(value:unknown)=>hash(JSON.stringify(stable(value)));
export type ManagedVariant={id:string;sku:string;barcode:string;options:Record<string,string>;price_cents:number;list_price_cents:number;trendyol_price_cents:number;trendyol_list_price_cents:number;vat_rate:number;origin:string;version:number;balance:number;reserved:number;allocated:number;safety:number;suspended:boolean;inventory_version:number;mapping:Record<string,unknown>};
export type ManagedProduct={id:string;company_id:string;admitted_at:Date;admitted_by:string;website_enabled:boolean;trendyol_enabled:boolean;revision:string|number;environment:'stage'|'production'|null;seller_id:string|null;created_batch_id:string|null;provider_created_at:Date|null;provider_approved_at:Date|null;observed_snapshot:Record<string,unknown>;quarantined:boolean;name:string;description:string;brand:string;category:string;model_code:string;images:string[];status:string;inventory_archived:boolean;website_published:boolean;trendyol_desired:boolean;version:number};
export async function managedProduct(db:Pick<Db,'query'|'companyProfile'>,id:string){
 const company=await db.companyProfile();
 const product=(await db.query('SELECT m.*,p.id,p.name,p.description,p.brand,p.category,p.model_code,p.images,p.status,p.inventory_archived,p.website_published,p.trendyol_desired,p.version FROM managed_products m JOIN products p ON p.id=m.product_id WHERE p.id=$1',[id])).rows[0] as ManagedProduct|undefined;
 if(!product)throw new NotFoundException('Bu ürün yeni yerel ürün kapsamına alınmamış. Eski katalogdan otomatik eşleme yapılmaz.');
 if(product.company_id!==company.id)throw new ConflictException('Yeni ürünün firma bağı doğrulanamadı.');
 const variants=(await db.query(`SELECT v.*,b.balance,b.reserved,b.allocated,b.safety,b.suspended,b.version AS inventory_version,l.mapping FROM variants v JOIN inventory_balances b ON b.variant_id=v.id JOIN channel_listings l ON l.variant_id=v.id WHERE v.product_id=$1 ORDER BY v.id`,[id])).rows as ManagedVariant[];
 if(!variants.length)throw new ConflictException('En az bir renk–beden varyantı gerekli.');
 if(variants.some(v=>v.allocated!==0||v.price_cents!==v.trendyol_price_cents||v.list_price_cents!==v.trendyol_list_price_cents))throw new ConflictException('Ortak fiyat ve stok alanları uyuşmuyor; otomatik gönderim durduruldu.');
 return {product,variants};
}
export type ManagedSnapshot=Awaited<ReturnType<typeof managedProduct>>;
export const managedAvailable=(variant:ManagedVariant)=>variant.suspended?0:Math.max(0,variant.balance-variant.reserved-variant.safety);
export function managedDesired(snapshot:ManagedSnapshot){
 const {product:p,variants}=snapshot;
  return {content:{modelCode:p.model_code,title:p.name,description:p.description,images:p.images,brand:p.brand,category:p.category,mappings:variants.map(v=>({barcode:v.barcode,mapping:v.mapping,origin:v.origin,vatRate:v.vat_rate}))},prices:variants.map(v=>({barcode:v.barcode,...trendyolWirePrices(v)})),stock:variants.map(v=>({barcode:v.barcode,quantity:p.trendyol_enabled&&p.status!=='archived'&&!p.quarantined?managedAvailable(v):0}))};
}
export async function managedCreatePlan(db:Pick<Db,'query'|'companyProfile'>,snapshot:ManagedSnapshot,identity:{environment:'stage'|'production';sellerId:string},website?:WebsitePublicationPort):Promise<{items:Record<string,unknown>[];references:CreateReferenceData;brand:{id:number;name:string};content:unknown;prices:unknown;stock:unknown}>{
 const {product:p,variants}=snapshot;
 if(!p.trendyol_enabled||p.inventory_archived||p.status==='archived')throw new ConflictException('Bu ürünün güncel tercihi Trendyol gönderimi değil.');
 const references=await readFreshTaxonomyReferences(db,`trendyol:${identity.environment}:${identity.sellerId}:`,variants.map(v=>asObject(v.mapping)));
 if(!references)throw new ConflictException('Kategori, marka ve zorunlu özellik sözlüklerini tamamlayın; taslak ve fotoğraflar korunuyor.');
 const brand=selectedBrand(p.brand,variants.map(v=>v.mapping.brandId),references.brands);
 const images=await resolvePublishedChannelImages(db,p.images,website);
 const items:CreateProductInput[]=variants.map(v=>({barcode:v.barcode,productMainId:p.model_code,stockCode:v.sku,title:p.name,description:p.description,brandId:Number(v.mapping.brandId),categoryId:Number(v.mapping.categoryId),origin:v.origin,vatRate:v.vat_rate,...trendyolWirePrices(v),images:images.map(url=>({url})),attributes:v.mapping.attributes as CreateProductInput['attributes'],dimensionalWeight:v.mapping.dimensionalWeight as number|undefined}));
 const issues=validateCreateProducts(items,references);if(issues.length)throw new TrendyolValidationError(issues);
 return {items:items.map(mapCreateProduct),brand,references,...managedDesired(snapshot)};
}
export async function managedContentPlan(db:Pick<Db,'query'|'companyProfile'>,snapshot:ManagedSnapshot,contentIds:number[],website?:WebsitePublicationPort):Promise<ApprovedContentUpdate[]>{
 const images=await resolvePublishedChannelImages(db,snapshot.product.images,website);
 return contentIds.map(contentId=>({contentId,title:snapshot.product.name,description:snapshot.product.description,images:images.map(url=>({url}))}));
}
