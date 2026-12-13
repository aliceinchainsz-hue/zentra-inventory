import type { Product } from './domain.ts';
import {validProductChannelDraft,type ProductChannelDraft} from './product-channel-fields.ts';

export type ProductFields={name:string;brand:string;category:string;modelCode:string;description:string};
export type VariantDraft={key:string;sku:string;barcode:string;color:string;size:string;origin:string;web:string;webList:string;trendyol:string;trendyolList:string;vat:string;stock:string};
export type PublicationChoice='inventory'|'website'|'trendyol'|'both';
export type ProductDraft={product:ProductFields;variants:VariantDraft[];images:string[];addresses:string;publication:PublicationChoice;step:number;matrixColors:string;matrixSizes:string;channelFields:ProductChannelDraft|null};
export type StoredProductDraft={format:'zentra-product-draft-v1';companyId:string;actorId:string;revision:string;updatedAt:string;draft:ProductDraft};
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const fieldLimits={key:36,sku:100,barcode:40,color:100,size:100,origin:2,web:24,webList:24,trendyol:24,trendyolList:24,vat:2,stock:12} as const;
const productLimits={name:100,brand:100,category:200,modelCode:40,description:30000} as const;
const isRecord=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const exact=(value:Record<string,unknown>,keys:string[])=>Object.keys(value).sort().join(',')===[...keys].sort().join(',');
export const publicationChoices:PublicationChoice[]=['inventory','website','trendyol','both'];
export const publicationIntent=(choice:PublicationChoice)=>({website:choice==='website'||choice==='both',trendyol:choice==='trendyol'||choice==='both'});
export const publicationLabel=(choice:PublicationChoice)=>({inventory:'Yalnız Inventory',website:'Yalnız site',trendyol:'Yalnız Trendyol',both:'Site ve Trendyol'})[choice];
export const blankVariant=():VariantDraft=>({key:crypto.randomUUID(),sku:'',barcode:'',color:'',size:'',origin:'TR',web:'',webList:'',trendyol:'',trendyolList:'',vat:'10',stock:'0'});
const copiedOption=(options:Record<string,string>,aliases:string[])=>{const values=[...new Set(Object.entries(options).filter(([key])=>aliases.includes(key.trim().toLocaleLowerCase('tr-TR'))).map(([,value])=>value))];return values.length===1?values[0]:'';};
const rawPrice=(cents:number|null|undefined)=>typeof cents==='number'?(cents/100).toFixed(2).replace('.',','):'';
export function blankProductDraft(copy?:Product):ProductDraft{
 return {product:copy?{name:copy.name,brand:copy.brand,category:copy.category,modelCode:'',description:copy.description}:{name:'',brand:'',category:'',modelCode:'',description:''},
  variants:copy?copy.variants.map(v=>({...blankVariant(),color:copiedOption(v.options,['color','renk']),size:copiedOption(v.options,['size','beden']),origin:v.origin,web:rawPrice(v.priceCents),webList:rawPrice(v.listPriceCents),trendyol:rawPrice(v.trendyolPriceCents??v.priceCents),trendyolList:rawPrice(v.trendyolListPriceCents??v.listPriceCents??v.priceCents),vat:String(v.vatRate)})):[blankVariant()],
  images:copy?[...copy.images]:[],addresses:'',publication:'inventory',step:0,matrixColors:'',matrixSizes:'',channelFields:null};
}
export function productDraftFingerprint(draft:ProductDraft){return JSON.stringify({...draft,step:undefined,variants:draft.variants.map(row=>Object.fromEntries(Object.entries(row).filter(([key])=>key!=='key')))});}
export function productDraftStorageKey(companyId:string,actorId:string){
 if(!uuid.test(companyId)||!uuid.test(actorId))throw new Error('Ürün taslağının firma ve kullanıcı kapsamı doğrulanamadı.');
 return `zentra.product.draft.v1:${companyId.toLowerCase()}:${actorId.toLowerCase()}`;
}
export function validProductDraft(value:unknown):value is ProductDraft{
 if(!isRecord(value)||!exact(value,['product','variants','images','addresses','publication','step','matrixColors','matrixSizes','channelFields'])||!isRecord(value.product)||!exact(value.product,Object.keys(productLimits))||(value.channelFields!==null&&!validProductChannelDraft(value.channelFields)))return false;
 const product=value.product;
 if(Object.entries(productLimits).some(([key,max])=>typeof product[key]!=='string'||(product[key] as string).length>max))return false;
 if(!Array.isArray(value.variants)||value.variants.length<1||value.variants.length>200||!Array.isArray(value.images)||value.images.length>8||value.images.some(image=>typeof image!=='string'||image.length>2048)||typeof value.addresses!=='string'||value.addresses.length>16384||typeof value.matrixColors!=='string'||value.matrixColors.length>2000||typeof value.matrixSizes!=='string'||value.matrixSizes.length>2000||!publicationChoices.includes(value.publication as PublicationChoice)||!Number.isInteger(value.step)||(value.step as number)<0||(value.step as number)>2)return false;
 if(value.variants.some(row=>!isRecord(row)||!exact(row,Object.keys(fieldLimits))||Object.entries(fieldLimits).some(([key,max])=>typeof row[key]!=='string'||(row[key] as string).length>max)||!uuid.test(row.key as string)))return false;
 return new Set(value.variants.map(row=>(row as VariantDraft).key)).size===value.variants.length;
}
export function readProductDraft(companyId:string,actorId:string,storage:Storage=localStorage):StoredProductDraft|null{
 let raw:string|null;try{raw=storage.getItem(productDraftStorageKey(companyId,actorId));}catch{throw new Error('Ürün taslağı bu tarayıcıda okunamadı. Yeni kayıt gönderilmedi.');}
 if(raw===null)return null;
 if(raw.length>400000)throw new Error('Saklanan ürün taslağı boyut sınırını aşıyor.');
 let value:unknown;try{value=JSON.parse(raw);}catch{throw new Error('Saklanan ürün taslağı okunamadı.');}
 if(!isRecord(value)||!exact(value,['format','companyId','actorId','revision','updatedAt','draft'])||value.format!=='zentra-product-draft-v1'||value.companyId!==companyId.toLowerCase()||value.actorId!==actorId.toLowerCase()||typeof value.revision!=='string'||!uuid.test(value.revision)||typeof value.updatedAt!=='string'||!Number.isFinite(Date.parse(value.updatedAt))||!validProductDraft(value.draft))throw new Error('Saklanan taslağın firma, kullanıcı veya alanları doğrulanamadı.');
 return value as StoredProductDraft;
}
export function saveProductDraft(companyId:string,actorId:string,draft:ProductDraft,expectedRevision:string|null,storage:Storage=localStorage){
 if(!validProductDraft(draft))throw new Error('Ürün taslağı alanları veya boyutu doğrulanamadı.');
 const current=readProductDraft(companyId,actorId,storage);
 if((current?.revision??null)!==expectedRevision)throw new Error('Ürün taslağı başka bir pencerede değişti. Bu pencerenin alanları korunuyor; diğer taslağı inceleyin.');
 const record:StoredProductDraft={format:'zentra-product-draft-v1',companyId:companyId.toLowerCase(),actorId:actorId.toLowerCase(),revision:crypto.randomUUID(),updatedAt:new Date().toISOString(),draft};
 const serialized=JSON.stringify(record);
 if(serialized.length>400000)throw new Error('Ürün taslağı boyut sınırını aşıyor. Önceki taslak korunuyor; alanları azaltıp yeniden deneyin.');
 try{storage.setItem(productDraftStorageKey(companyId,actorId),serialized);}catch{throw new Error('Ürün taslağı tarayıcıda saklanamadı. Alanlar bu pencerede korunuyor.');}
 return record;
}
export function removeProductDraft(companyId:string,actorId:string,expectedRevision:string|null,storage:Storage=localStorage){
 const current=readProductDraft(companyId,actorId,storage);
 if((current?.revision??null)!==expectedRevision)return false;
 storage.removeItem(productDraftStorageKey(companyId,actorId));return true;
}
export function newVariantIdentity(modelCode:string,color:string,size:string){
 const model=modelCode.trim();if(!model)throw new Error('Kod üretmek için önce yeni ürünün model kodunu girin.');
 const slug=(value:string)=>value.trim().normalize('NFKD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-zA-Z0-9]+/g,'-').replace(/^-|-$/g,'').toUpperCase();
 return {sku:[model,slug(color),slug(size)].filter(Boolean).join('-').slice(0,100),barcode:'ZI-'+crypto.randomUUID().replaceAll('-','').toUpperCase()};
}
export function matrixVariants(current:VariantDraft[],colorsText:string,sizesText:string,modelCode:string,managed=false){
 const values=(text:string)=>[...new Set(text.split(/[,;\n]/).map(value=>value.trim()).filter(Boolean))];
 const colors=values(colorsText),sizes=values(sizesText);if(!colors.length||!sizes.length)throw new Error('Matris için en az bir renk ve bir beden girin.');
 if(colors.some(v=>v.length>100)||sizes.some(v=>v.length>100))throw new Error('Renk ve beden en fazla 100 karakter olabilir.');
 const meaningful=current.filter(row=>(!managed&&(row.sku||row.barcode))||row.color||row.size||row.web||row.webList||row.trendyol||row.trendyolList||row.stock!=='0'||row.vat!=='10'||row.origin!=='TR'),rows=[...meaningful];
 for(const color of colors)for(const size of sizes){if(rows.some(row=>row.color.trim().toLocaleLowerCase('tr-TR')===color.toLocaleLowerCase('tr-TR')&&row.size.trim().toLocaleLowerCase('tr-TR')===size.toLocaleLowerCase('tr-TR')))continue;rows.push({...blankVariant(),...newVariantIdentity(modelCode,color,size),color,size});if(rows.length>200)throw new Error('Bir ürün en fazla 200 varyant içerebilir.');}
 return rows;
}
