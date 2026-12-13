import { createHash, randomUUID } from 'node:crypto';
import type {Tx} from './db.js';
import {ConflictException} from '@nestjs/common';
const colors: Record<string,string> = { beyaz:'BYZ', siyah:'SYH', kırmızı:'KRM', mavi:'MAV', yeşil:'YSL', pembe:'PMB', mor:'MOR', bej:'BEJ', lacivert:'LCV' };
const fingerprint=(value:string)=>createHash('sha256').update(value).digest('hex').slice(0,8).toUpperCase();
export function proposeVariantIdentity(modelCode:string,color:string,size:string,nonce=randomUUID()) {
  if(!modelCode.trim()||modelCode.length>40||!color.trim()||color.length>100||!size.trim()||size.length>100
    ||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(nonce))throw new Error('VARIANT_IDENTITY_INPUT');
  const normalizedColor=color.trim().normalize('NFC').toLocaleLowerCase('tr-TR');
  const normalizedSize=size.trim().normalize('NFC').toLocaleUpperCase('tr-TR');
  const colorCode=Object.hasOwn(colors,normalizedColor)?colors[normalizedColor]!:'C'+fingerprint(normalizedColor);
  const sizeCode=/^[A-Z0-9][A-Z0-9._-]{0,11}$/.test(normalizedSize)?normalizedSize:'S'+fingerprint(normalizedSize);
  return {policyVersion:1,modelCode,colorCode,sizeCode,sku:`${modelCode}-${colorCode}-${sizeCode}`,
    barcode:'ZI-'+nonce.replaceAll('-','').toUpperCase(),barcodeKind:'internal-code128' as const};
}
/** Generated only for a new local record, inside its idempotent transaction.
 * A committed replay returns the persisted barcode. This is not a GS1/GTIN registration. */
export async function managedVariantIdentity(c:Tx,modelCode:string,options:Record<string,string>,sku:string,barcode:string){
 const color=Object.entries(options).find(([key])=>['color','renk'].includes(key.toLocaleLowerCase('tr-TR')))?.[1]??'#unselected-color';
 const size=Object.entries(options).find(([key])=>['size','beden'].includes(key.toLocaleLowerCase('tr-TR')))?.[1]??'#unselected-size';
 const supplied=/^ZI-[0-9A-F]{32}$/.test(barcode);
 if(supplied&&(await c.query('SELECT 1 FROM variants WHERE barcode=$1',[barcode])).rowCount)throw new ConflictException('Bu kalıcı barkod başka varyanta ait; kayıt oluşturulmadı. Mevcut sonucu kontrol edin.');
 const generatedSku=managedSku(modelCode,options);if((await c.query('SELECT 1 FROM variants WHERE sku=$1',[generatedSku])).rowCount)throw new ConflictException('Bu model, renk ve beden zaten kayıtlı; mevcut varyantı kontrol edin.');
 let proposal=proposeVariantIdentity(modelCode,color,size);
 for(let retry=0;retry<3&&(await c.query('SELECT 1 FROM variants WHERE barcode=$1',[proposal.barcode])).rowCount;retry++)proposal=proposeVariantIdentity(modelCode,color,size);
 return{sku:generatedSku,barcode:supplied?barcode:proposal.barcode};
}
export function managedSku(modelCode:string,options:Record<string,string>){
 const pick=(aliases:string[])=>Object.entries(options).find(([key])=>aliases.includes(key.trim().toLocaleLowerCase('tr-TR')))?.[1]??'';
 const slug=(value:string)=>value.trim().normalize('NFKD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-zA-Z0-9]+/g,'-').replace(/^-|-$/g,'').toUpperCase();
 return[modelCode.trim(),slug(pick(['color','renk'])),slug(pick(['size','beden']))].filter(Boolean).join('-').slice(0,100);
}
