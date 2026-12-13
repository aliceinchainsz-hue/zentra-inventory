import {asObject,TrendyolError} from './channels/index.js';

type Row=Record<string,unknown>;
type StockItem={barcode:string;quantity:number};
type Choice={kind:'match'}|{kind:'wait'}|{kind:'write';items:StockItem[];provisional:boolean};
const numeric=(value:unknown):number|null=>{
 if(typeof value!=='number'&&(typeof value!=='string'||!/^\d+(?:\.\d+)?$/.test(value)))return null;
 const n=Number(value);return Number.isFinite(n)&&n>=0?n:null;
};
const cents=(value:unknown)=>{const n=numeric(value);if(n===null||n<=0)return null;const c=Math.round(n*100);return Number.isSafeInteger(c)?c:null;};
function quantity(row:Row){const n=numeric(asObject(row.stock).quantity??row.quantity);return n!==null&&Number.isSafeInteger(n)?n:null;}
/** A stale order scan never authorizes a positive absolute write, even if a remote read showed more:
 * another sale can occur after the read. Only the reduced, affected variants are paused at zero. */
export function chooseManagedStock(desired:StockItem[],rows:Row[],ordersFresh:boolean):Choice{
 const targets=new Set(desired.map(item=>item.barcode)),actual=new Map<string,number>();
 for(const row of rows){const b=String(row.barcode);if(!targets.has(b))continue;const q=quantity(row);
  if(q===null||(actual.has(b)&&actual.get(b)!==q))throw new TrendyolError('INVALID_RESPONSE','Çelişkili veya geçersiz dış stok gözlemi.');actual.set(b,q);}
 if(actual.size!==targets.size)throw new TrendyolError('INVALID_RESPONSE','Yeni ürünün dış stok gözlemi eksik; stok yazılmadı.');
 const differences=desired.filter(i=>actual.get(i.barcode)!==i.quantity);if(!differences.length)return{kind:'match'};
 if(ordersFresh)return{kind:'write',items:differences,provisional:false};
 const decreases=differences.filter(i=>i.quantity<actual.get(i.barcode)!).map(i=>({barcode:i.barcode,quantity:0}));
 if(!decreases.length)return{kind:'wait'};
 return{kind:'write',items:decreases,provisional:differences.some(i=>i.quantity!==0)};
}
function urls(value:unknown):string[]|null{
 if(!Array.isArray(value)||!value.length)return null;const values=value.map(v=>typeof v==='string'?v:asObject(v).url);return values.every((v):v is string=>typeof v==='string'&&v.length>0)?values:null;
}
/** Compare the frozen create request, not newly edited local values. Fail closed on missing,
 * duplicate/conflicting or mismatched evidence. Seller/model membership is verified by ownedContents. */
export function verifySubmittedCreate(items:Row[],approved:Row[],inventory:Row[]):boolean{
 if(!items.length||new Set(items.map(x=>x.barcode)).size!==items.length)return false;
 return items.every(item=>{
  if(typeof item.barcode!=='string'||typeof item.title!=='string'||typeof item.description!=='string')return false;
  const matches=approved.filter(r=>Array.isArray(r.variants)&&r.variants.some(v=>asObject(v).barcode===item.barcode));
  const images=urls(item.images),prices=inventory.filter(v=>v.barcode===item.barcode);
  if(!matches.length||new Set(matches.map(r=>r.contentId)).size!==1||!images||!prices.length)return false;
  if(!matches.every(r=>r.title===item.title&&r.description===item.description&&JSON.stringify(urls(r.images))===JSON.stringify(images)))return false;
  const sale=cents(item.salePrice),list=cents(item.listPrice);
  return sale!==null&&list!==null&&prices.every(r=>cents(asObject(r.price).salePrice??r.salePrice)===sale&&cents(asObject(r.price).listPrice??r.listPrice)===list&&quantity(r)===0);
 });
}

