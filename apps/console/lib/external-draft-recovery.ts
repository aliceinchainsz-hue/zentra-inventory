import type {ExternalDraft} from './external-drafts';

export const externalDraftTextFields=[['modelCode','Model kodu'],['stockCode','SKU'],['title','Ürün adı'],['brand','Marka'],['category','Kategori'],['color','Renk'],['size','Beden'],['origin','Menşei']] as const;
export const recoveryLabels:Record<string,string>={...Object.fromEntries(externalDraftTextFields),description:'Açıklama',vatRate:'KDV (%)',images:'Görsel adresleri',salePrice:'Satış fiyatı',listPrice:'Liste fiyatı',wholesale:'Toptan fiyat',cost:'Maliyet'};
export type CompletionRecovery={draftId:string;companyId:string;rejectedVersion:number;edits:Record<string,string>;freshVersion:number|null;sourceValues:Record<string,string>|null;unapplied:string[]};
const inputMoney=(value:unknown)=>typeof value==='number'?(value/100).toFixed(2).replace('.',','):'';
export function externalDraftForm(draft:ExternalDraft):Record<string,string>{
  return {...Object.fromEntries(externalDraftTextFields.map(([key])=>[key,String(draft.catalogue[key]??'')])),description:String(draft.catalogue.description??''),vatRate:draft.catalogue.vatRate==null?'':String(draft.catalogue.vatRate),images:(draft.catalogue.images as string[]).join('\n'),
    salePrice:inputMoney(draft.catalogue.salePriceCents),listPrice:inputMoney(draft.catalogue.listPriceCents),wholesale:inputMoney(draft.wholesalePriceCents),cost:inputMoney(draft.costCents)};
}
export function completionRecovery(draft:ExternalDraft,form:Record<string,string>):CompletionRecovery{
  const original=externalDraftForm(draft);
  return {draftId:draft.id,companyId:draft.companyId,rejectedVersion:draft.version,
    edits:Object.fromEntries(Object.keys(original).filter(key=>form[key]!==undefined&&form[key]!==original[key]).map(key=>[key,form[key]!])),freshVersion:null,sourceValues:null,unapplied:[]};
}
export function recoverCompletion(fresh:ExternalDraft,recovery:CompletionRecovery){
  if(fresh.id!==recovery.draftId||fresh.companyId!==recovery.companyId||fresh.version<=recovery.rejectedVersion)
    throw new Error('Güncel taslak kimliği veya yeni sürümü doğrulanamadı. Korunan girdilerle yeniden okuyun.');
  const sourceValues=externalDraftForm(fresh),form={...sourceValues},unapplied:string[]=[];
  for(const [key,value]of Object.entries(recovery.edits)){
    if(!Object.hasOwn(sourceValues,key))throw new Error('Korunan taslak alanı doğrulanamadı.');
    const lockedIdentity=(key==='modelCode'||key==='stockCode')&&fresh.observation[key]!=null;
    if(fresh.state!=='incomplete'||lockedIdentity&&value!==sourceValues[key])unapplied.push(key);
    else form[key]=value;
  }
  return {form,recovery:{...recovery,freshVersion:fresh.version,sourceValues,unapplied}};
}
