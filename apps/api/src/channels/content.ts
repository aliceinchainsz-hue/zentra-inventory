import {asObject} from './batch.js';
import {requireItems,fail,validBarcode} from './validation.js';
import {publicHttpsImage} from './public-images.js';
import {TrendyolError,type ApprovedContentUpdate,type ApprovedContentObservation,type ProviderPage} from './types.js';

/** Partial content-only update. No null deletion, immutable field, price or quantity. */
export function validateContentUpdates(items:readonly ApprovedContentUpdate[]):void{
 requireItems(items);const ids=new Set<number>();
 for(const item of items){if(!item||!Number.isSafeInteger(item.contentId)||item.contentId<=0||ids.has(item.contentId)||Object.keys(item).some(k=>!['contentId','title','description','images'].includes(k)))fail('items','INVALID_CONTENT_UPDATE','Benzersiz içerik kimliği ve yalnız değiştirilebilir içerik alanları gereklidir.');ids.add(item.contentId);
  const keys=Object.keys(item).filter(k=>k!=='contentId');if(!keys.length)fail('items','EMPTY_CONTENT_UPDATE','Değiştirilecek içerik alanı gerekli.');
  for(const key of ['title','description']as const)if(key in item&&(typeof item[key]!=='string'||!item[key]!.trim()||item[key]!.length>(key==='title'?100:30000)))fail(key,'INVALID_TEXT','İçerik alanı boş olamaz veya uzunluk sınırını aşamaz.');
  if('images'in item&&(!Array.isArray(item.images)||item.images.length<1||item.images.length>8||item.images.some(v=>!v||Object.keys(v).some(k=>k!=='url')||!publicHttpsImage(v.url))||new Set(item.images.map(v=>v.url)).size!==item.images.length))fail('images','PUBLIC_HTTPS_IMAGE_REQUIRED','Kanal görselleri benzersiz, herkese açık HTTPS adresleri olmalı.');
 }
}

/** Provider observations are allowlisted; no seller/customer/audit raw payload is stored. */
export function approvedContents(page:ProviderPage,barcodes:readonly string[],sellerId:string):Array<{content:ApprovedContentObservation;barcodes:string[]}>{
 const expected=new Set(barcodes),seen=new Set<string>(),ids=new Set<number>(),result:Array<{content:ApprovedContentObservation;barcodes:string[]}>=[];
 for(const value of page.content){const row=asObject(value);if(!Array.isArray(row.variants))continue;
  const variants=row.variants.map(asObject),matches=variants.filter(v=>expected.has(String(v.barcode)));
  if(!matches.length)continue;
  if(!Number.isSafeInteger(row.contentId)||Number(row.contentId)<=0||ids.has(Number(row.contentId))||variants.some(v=>!validBarcode(v.barcode)||(v.supplierId!==undefined&&String(v.supplierId)!==sellerId)))throw new TrendyolError('INVALID_RESPONSE','Onaylı içerik hesap/kimlik eşlemesi doğrulanamadı.');
  const content:ApprovedContentObservation={contentId:Number(row.contentId)};
  if(typeof row.title==='string'&&row.title.length<=100)content.title=row.title;
  if(typeof row.description==='string'&&row.description.length<=30000)content.description=row.description;
  if(Array.isArray(row.images)&&row.images.length<=8){const images=row.images.map(v=>typeof v==='string'?v:asObject(v).url);if(images.every(v=>typeof v==='string'&&v.length>0&&v.length<=4096&&!/[\r\n\0]/.test(v)))content.images=images as string[];}
  const owned=matches.map(v=>String(v.barcode));for(const barcode of owned){if(seen.has(barcode))throw new TrendyolError('INVALID_RESPONSE','Barkod birden çok onaylı içerikte bulundu.');seen.add(barcode);}ids.add(content.contentId);result.push({content,barcodes:variants.map(v=>String(v.barcode))});
 }
 return result;
}
export function contentMatches(observation:ApprovedContentObservation,item:ApprovedContentUpdate):boolean{return observation.contentId===item.contentId&&(!('title'in item)||observation.title===item.title)&&(!('description'in item)||observation.description===item.description)&&(!('images'in item)||JSON.stringify(observation.images)===JSON.stringify(item.images!.map(v=>v.url)));}
