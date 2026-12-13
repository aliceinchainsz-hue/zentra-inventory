// Only operation metadata is stored. Form fields, file bytes and credentials stay out of storage.
export type LocalPending={key:string;signature:string};
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
function storageKey(kind:'product'|'prices'|'sale-operations',actor:string,target:string){
 if(!uuid.test(actor)||(target!=='catalog'&&!uuid.test(target)))throw new Error('İşlem kapsamı doğrulanamadı.');
 return `zentra.local.pending.v1:${kind}:${actor.toLowerCase()}:${target.toLowerCase()}`;
}
export function readLocalPending(kind:'product'|'prices'|'sale-operations',actor:string,target='catalog'):LocalPending|null{
 let raw:string|null;try{raw=sessionStorage.getItem(storageKey(kind,actor,target));}catch{throw new Error('Korunan işlem kaydı okunamadı. Yeni işlem gönderilmedi.');}if(!raw)return null;
 let p:unknown;try{p=JSON.parse(raw);}catch{throw new Error('Korunan işlem kaydı bozuk. Yeni işlem gönderilmedi.');}
 if(!p||typeof p!=='object'||Array.isArray(p)||Object.keys(p).sort().join(',')!=='key,signature'||!('key'in p)||typeof p.key!=='string'||!uuid.test(p.key)||!('signature'in p)||typeof p.signature!=='string'||!/^[a-f0-9]{64}$/.test(p.signature))throw new Error('Korunan işlem kaydı okunamadı. Yeni işlem gönderilmedi.');
 return p as LocalPending;
}
export async function localSignature(kind:'product'|'prices'|'sale-operations',actor:string,target:string,intent:unknown){
 const canonical=(v:unknown):unknown=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b)).map(([k,x])=>[k,canonical(x)])):v;
 const bytes=new TextEncoder().encode(JSON.stringify((kind==='product'||kind==='sale-operations')?canonical(intent):[kind,actor.toLowerCase(),target.toLowerCase(),canonical(intent)]));
 return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),v=>v.toString(16).padStart(2,'0')).join('');
}
export function claimLocalPending(kind:'product'|'prices'|'sale-operations',actor:string,target:string,signature:string){
 const current=readLocalPending(kind,actor,target);
 if(current&&current.signature!==signature)throw new Error('Korunan işlem farklı bilgilere ait. Önce kaydedilmiş sonucu kontrol edin; özgün bilgilerle aynı işlemi yeniden deneyebilirsiniz.');
 const value=current??{key:crypto.randomUUID(),signature};
 try{sessionStorage.setItem(storageKey(kind,actor,target),JSON.stringify(value));}catch{throw new Error('İşlem anahtarı tarayıcıda saklanamadı; istek gönderilmedi.');}
 return value;
}
export function completeLocalPending(kind:'product'|'prices'|'sale-operations',actor:string,target:string,pending:LocalPending){
 const current=readLocalPending(kind,actor,target);
 if(!current||current.key!==pending.key||current.signature!==pending.signature)throw new Error('İşlem kaydının sahipliği değişti; kayıt korunuyor.');
 sessionStorage.removeItem(storageKey(kind,actor,target));
}
