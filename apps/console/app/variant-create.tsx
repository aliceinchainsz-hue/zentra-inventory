'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError } from '../lib/api';
import type { Product } from '../lib/domain';
import { completeOperation, operationKey, operationSignature } from '../lib/mutation-journal';
import { buildVariantBody, validVariantCreation, type VariantBody, type VariantDraft } from '../lib/variant-draft';
import { identityOptions, identityProposal } from '../lib/variant-identity';
import { newVariantIdentity } from '../lib/product-draft';

type Attempt = { body: VariantBody; signature: string; key: string };
export function managedVariantDraft(draft:VariantDraft,modelCode:string):VariantDraft {
  const pick=(aliases:string[])=>draft.options.find(item=>aliases.includes(item.key.trim().toLocaleLowerCase('tr-TR')))?.value??'';
  const proposed=newVariantIdentity(modelCode,pick(['color','renk']),pick(['size','beden']));
  return {...draft,sku:proposed.sku,barcode:/^ZI-[A-F0-9]{32}$/.test(draft.barcode)?draft.barcode:proposed.barcode};
}
const draftKey=(actorId:string,productId:string)=>`zentra.managed-variant-draft.v1:${actorId.toLowerCase()}:${productId.toLowerCase()}`;
function readManagedDraft(actorId:string,productId:string):VariantDraft|null {
  const raw=sessionStorage.getItem(draftKey(actorId,productId));if(raw===null)return null;
  if(raw.length>50000)throw new Error('Saklanan varyant taslağı boyut sınırını aşıyor.');
  const value=JSON.parse(raw) as VariantDraft;
  if(!value||typeof value!=='object'||!Array.isArray(value.options)||value.options.length>100||value.options.some(option=>!option||typeof option.key!=='string'||option.key.length>40||typeof option.value!=='string'||option.value.length>100)||['sku','barcode','price','listPrice','vat','origin'].some(key=>typeof value[key as Exclude<keyof VariantDraft,'options'>]!=='string')||value.sku.length>100||!/^ZI-[A-F0-9]{32}$/.test(value.barcode)||value.price.length>24||value.listPrice.length>24||value.vat.length>2||value.origin.length>2)throw new Error('Saklanan varyant taslağı doğrulanamadı; yeni işlem gönderilmedi.');
  return value;
}
export function VariantCreateDialog({ product, actorId, isCurrent, onClose, onCreated, onSessionExpired }: {
  product: Product; actorId: string; isCurrent: () => boolean; onClose: () => void; onCreated: () => Promise<void>; onSessionExpired: () => void;
}) {
  const [draft, setDraft] = useState<VariantDraft>(() => {
    const keys = [...new Set(product.variants.flatMap(variant => Object.keys(variant.options)))];
    const value={ sku: '', barcode: '', price: '', listPrice: '', vat: '10', origin: 'TR', options: (keys.length ? keys : ['size', 'color']).map(key => ({ key, value: '' })) };
    return product.managedNewProduct?managedVariantDraft(value,product.modelCode):value;
  });
  const initialRaw = useRef(JSON.stringify(draft));
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [reviewRequired, setReviewRequired] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [draftReady,setDraftReady]=useState(!product.managedNewProduct),restored=useRef(false),draftUnavailable=useRef(false);
  const dialog = useRef<HTMLDialogElement>(null), inFlight = useRef(false), mounted = useRef(false);
  useEffect(() => { mounted.current = true; const element = dialog.current; element?.showModal(); return () => { mounted.current = false; element?.close(); }; }, []);
  const current = () => mounted.current && isCurrent();
  const disabled = sending || !!attempt || !draftReady;
  useEffect(()=>{
    if(!product.managedNewProduct)return;
    try{const saved=readManagedDraft(actorId,product.id);if(saved){setDraft(managedVariantDraft(saved,product.modelCode));restored.current=true;}setDraftReady(true);}
    catch{draftUnavailable.current=true;setError('Varyant taslağı bu tarayıcıda açılamadı. Önce mevcut ürün varyantlarını kontrol edin; bu pencereden yeni kayıt gönderilmedi.');}
  },[actorId,product.id,product.managedNewProduct,product.modelCode]);
  useEffect(()=>{
    if(!product.managedNewProduct||!draftReady||draftUnavailable.current)return;
    try{sessionStorage.setItem(draftKey(actorId,product.id),JSON.stringify(draft));}
    catch{draftUnavailable.current=true;setDraftReady(false);setError('Otomatik barkodlu taslak saklanamadı. Bilgiler bu pencerede korunuyor; yeni kayıt gönderilmedi.');}
  },[draft,actorId,product.id,product.managedNewProduct,draftReady]);
  function forgetDraft(){if(product.managedNewProduct){try{sessionStorage.removeItem(draftKey(actorId,product.id));}catch{setError('Kaydedilmiş varyant taslağı tarayıcıdan kaldırılamadı. Yeni varyant açmadan önce mevcut ürünü kontrol edin.');}}}
  function close() {
    if (!current() || sending || attempt || inFlight.current) return;
    if (JSON.stringify(draft) !== initialRaw.current && !window.confirm('Kaydedilmemiş varyant bilgileri var. Girilen bilgilerden vazgeçip pencereyi kapatmak istiyor musunuz?')) return;
    if (current() && !sending && !attempt && !inFlight.current) { forgetDraft();onClose(); }
  }
  function field(key: Exclude<keyof VariantDraft, 'options'>, value: string) { setDraft(current => ({ ...current, [key]: value })); }
  function options(next:VariantDraft['options']){setDraft(old=>{const updated={...old,options:next};return product.managedNewProduct?managedVariantDraft(updated,product.modelCode):updated;});}
  function option(index: number, key: 'key' | 'value', value: string) { options(draft.options.map((item, position) => position === index ? { ...item, [key]: value } : item)); }

  async function submit(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (!current() || inFlight.current || reviewRequired || !draftReady) return;
    inFlight.current = true; setSending(true); setError('');
    let request = attempt, confirmed = false;
    try {
      if (!request) {
        const body = buildVariantBody(draft, product.version);
        const signature = await operationSignature(actorId, 'POST', `/products/${product.id}/variants`, body);
        if (!current()) return;
        request = { body, signature, key: operationKey(signature, true) };
        setAttempt(request);
      }
      if (!current()) return;
      const response = await api<unknown>(`/products/${product.id}/variants`, { method: 'POST', body: request.body, idempotencyKey: request.key });
      if (!current()) return;
      if (!validVariantCreation(response, product.id, request.body)) throw new ApiError('Varyant işleminin yanıtı doğrulanamadı. Aynı işlemi yeniden deneyin.', 0);
      try { completeOperation(request.signature, true); } catch { /* A retained key still replays the confirmed creation. */ }
      forgetDraft();setAttempt(null); confirmed = true;
    } catch (failure) {
      if (!current()) return;
      // A 409 body may hide an idempotency conflict; retain the original key and intent.
      if (failure instanceof ApiError && failure.code === 'IDEMPOTENCY_CONFLICT') {
        if (request) setAttempt(request);
        setReviewRequired(true); setError('Bu işlem anahtarı farklı varyant bilgilerine bağlı. Ürünü ve denetim kaydını kontrol edin; anahtar korunuyor ve bu pencerede yeni işlem başlatılamaz.');
      } else if (failure instanceof ApiError && failure.status >= 400 && failure.status < 500 && ![408, 409, 429].includes(failure.status)) {
        if (request) { try { completeOperation(request.signature, true); } catch { /* No creation was accepted; retaining the old key is safe. */ } }
        setAttempt(null); setError(failure.message);
        if (failure.status === 401) onSessionExpired();
      } else {
        if (request) setAttempt(request);
        setError(failure instanceof Error ? failure.message : 'Varyant işleminin sonucu doğrulanamadı.');
      }
    } finally { inFlight.current = false; if (current()) setSending(false); }
    if (confirmed && current()) await onCreated();
  }
  async function proposeIdentity() {
    if(!current()||inFlight.current||attempt||draft.sku||draft.barcode)return;
    inFlight.current=true;setSending(true);setError('');
    try {
      const options=identityOptions(draft.options);
      const reply=await api<unknown>(`/products/${product.id}/variant-identity?${new URLSearchParams(options)}`);
      if(!current())return;
      const proposed=identityProposal(reply,product.id,product.modelCode);
      setDraft(old=>old.sku||old.barcode?old:{...old,...proposed});
    }catch(error){if(current()){setError(error instanceof Error?error.message:'Kod önerisi okunamadı.');if(error instanceof ApiError&&error.status===401)onSessionExpired();}}
    finally{inFlight.current=false;if(current())setSending(false);}
  }

  if (!isCurrent()) return null;
  return <dialog className="modal" ref={dialog} aria-labelledby="variant-add-title" onCancel={event => { event.preventDefault(); close(); }}>
    <div className="modal-top"><div><p className="eyebrow">ZENTRA INVENTORY</p><h2 id="variant-add-title">Mevcut ürüne varyant ekle</h2><p className="muted">{product.name} · {product.modelCode}</p></div><button className="icon-button" aria-label="Pencereyi kapat" disabled={sending||!!attempt} onClick={close}>×</button></div>
    <form onSubmit={event => void submit(event)}><div className="modal-content stack">
      {!product.managedNewProduct&&<button type="button" className="button secondary" disabled={disabled||!!draft.sku||!!draft.barcode} onClick={()=>void proposeIdentity()}>Renk ve beden için kod öner</button>}
      <p className="muted small">{product.managedNewProduct?'Barkod Inventory tarafından otomatik oluşturulur; kaydetme ve kanal aktarımında aynı kalır. Model kodu korunur. Bu iç barkod GS1 GTIN/EAN tescili değildir.':'Model kodu korunur. Önerilen iç barkod GS1 GTIN/EAN değildir. Mevcut SKU ve barkodunuz değiştirilmez.'}</p>
      <div className="info-note">{product.managedNewProduct?'Yeni varyant sıfır stokla oluşturulur. Gerçek adedi stok girişinden belirtin. Seçili kanallara otomatik aktarım için bu varyantın kategori ve zorunlu özellik eşlemesi tamamlanmalıdır; eksik kayıt yayında gösterilmez.':'Yeni varyant sıfır stokla oluşturulur. Stok girişini yönetici mevcut stok düzeltmesi üzerinden yapar. Trendyol eşlemesi ve yayın talebi ayrıca yönetilir.'}</div>
      <fieldset className="variant-fieldset" disabled={disabled}><legend>Yeni varyant</legend><div className="form-grid">
        <label className="field"><span>{product.managedNewProduct?'SKU (otomatik)':'SKU *'}</span><input readOnly={product.managedNewProduct} value={draft.sku} onChange={event => field('sku', event.target.value)} required maxLength={100} autoFocus/></label>
        <label className="field"><span>{product.managedNewProduct?'Barkod (otomatik)':'Barkod *'}</span><input readOnly={product.managedNewProduct} value={draft.barcode} onChange={event => field('barcode', event.target.value)} required maxLength={40} autoComplete="off"/></label>
        <label className="field"><span>Satış fiyatı (₺) *</span><input value={draft.price} onChange={event => field('price', event.target.value)} required inputMode="decimal"/></label>
        <label className="field"><span>Liste fiyatı (₺)</span><input value={draft.listPrice} onChange={event => field('listPrice', event.target.value)} inputMode="decimal"/></label>
        <label className="field"><span>KDV (%) *</span><select value={draft.vat} onChange={event => field('vat', event.target.value)}>{[0, 1, 10, 20].map(value => <option key={value} value={value}>{value}</option>)}</select></label>
        <label className="field"><span>Menşei *</span><input value={draft.origin} onChange={event => field('origin', event.target.value)} required minLength={2} maxLength={2}/></label>
      </div><div className="section-heading"><h3>Seçenekler</h3><button type="button" className="text-button" onClick={() => options([...draft.options,{key:'',value:''}])}>Seçenek alanı ekle</button></div>
      <p className="muted small">Seçenek adları mevcut katalogdan alınır. Beden, renk veya diğer alanları aynı adla kullanın; boş bir satırı kaldırabilirsiniz.</p>
      {draft.options.map((item, index) => <div className="form-grid" key={index}><label className="field"><span>Seçenek adı {index + 1}</span><input value={item.key} onChange={event => option(index, 'key', event.target.value)} maxLength={40}/></label><label className="field"><span>Seçenek değeri {index + 1}</span><input value={item.value} onChange={event => option(index, 'value', event.target.value)} maxLength={100}/></label><button type="button" className="text-button danger-text" aria-label={`${index + 1}. seçenek alanını kaldır`} onClick={() => options(draft.options.filter((_,position)=>position!==index))}>Alanı kaldır</button></div>)}
      </fieldset>
      {error && <div className="notice error" role="alert">{error}</div>}
      <p className="muted small">{product.managedNewProduct?'Yanıt kaybolursa aynı işlemi yeniden deneyin. Taslak bu sekmede ürün ve kullanıcıya bağlı olarak korunur; F5 sonrasında aynı barkod ve bilgiler geri gelir. Otomatik gönderim yapılmaz. Kapatıp vazgeçmek taslağı kaldırır.':'Yanıt kaybolursa aynı işlemi yeniden deneyin. F5 sonrasında aynı SKU, barkod, seçenek, fiyat, KDV ve menşei bilgilerini yeniden girerek aynı anahtarla devam edebilirsiniz; form bilgileri tarayıcıya kaydedilmez.'}</p>{product.managedNewProduct&&restored.current&&<p role="status">Saklanan varyant taslağı açıldı. Göndermeden önce bilgileri ve mevcut ürün varyantlarını kontrol edin.</p>}
      {attempt && <div className="info-note" role="status">{reviewRequired ? 'İşlem anahtarı inceleme için korunuyor.' : 'Sonuç doğrulanana kadar bu varyant bilgileri korunuyor ve düzenleme kapalı.'}</div>}
    </div><div className="modal-footer"><button type="button" className="button secondary" disabled={sending||!!attempt} onClick={close}>Vazgeç</button><button className="button primary" disabled={sending || reviewRequired || !draftReady}>{sending ? 'Kaydediliyor…' : attempt ? 'Aynı varyant işlemini yeniden dene' : 'Varyantı oluştur'}</button></div></form>
  </dialog>;
}
