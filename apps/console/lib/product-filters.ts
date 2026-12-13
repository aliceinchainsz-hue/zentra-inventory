export type ProductFilters={color:string;size:string;stock:'all'|'zero'|'critical'|'available';channel:'all'|'inventory'|'website'|'trendyol'|'both';missing:'all'|'photo'|'price'|'barcode'|'required';archived:'all'|'active'|'archived'};
export type ProductFilterQuery=Partial<ProductFilters>;
export const emptyProductFilters=():ProductFilters=>({color:'',size:'',stock:'all',channel:'all',missing:'all',archived:'all'});
const choices={stock:['all','zero','critical','available'],channel:['all','inventory','website','trendyol','both'],missing:['all','photo','price','barcode','required'],archived:['all','active','archived']};
export function validProductFilters(value:unknown):value is ProductFilters{
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!=='archived,channel,color,missing,size,stock')return false;
 const f=value as ProductFilters;
 return typeof f.color==='string'&&f.color.length<=100&&typeof f.size==='string'&&f.size.length<=100&&Object.entries(choices).every(([field,values])=>values.includes(f[field as keyof typeof choices]));
}
export function productFilterParameters(filters:ProductFilterQuery){
 const complete={...emptyProductFilters(),...filters};if(!validProductFilters(complete))throw new Error('Ürün filtresi doğrulanamadı.');
 return Object.entries(complete).filter(([,value])=>value!==''&&value!=='all');
}
export type SavedProductFilter={id:string;name:string;search:string;filters:ProductFilters};
export function savedFilterKey(companyId:string,actorId:string){
 const id=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;if(!id.test(companyId)||!id.test(actorId))throw new Error('Filtrenin firma ve kullanıcı kapsamı doğrulanamadı.');
 return `zentra.product.filters.v1:${companyId.toLowerCase()}:${actorId.toLowerCase()}`;
}
export function readSavedProductFilters(companyId:string,actorId:string,storage:Storage=localStorage):SavedProductFilter[]{
 const raw=storage.getItem(savedFilterKey(companyId,actorId));if(!raw)return [];if(raw.length>32000)throw new Error('Saklanan filtreler boyut sınırını aşıyor.');let value:unknown;try{value=JSON.parse(raw);}catch{throw new Error('Saklanan filtreler okunamadı.');}
 if(!Array.isArray(value)||value.length>12||value.some(f=>!f||typeof f!=='object'||Object.keys(f).sort().join(',')!=='filters,id,name,search'||typeof f.id!=='string'||!/^[a-f0-9-]{36}$/.test(f.id)||typeof f.name!=='string'||!f.name.trim()||f.name.length>80||typeof f.search!=='string'||f.search.length>200||!validProductFilters(f.filters)))throw new Error('Saklanan filtrelerin alanları doğrulanamadı.');return value as SavedProductFilter[];
}
export function writeSavedProductFilters(companyId:string,actorId:string,filters:SavedProductFilter[],storage:Storage=localStorage){
 if(filters.length>12)throw new Error('En fazla 12 ürün filtresi saklanabilir.');
 storage.setItem(savedFilterKey(companyId,actorId),JSON.stringify(filters));
}
