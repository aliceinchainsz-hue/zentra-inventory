import {TrendyolError,TrendyolValidationError,type ProviderPage,type ProductPageQuery} from './types.js';

/** Empty content alone is not proof: inconsistent counts/cursors may hide another page. */
export function assertEmptyCreateLookup(page:ProviderPage) {
  if (!Array.isArray(page?.content)) throw new TrendyolError('INVALID_RESPONSE','Ürün araması doğrulanamadı.');
  if(page.content.length || typeof page.totalElements==='number' && page.totalElements>0)
    throw new TrendyolValidationError([{field:'barcode',code:'PROVIDER_IDENTITY_EXISTS',message:'Model veya barkod Trendyol’da mevcut; yeni ürün gönderilmedi.'}]);
  if(page.totalElements!==0 || page.totalPages!==undefined && page.totalPages!==0 && page.totalPages!==1 ||
     page.page!==undefined && page.page!==0 || page.nextPageToken!=null && page.nextPageToken!=='')
    throw new TrendyolError('INVALID_RESPONSE','Model veya barkod aramasından kesin yokluk kanıtı alınamadı.');
}

export async function assertCreateIdentitiesAbsent(client:{getApprovedProducts(q:ProductPageQuery):Promise<ProviderPage>;getUnapprovedProducts(q:ProductPageQuery):Promise<ProviderPage>}, modelCode:string,barcodes:string[]) {
 const queries: ProductPageQuery[]=[{productMainId:modelCode,size:1}];
 for(let i=0;i<barcodes.length;i+=50)queries.push({barcodes:barcodes.slice(i,i+50),size:100});
 for(const query of queries){assertEmptyCreateLookup(await client.getApprovedProducts(query));assertEmptyCreateLookup(await client.getUnapprovedProducts(query));}
}
