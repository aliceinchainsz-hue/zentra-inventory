const API_URL = process.env.NEXT_PUBLIC_API_URL ?? '/api';
export const imageUrl = (value: string) => value.startsWith('/') ? new URL(value,new URL(API_URL,typeof window==='undefined'?'http://localhost':window.location.origin)).toString() : value;
let csrfToken = '';
export const setCsrf = (token: string) => { csrfToken = token; };
export const csrfHeaders = (): Record<string, string> => csrfToken ? { 'X-CSRF-Token': csrfToken } : {};
export const backupDownloadUrl=(id:string)=>`${API_URL}/backups/${encodeURIComponent(id)}/download`;
export async function uploadRestoreArchive(file:File,id:string,signal?:AbortSignal){
 if(file.size<32||file.size>5*1024**3)throw new Error('ZIP yedeği en fazla 5 GB olmalı.');
 const response=await fetch(`${API_URL}/backups/restore-upload`,{method:'POST',credentials:'include',headers:{...csrfHeaders(),'Content-Type':'application/zip','Idempotency-Key':id,Accept:'application/json'},body:file,signal});
 const value=await response.json().catch(()=>null);if(!response.ok)throw new ApiError(apiErrorMessage(response.status,value,'Yedek yüklemesi tamamlanamadı.'),response.status);if(!value||value.id!==id||value.kind!=='restore')throw new ApiError('Yükleme sonucu doğrulanamadı. İşlem kimliği korunuyor.',0);return value;
}

export async function uploadProductImage(file:File,signal?:AbortSignal):Promise<string>{
 if(!['image/png','image/jpeg'].includes(file.type)||file.size>10*1024*1024||file.size<24)throw new Error('En fazla 10 MB olan PNG veya JPEG görseli seçin.');
 const bitmap=await createImageBitmap(file).catch(()=>{throw new Error('Görsel dosyası açılamadı.');});
 const valid=bitmap.width>0&&bitmap.height>0&&bitmap.width<=12000&&bitmap.height<=12000&&bitmap.width*bitmap.height<=24_000_000;bitmap.close();
 if(!valid)throw new Error('Görsel en fazla 24 megapiksel olmalı.');
 const sha=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await file.arrayBuffer())),v=>v.toString(16).padStart(2,'0')).join('');
 const controller=new AbortController(),abort=()=>controller.abort(),timer=setTimeout(abort,30000);
 if(signal?.aborted)controller.abort();else signal?.addEventListener('abort',abort,{once:true});
 try{
  const response=await fetch(`${API_URL}/media/images`,{method:'POST',headers:{...csrfHeaders(),'Content-Type':file.type,Accept:'application/json'},credentials:'include',body:file,signal:controller.signal});
  const value=await response.json().catch(()=>null);
  if(!response.ok)throw new ApiError(apiErrorMessage(response.status,value,'Görsel kaydedilemedi.'),response.status);
  const extension=file.type==='image/png'?'png':'jpg';
  if(value?.url!==`/images/${sha}.${extension}`||value.sha256!==sha||value.bytes!==file.size||value.contentType!==file.type)throw new Error('Görselin kalıcı kayıt yanıtı doğrulanamadı. Dosyayı yeniden seçebilirsiniz.');
  return value.url;
 }finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);}
}

export class ApiError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status: number, code?: string) { super(message); this.status = status; this.code = code; }
}

export async function api<T>(path: string, options: { method?: string; body?: unknown; idempotencyKey?: string; signal?: AbortSignal; timeoutMs?:number } = {}): Promise<T> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET' && csrfToken) headers['X-CSRF-Token'] = csrfToken;
  if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, Math.min(options.timeoutMs??15000,130000));
  if (options.signal?.aborted) controller.abort();
  else options.signal?.addEventListener('abort', abort, { once: true });
  try {
    const response = await fetch(`${API_URL}${path}`, { method, headers, credentials: 'include', cache: 'no-store', body: options.body === undefined ? undefined : JSON.stringify(options.body), signal: controller.signal });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const message = apiErrorMessage(response.status, data);
      throw new ApiError(message, response.status, data?.code);
    }
    if (!data || typeof data !== 'object') throw new ApiError('Sunucunun yanıtı doğrulanamadı. Aynı işlemi yeniden deneyin; yeni bir işlem başlatmayın.', 0);
    if (method === 'POST' && path === '/products' && !productCreateOutcomeMatches(options.body, data)) throw new ApiError('Ürün oluşturma yanıtı doğrulanamadı. İşlem gerçekleşmiş olabilir; alanları değiştirmeden aynı işlemi yeniden deneyin. Aynı işlem anahtarı korunur.', 0, 'AMBIGUOUS_PRODUCT_CREATE_OUTCOME');
    const inventory = method === 'POST' ? /^\/inventory\/[^/]+\/(adjust|allocate|safety)$/.exec(path) : null;
    if (inventory && !inventoryOutcomeMatches(inventory[1], options.body, data)) throw new ApiError('Stok işleminin yanıtı doğrulanamadı. İşlem gerçekleşmiş olabilir; formu değiştirmeden aynı işlemi yeniden deneyin. Aynı işlem anahtarı korunur.', 0, 'AMBIGUOUS_INVENTORY_OUTCOME');
    if (method === 'POST' && /^\/inventory\/issues\/[^/]+\/resolve$/.test(path) && !issueResolutionOutcomeMatches(options.body, data)) throw new ApiError('Stok sorunu çözümünün yanıtı doğrulanamadı. İşlem gerçekleşmiş olabilir; formu değiştirmeden aynı işlemi yeniden deneyin. Aynı işlem anahtarı korunur.', 0, 'AMBIGUOUS_INVENTORY_OUTCOME');
    return data as T;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (options.signal?.aborted) throw error;
    throw new ApiError(controller.signal.aborted ? 'Yanıt zamanında alınamadı. Sonuç belirsiz olabilir; aynı işlemi yeniden deneyin.' : 'Merkezi sisteme bağlanılamadı. Aynı işlemi yeniden deneyin; sonucu kontrol etmeden farklı bir işlem göndermeyin.', 0);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
  }
}
import { inventoryOutcomeMatches, issueResolutionOutcomeMatches } from './inventory-outcome.ts';
import { productCreateOutcomeMatches } from './product-create-outcome.ts';
import { apiErrorMessage } from './api-errors.ts';
