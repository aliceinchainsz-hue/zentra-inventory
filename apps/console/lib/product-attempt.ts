import type {LocalPending} from './local-operation.ts';
import {validProductDraft,type ProductDraft} from './product-draft.ts';
export type StoredProductAttempt={format:'zentra-product-attempt-v1';companyId:string;actorId:string;createdAt:string;pending:LocalPending;draft:ProductDraft};
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v);
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
export function productAttemptKey(companyId:string,actorId:string){if(!uuid(companyId)||!uuid(actorId))throw new Error('Gönderilen ürünün firma veya kullanıcı kapsamı doğrulanamadı.');return `zentra.product.attempt.v1:${companyId.toLowerCase()}:${actorId.toLowerCase()}`;}
export function readStoredProductAttempt(companyId:string,actorId:string,storage:Storage=localStorage):StoredProductAttempt|null{
 const raw=storage.getItem(productAttemptKey(companyId,actorId));if(!raw)return null;if(raw.length>400000)throw new Error('Korunan özgün ürün isteği boyut sınırını aşıyor.');let value:unknown;try{value=JSON.parse(raw);}catch{throw new Error('Korunan özgün ürün isteği okunamadı.');}
 if(!record(value)||Object.keys(value).sort().join(',')!=='actorId,companyId,createdAt,draft,format,pending'||value.format!=='zentra-product-attempt-v1'||value.companyId!==companyId.toLowerCase()||value.actorId!==actorId.toLowerCase()||typeof value.createdAt!=='string'||!Number.isFinite(Date.parse(value.createdAt))||!record(value.pending)||Object.keys(value.pending).sort().join(',')!=='key,signature'||!uuid(value.pending.key)||typeof value.pending.signature!=='string'||!/^[a-f0-9]{64}$/.test(value.pending.signature)||!validProductDraft(value.draft))throw new Error('Korunan özgün ürün isteğinin alanları doğrulanamadı.');return value as StoredProductAttempt;
}
export function holdStoredProductAttempt(companyId:string,actorId:string,pending:LocalPending,draft:ProductDraft,storage:Storage=localStorage){
 const old=readStoredProductAttempt(companyId,actorId,storage);if(old){if(old.pending.key!==pending.key||old.pending.signature!==pending.signature)throw new Error('Önce korunan özgün ürün işleminin sonucunu kontrol edin.');return old;}
 if(!validProductDraft(draft)||!uuid(pending.key)||!/^[a-f0-9]{64}$/.test(pending.signature))throw new Error('Özgün ürün isteği saklanmadan gönderim yapılamaz.');
 const value:StoredProductAttempt={format:'zentra-product-attempt-v1',companyId:companyId.toLowerCase(),actorId:actorId.toLowerCase(),createdAt:new Date().toISOString(),pending,draft};
 const serialized=JSON.stringify(value);
 if(serialized.length>400000)throw new Error('Özgün ürün isteği boyut sınırını aşıyor; istek gönderilmedi.');
 try{storage.setItem(productAttemptKey(companyId,actorId),serialized);}catch{throw new Error('Özgün ürün isteği bu bilgisayarda korunamadı; istek gönderilmedi.');}return value;
}
export function restoreProductPending(attempt:StoredProductAttempt,session:Storage=sessionStorage){
 const key=`zentra.local.pending.v1:product:${attempt.actorId}:catalog`,raw=session.getItem(key);
 if(raw!==null){let value:unknown;try{value=JSON.parse(raw);}catch{throw new Error('Korunan ürün işlem anahtarı okunamadı.');}if(!record(value)||Object.keys(value).sort().join(',')!=='key,signature'||value.key!==attempt.pending.key||value.signature!==attempt.pending.signature)throw new Error('Bu penceredeki ürün işlemi başka bir özgün isteğe ait. İki işlem de korunuyor.');}
 session.setItem(key,JSON.stringify(attempt.pending));return attempt.pending;
}
export function completeStoredProductAttempt(companyId:string,actorId:string,pending:LocalPending,storage:Storage=localStorage){const old=readStoredProductAttempt(companyId,actorId,storage);if(!old)return;if(old.pending.key!==pending.key||old.pending.signature!==pending.signature)throw new Error('Özgün ürün işlem kaydının sahipliği değişti.');storage.removeItem(productAttemptKey(companyId,actorId));}
