export type OperationsKind='metadata'|'movement'|'inspection'|'release'|'picking'|'import'|'manual-sale';
export type ImportExpectation={rows:number;stockChanged:boolean;products:Array<{modelCode:string;variantCount:number}>};
export type FrozenOperation={version:1;scope:string;actorId:string;operation:OperationsKind;target:string;path:string;method:'POST'|'PATCH';idempotencyKey:string;requestHash:string;body:Record<string,unknown>;createdAt:string;importExpectation?:ImportExpectation};
type Store=Pick<Storage,'getItem'|'setItem'|'removeItem'>;
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export const operationsJournalKey=(scope:string)=>{if(!scope||scope.length>4000)throw new Error('İşlem oturumu doğrulanamadı.');return 'zentra:inventory-operations:v1:'+encodeURIComponent(scope);};
export function expectedOperationPath(operation:OperationsKind,target:string):string{
 if(['movement','import','manual-sale'].includes(operation)){if(target!=='batch')throw new Error('İşlem hedefi geçersiz.');return operation==='movement'?'/inventory/operations/stock':operation==='manual-sale'?'/inventory/operations/manual-sales':'/inventory/operations/import/commit';}
 if(!uuid.test(target))throw new Error('İşlem hedefi geçersiz.');
 if(operation==='metadata')return `/inventory/operations/variants/${target}/details`;
 if(operation==='inspection')return '/inventory/operations/returns';
 if(operation==='release')return `/inventory/operations/returns/${target}/release`;
 if(operation==='picking')return `/inventory/operations/orders/${target}/scan`;
 throw new Error('İşlem türü geçersiz.');
}
export function readFrozenOperation(scope:string,storage:Store,actorId?:string):FrozenOperation|null{
 const text=storage.getItem(operationsJournalKey(scope));if(text===null)return null;
 if(text.length>2_200_000)throw new Error('Kurtarma kaydı boyutu doğrulanamadı.');
 let value:FrozenOperation;try{value=JSON.parse(text) as FrozenOperation;}catch{throw new Error('Kurtarma kaydı okunamadı; kayıt silinmedi.');}
 if(!value||value.version!==1||value.scope!==scope||!uuid.test(value.actorId)||actorId!==undefined&&value.actorId!==actorId||!uuid.test(value.idempotencyKey)||!/^[a-f0-9]{64}$/.test(value.requestHash)||!value.body||typeof value.body!=='object'||Array.isArray(value.body)||typeof value.createdAt!=='string'||!Number.isFinite(Date.parse(value.createdAt))||value.path!==expectedOperationPath(value.operation,value.target)||value.method!==(value.operation==='metadata'?'PATCH':'POST')||value.operation==='inspection'&&value.body.saleId!==value.target)throw new Error('Kurtarma kaydı doğrulanamadı; kayıt silinmedi.');
 if(value.operation==='import'&&!validImportExpectation(value.importExpectation))throw new Error('İçe aktarım inceleme kaydı doğrulanamadı; kayıt silinmedi.');
 return value;
}
export function claimFrozenOperation(value:FrozenOperation,storage:Store){
 const prior=readFrozenOperation(value.scope,storage);if(prior&&(prior.idempotencyKey!==value.idempotencyKey||JSON.stringify(prior)!==JSON.stringify(value)))throw new Error('Önce bekleyen işlemin sonucunu kontrol edin; işlem gövdesi değiştirilemez.');
 const text=JSON.stringify(value),key=operationsJournalKey(value.scope);storage.setItem(key,text);
 if(storage.getItem(key)!==text)throw new Error('İşlem kurtarma kaydı doğrulanamadı. İstek gönderilmedi.');
 return readFrozenOperation(value.scope,storage)!;
}
export function completeFrozenOperation(value:FrozenOperation,storage:Store){const prior=readFrozenOperation(value.scope,storage);if(!prior||prior.idempotencyKey!==value.idempotencyKey||prior.requestHash!==value.requestHash)throw new Error('İşlem kurtarma kaydı değişti. Sonucu yeniden kontrol edin.');storage.removeItem(operationsJournalKey(value.scope));if(storage.getItem(operationsJournalKey(value.scope))!==null)throw new Error('Tamamlanan işlem kurtarma kaydı kapatılamadı.');}
export async function operationRequestHash(body:unknown){const canonical=(value:unknown):unknown=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,v])=>[key,canonical(v)])):value;return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(canonical(body))))),v=>v.toString(16).padStart(2,'0')).join('');}
function validImportExpectation(value:unknown):value is ImportExpectation{if(!value||typeof value!=='object')return false;const expected=value as ImportExpectation;return Number.isInteger(expected.rows)&&expected.rows>=1&&expected.rows<=500&&typeof expected.stockChanged==='boolean'&&Array.isArray(expected.products)&&expected.products.length>=1&&expected.products.length<=100&&expected.products.every(p=>p&&typeof p.modelCode==='string'&&p.modelCode.length>=1&&p.modelCode.length<=40&&Number.isInteger(p.variantCount)&&p.variantCount>=1&&p.variantCount<=200)&&new Set(expected.products.map(p=>p.modelCode)).size===expected.products.length&&expected.products.reduce((n,p)=>n+p.variantCount,0)===expected.rows;}
export function operationReceiptMatches(value:unknown,pending:FrozenOperation):value is Record<string,unknown>{
 if(!value||typeof value!=='object')return false;const receipt=value as Record<string,unknown>;
 const envelope=receipt.ok===true&&receipt.operation===pending.operation&&receipt.target===pending.target&&receipt.idempotencyKey===pending.idempotencyKey&&receipt.requestHash===pending.requestHash&&receipt.actorId===pending.actorId&&receipt.providerContacted===false;
 if(!envelope)return false;
 if(pending.operation==='import'){
  const expected=pending.importExpectation;if(!validImportExpectation(expected)||receipt.rows!==expected.rows||receipt.externalPublication!==false||receipt.stockChanged!==expected.stockChanged||!Array.isArray(receipt.created)||receipt.created.length!==expected.products.length)return false;
  const created=receipt.created as Array<Record<string,unknown>>;if(created.some(product=>!product||typeof product.id!=='string'||!uuid.test(product.id))||new Set(created.map(p=>p.id)).size!==created.length||new Set(created.map(p=>p.modelCode)).size!==created.length)return false;
  return expected.products.every(product=>created.some(item=>item.modelCode===product.modelCode&&item.variants===product.variantCount));
 }
 if(pending.operation==='manual-sale'){
  if(receipt.source!=='whatsapp'||receipt.status!=='confirmed'||receipt.paymentRecorded!==false||receipt.stockChanged!==true||typeof receipt.saleId!=='string'||!uuid.test(receipt.saleId)||!Array.isArray(receipt.lines)||!Array.isArray(pending.body.lines)||receipt.lines.length!==pending.body.lines.length)return false;
  let total=0;
  for(const raw of pending.body.lines){if(!raw||typeof raw!=='object')return false;const input=raw as Record<string,unknown>,line=receipt.lines.find(value=>value&&typeof value==='object'&&(value as Record<string,unknown>).variantId===input.variantId) as Record<string,unknown>|undefined;
   if(!line||line.quantity!==input.quantity||line.unitPriceCents!==input.unitPriceCents||!Number.isSafeInteger(line.balanceBefore)||!Number.isSafeInteger(line.balanceAfter)||typeof input.quantity!=='number'||typeof input.unitPriceCents!=='number'||typeof input.inventoryVersion!=='number'||line.balanceAfter!==(line.balanceBefore as number)-input.quantity||line.inventoryVersion!==input.inventoryVersion+1||typeof line.reconciliationJobId!=='string'||!uuid.test(line.reconciliationJobId))return false;
   total+=input.quantity*input.unitPriceCents;
  }
  return Number.isSafeInteger(total)&&receipt.totalCents===total&&receipt.currency==='TRY';
 }
 return true;
}
