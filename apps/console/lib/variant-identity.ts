import type { OptionDraft } from './variant-draft.ts';
export function identityOptions(options:OptionDraft[]) {
  const select=(aliases:string[])=>options.filter(o=>aliases.includes(o.key.trim().toLocaleLowerCase('tr-TR')));
  const colors=select(['color','renk']),sizes=select(['size','beden']);
  if(colors.length!==1||sizes.length!==1||!colors[0].value.trim()||!sizes[0].value.trim())throw new Error('Kod önerisi için tek renk ve beden girin.');
  return {color:colors[0].value,size:sizes[0].value};
}
export function identityProposal(value:unknown,productId:string,modelCode:string):{sku:string;barcode:string} {
  const v=value as Record<string,unknown>|null;
  if(!v||v.productId!==productId||v.modelCode!==modelCode||v.policyVersion!==1||v.barcodeKind!=='internal-code128'
    ||typeof v.sku!=='string'||v.sku.length>100||!v.sku.startsWith(modelCode+'-')||typeof v.barcode!=='string'||!/^ZI-[0-9A-F]{32}$/.test(v.barcode))
    throw new Error('Varyant kodu önerisi doğrulanamadı.');
  return {sku:v.sku,barcode:v.barcode};
}
