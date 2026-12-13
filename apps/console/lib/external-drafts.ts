const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const digest=/^[a-f0-9]{64}$/;
const record=(value:unknown):Record<string,unknown>=>{if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('Taslak yanıtı doğrulanamadı.');return value as Record<string,unknown>;};
const id=(value:unknown)=>{if(typeof value!=='string'||!uuid.test(value))throw new Error('Taslak kimliği doğrulanamadı.');return value.toLowerCase();};
const integer=(v:unknown)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0;
const amount=(v:unknown)=>v===null||typeof v==='number'&&Number.isSafeInteger(v)&&v>=0&&v<=100000000;
export type ExternalDraft={id:string;companyId:string;state:string;version:number;reviewHash:string;readyForCatalogue:boolean;
  observation:{barcode:string;modelCode:string|null;stockCode:string|null;channelQuantity:number|null;salePriceCents:number|null;listPriceCents:number|null;customerPriceCents:number|null};
  catalogue:Record<string,string|number|null|string[]>;wholesalePriceCents:number|null;costCents:number|null;missing:string[];
  productCandidate?:{id:string;version:number;name:string;status:string}|null;
  variantOptionsConflict?:boolean;
  accepted:{productId:string;variantId:string;reviewHash:string;stockBalanceAtAcceptance:0}|null;
};
export function externalDraft(raw:unknown,companyId:string,targetId?:string):ExternalDraft {
  const value=record(raw),observed=record(value.observation),catalogue=record(value.catalogue);
  if(id(value.companyId)!==companyId||targetId&&id(value.id)!==targetId||!integer(value.version)||typeof value.reviewHash!=='string'||!digest.test(value.reviewHash)
    ||!['incomplete','already-local','identity-conflict','accepted-local'].includes(String(value.state))||typeof value.readyForCatalogue!=='boolean'
    ||typeof observed.barcode!=='string'||!observed.barcode||observed.barcode.length>40||!amount(value.wholesalePriceCents)||!amount(value.costCents)
    ||!Array.isArray(value.missing)||value.missing.some(v=>typeof v!=='string')||!amount(observed.channelQuantity)
    ||!amount(observed.salePriceCents)||!amount(observed.listPriceCents)||!amount(observed.customerPriceCents))throw new Error('Taslak firma/ürün yanıtı doğrulanamadı.');
  for(const field of ['modelCode','stockCode','title','description','brand','category','color','size','origin'])if(catalogue[field]!==null&&typeof catalogue[field]!=='string')throw new Error('Taslak alanları doğrulanamadı.');
  for(const field of ['salePriceCents','listPriceCents','vatRate'])if(!amount(catalogue[field]))throw new Error('Taslak fiyatı doğrulanamadı.');
  if(!Array.isArray(catalogue.images)||catalogue.images.some(v=>typeof v!=='string'))throw new Error('Taslak görsel alanı doğrulanamadı.');
  const accepted=value.accepted==null?null:record(value.accepted);
  if(accepted&&(id(accepted.productId)===id(accepted.variantId)||typeof accepted.reviewHash!=='string'||!digest.test(accepted.reviewHash)||accepted.stockBalanceAtAcceptance!==0))throw new Error('Kabul kaydı doğrulanamadı.');
  if(value.state==='accepted-local'&&!accepted)throw new Error('Kabul kaydı eksik.');
  const candidate=value.productCandidate==null?null:record(value.productCandidate);
  if(candidate&&(!integer(candidate.version)||typeof candidate.name!=='string'||typeof candidate.status!=='string'))throw new Error('Hedef ürün doğrulanamadı.');
  if(value.variantOptionsConflict!==undefined&&typeof value.variantOptionsConflict!=='boolean')throw new Error('Varyant seçenekleri doğrulanamadı.');
  return {...value,id:id(value.id),companyId:id(value.companyId),observation:observed,catalogue,
    productCandidate:candidate?{...candidate,id:id(candidate.id)}:null,accepted:accepted?{...accepted,productId:id(accepted.productId),variantId:id(accepted.variantId)}:null} as unknown as ExternalDraft;
}
export function externalList(raw:unknown,companyId:string) {
  const value=record(raw);if(id(value.companyId)!==companyId||!Array.isArray(value.items)||typeof value.readAvailable!=='boolean')throw new Error('Firma taslak listesi doğrulanamadı.');
  return {companyId,readAvailable:value.readAvailable,items:value.items.map(item=>externalDraft(item,companyId))};
}
export function acceptedReceipt(raw:unknown,draft:ExternalDraft,body:Record<string,unknown>) {
  const value=record(raw);
  if(value.ok!==true||id(value.companyId)!==draft.companyId||id(value.draftId)!==draft.id||value.reviewHash!==body.reviewHash||value.state!=='accepted-local'
    ||value.stockBalanceAtAcceptance!==0||value.warehouseCountPending!==true||!integer(value.version)||body.mode==='existing-product'&&id(value.productId)!==body.productId)
    throw new Error('Yerel kabul yanıtı doğrulanamadı; aynı işlemi koruyun.');
  return {productId:id(value.productId),variantId:id(value.variantId)};
}
export function readReceipt(raw:unknown,companyId:string,key:string) {
  const value=record(raw);if(value.requestId!==key||id(value.companyId)!==companyId||value.status!=='applied'||!Array.isArray(value.items)
    ||value.nextPageToken!==null&&typeof value.nextPageToken!=='string')throw new Error('Okuma sonucu doğrulanamadı; taslakları yeniden okuyun.');
  return {nextPageToken:value.nextPageToken as string|null};
}
export function externalIntent(body:Record<string,unknown>) {
  const {version:_version,productVersion:_parentVersion,...intent}=body;
  return intent;
}
export function moneyInput(value:string,allowZero=false):number|null {
  if(!value.trim())return null;
  const input=value.trim().replace(',','.');if(!/^\d+(\.\d{1,2})?$/.test(input))throw new Error('Tutar en fazla iki ondalık basamak içermeli.');
  const [whole,fraction='']=input.split('.'),cents=Number(whole)*100+Number(fraction.padEnd(2,'0'));
  if(!Number.isSafeInteger(cents)||cents>100000000||cents<(allowZero?0:1))throw new Error('Tutar izin verilen aralıkta değil.');return cents;
}
