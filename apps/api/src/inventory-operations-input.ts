import { z } from 'zod';
import { canonicalUuid } from './db.js';
export const MAX_INTEGER = 2_147_483_647;
export const operationUuid = z.string().uuid().transform(canonicalUuid);
const nullableMoney = z.number().int().min(0).max(100000000).nullable();
const nullableBps = z.number().int().min(0).max(10000).nullable();
export const calendarDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
 const parsed = new Date(value + 'T00:00:00.000Z');
 return Number(value.slice(0,4)) > 0 && Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0,10) === value;
}, 'Geçerli bir takvim tarihi gerekli.');
export const detailsFields = z.object({
 location: z.string().trim().max(120), shelf: z.string().trim().max(120),
 criticalQuantity: z.number().int().min(0).max(1000000),
 unitsPerPackage: z.number().int().min(1).max(1000000), packagesPerCarton: z.number().int().min(1).max(1000000),
 supplier: z.string().trim().max(200), purchasedOn: calendarDate.nullable(), unitCostCents: nullableMoney,
 webCommissionBps: nullableBps, trendyolCommissionBps: nullableBps, discountCents: nullableMoney, shippingCents: nullableMoney,
}).strict();
export type DetailsFields = z.infer<typeof detailsFields>;
export const defaultDetails: DetailsFields = {location:'',shelf:'',criticalQuantity:0,unitsPerPackage:1,packagesPerCarton:1,supplier:'',purchasedOn:null,unitCostCents:null,webCommissionBps:null,trendyolCommissionBps:null,discountCents:null,shippingCents:null};
export const metadataInput = detailsFields.extend({version:z.number().int().min(0).max(MAX_INTEGER-1),reason:z.string().trim().min(5).max(500)}).strict().refine(value=>value.unitsPerPackage*value.packagesPerCarton<=MAX_INTEGER,'Bir kolideki toplam adet desteklenen stok sınırını aşamaz.');
export const stockOperationInput = z.object({
 kind:z.enum(['stocktake','receipt_in','damage','loss','sample']),reason:z.string().trim().min(5).max(500),
 lines:z.array(z.object({variantId:operationUuid,quantity:z.number().int().min(0).max(1000000),unit:z.enum(['piece','package','carton']),inventoryVersion:z.number().int().positive().max(MAX_INTEGER-1),variantVersion:z.number().int().positive().max(MAX_INTEGER-1),metadataVersion:z.number().int().min(0).max(MAX_INTEGER-1)}).strict()).min(1).max(100),
}).strict().superRefine((value,ctx)=>{
 const ids=new Set<string>();for(const [index,line] of value.lines.entries()){
  if(ids.has(line.variantId))ctx.addIssue({code:'custom',path:['lines',index,'variantId'],message:'Aynı varyant bir işlemde yalnız bir kez bulunabilir.'});ids.add(line.variantId);
  if(value.kind!=='stocktake'&&line.quantity===0)ctx.addIssue({code:'custom',path:['lines',index,'quantity'],message:'Hareket adedi sıfırdan büyük olmalı.'});
 }
});
export function pieces(quantity:number,unit:'piece'|'package'|'carton',details:Pick<DetailsFields,'unitsPerPackage'|'packagesPerCarton'>):number {
 const value=quantity*(unit==='piece'?1:details.unitsPerPackage)*(unit==='carton'?details.packagesPerCarton:1);
 if(!Number.isSafeInteger(value)||value<0||value>MAX_INTEGER)throw new Error('Paket/koli dönüşümü desteklenen adet sınırını aşıyor.');return value;
}
export function profitEstimate(priceCents:number,details:DetailsFields,channel:'website'|'trendyol') {
 const commissionBps=channel==='website'?details.webCommissionBps:details.trendyolCommissionBps;
 const missing=[['unitCostCents',details.unitCostCents],['commissionBps',commissionBps],['discountCents',details.discountCents],['shippingCents',details.shippingCents]].filter(([,value])=>value===null).map(([name])=>name as string);
 if(missing.length)return {state:'incomplete' as const,missing,estimateCents:null};
 const commissionCents=Math.round(priceCents*commissionBps!/10000);
 return {state:'estimated' as const,missing,estimateCents:priceCents-details.unitCostCents!-commissionCents-details.discountCents!-details.shippingCents!,commissionCents,priceCents,currency:'TRY',excludesTaxAndOtherExpenses:true};
}
export const inspectionInput=z.object({saleId:operationUuid,variantId:operationUuid,externalLineId:operationUuid.nullable().default(null),quantity:z.number().int().min(1).max(1000000),disposition:z.enum(['restock','quarantine']),physicalReceived:z.literal(true),inspected:z.literal(true),reason:z.string().trim().min(5).max(500)}).strict();
export const releaseInspectionInput=z.object({quantity:z.number().int().min(1).max(1000000),physicalReceived:z.literal(true),inspected:z.literal(true),reason:z.string().trim().min(5).max(500)}).strict();
export const pickingInput=z.object({barcode:z.string().min(1).max(40),quantity:z.number().int().min(1).max(1000000),reviewToken:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
export const manualSaleInput=z.object({source:z.literal('whatsapp'),reason:z.string().trim().min(5).max(500),lines:z.array(z.object({variantId:operationUuid,quantity:z.number().int().min(1).max(1000000),inventoryVersion:z.number().int().positive().max(MAX_INTEGER-1),variantVersion:z.number().int().positive().max(MAX_INTEGER-1),unitPriceCents:z.number().int().positive().max(100000000),reviewToken:z.string().regex(/^[a-f0-9]{64}$/)}).strict()).min(1).max(100)}).strict().superRefine((value,ctx)=>{if(new Set(value.lines.map(line=>line.variantId)).size!==value.lines.length)ctx.addIssue({code:'custom',path:['lines'],message:'Aynı varyant bir satışta yalnız bir kez bulunabilir.'});});

export type CsvError={row:number;column:string;message:string};
export const IMPORT_COLUMNS=['modelCode','name','brand','category','sku','barcode','color','size','webPrice','webListPrice','trendyolPrice','trendyolListPrice','stock','vatRate','origin','description','images'] as const;
export const requiredImportColumns=['modelCode','name','brand','category','sku','barcode','webPrice','stock'] as const;
export function parseCsv(value:string):{rows:Record<string,string>[];errors:CsvError[]} {
 const errors:CsvError[]=[];if(Buffer.byteLength(value,'utf8')>2*1024*1024)return {rows:[],errors:[{row:0,column:'file',message:'CSV en fazla 2 MB olabilir.'}]};
 const text=value.replace(/^\uFEFF/,'');if(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text))return {rows:[],errors:[{row:0,column:'file',message:'CSV desteklenmeyen kontrol karakteri içeriyor.'}]};
 const delimiter=text.split(/\r?\n/,1)[0].includes(';')?';':',';
 const records:string[][]=[];let record:string[]=[],field='',quoted=false,afterQuote=false;
 for(let index=0;index<text.length;index++){
  const ch=text[index];
  if(quoted){if(ch==='"'){if(text[index+1]==='"'){field+='"';index++;}else{quoted=false;afterQuote=true;}}else field+=ch;continue;}
  if(ch==='"'&&field==='') {quoted=true;continue;}
  if(ch===delimiter){record.push(field);field='';afterQuote=false;continue;}
  if(ch==='\n'||ch==='\r'){if(ch==='\r'&&text[index+1]==='\n')index++;record.push(field);if(record.some(v=>v!==''))records.push(record);record=[];field='';afterQuote=false;continue;}
  if(afterQuote||ch==='"')return {rows:[],errors:[{row:records.length+1,column:'file',message:'CSV tırnak veya ayırıcı yapısı geçersiz.'}]};
  field+=ch;
 }
 if(quoted)return {rows:[],errors:[{row:records.length+1,column:'file',message:'CSV tırnağı kapanmamış.'}]};
 record.push(field);if(record.some(v=>v!==''))records.push(record);
 if(records.length<2)return {rows:[],errors:[{row:1,column:'file',message:'Başlık ve en az bir ürün satırı gerekli.'}]};
 if(records.length>501)return {rows:[],errors:[{row:0,column:'file',message:'Tek içe aktarım en fazla 500 varyant satırı içerebilir.'}]};
 const headers=records.shift()!.map(h=>h.trim());
 if(headers.length>64||headers.some(name=>name.length>200))return {rows:[],errors:[{row:1,column:'file',message:'CSV başlığı en fazla 64 kısa sütun içerebilir.'}]};
 for(const name of requiredImportColumns)if(!headers.includes(name))errors.push({row:1,column:name,message:'Zorunlu sütun eksik.'});
 for(const name of headers)if(!IMPORT_COLUMNS.includes(name as typeof IMPORT_COLUMNS[number]))errors.push({row:1,column:name,message:'Bilinmeyen sütun.'});
 if(new Set(headers).size!==headers.length)errors.push({row:1,column:'file',message:'Tekrarlanan sütun adı var.'});
 const rows=records.map((values,index)=>{if(values.length!==headers.length)errors.push({row:index+2,column:'file',message:'Sütun sayısı başlıkla uyuşmuyor.'});if(values.some(value=>value.length>32768))errors.push({row:index+2,column:'file',message:'Bir CSV hücresi en fazla 32.768 karakter olabilir.'});return Object.fromEntries(headers.map((name,i)=>[name,values[i]??'']));});
 return {rows,errors};
}
export function csvCell(value:unknown):string {let text=value===null||value===undefined?'':String(value);if(/^[\s]*[=+\-@\t\r\n]/.test(text))text="'"+text;return '"'+text.replaceAll('"','""')+'"';}
export function csvDocument(headers:readonly string[],rows:unknown[][]):string{return '\uFEFF'+[headers.map(csvCell).join(','),...rows.map(row=>row.map(csvCell).join(','))].join('\r\n')+'\r\n';}
export function importMoney(value:string,required=true):number|undefined {
 if(!value.trim()&&!required)return undefined;
 if(!/^\d+(?:[.,]\d{1,2})?$/.test(value.trim()))throw new Error('En fazla iki ondalık basamaklı pozitif fiyat gerekli.');
 const [whole,fraction='']=value.trim().replace(',','.').split('.');const cents=Number(whole)*100+Number(fraction.padEnd(2,'0'));
 if(!Number.isSafeInteger(cents)||cents<1||cents>100000000)throw new Error('Fiyat desteklenen aralıkta olmalı.');return cents;
}
