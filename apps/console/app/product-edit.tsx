'use client';

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { api, ApiError, uploadProductImage } from '../lib/api';
import { ProductEditPhotos } from './product-edit-photos';
import type { Product } from '../lib/domain';
import { buildProductEditIntent, canonicalProductEditId, parseProductEditIntent, productEditBody, productEditPath, productEditScope, productEditSignature, readProductEditAttempt, readProductEditResult, readProductEditReview, type ProductEditDraft, type ProductEditIntent, type ProductEditResult, type ProductEditReview } from '../lib/product-edit-contract';
import { claimProductEditPending, completeProductEditPending, holdProductEditPending, listProductEditPending, readProductEditPending, type ProductEditPending } from '../lib/product-edit-journal';
import './product-edit.css';

export type ProductEditRecoveryTarget = { kind: 'product-edit-recovery'; productId: string };
const ownerKeys = new WeakMap<object, number>();
let ownerSequence = 0;
/** React mount identity only; this never allocates an operation key. */
export function productEditOwnerKey(owner: object) {
  let key = ownerKeys.get(owner);
  if (key === undefined) { key = ++ownerSequence; ownerKeys.set(owner, key); }
  return key;
}
const emptyDraft = (): ProductEditDraft => ({ name: '', description: '', brand: '', category: '', images: '' });
const samePending = (left: ProductEditPending | null, right: ProductEditPending) => !!left && left.actorId === right.actorId && left.productId === right.productId && left.key === right.key && left.signature === right.signature;
const storageMessage = 'Korunan ürün düzenleme kaydı güvenle okunamadı veya saklanamadı. Yeni gönderim kapalı; oturum depolamasını kontrol edin.';
function networkMessage(failure: unknown) {
  if (failure instanceof ApiError) {
    if (failure.code === 'IDEMPOTENCY_CONFLICT') return 'Korunan işlem farklı ürün bilgilerine bağlı. Yeniden gönderim kapalı; kayıtlı sonucu ve denetim kaydını inceleyin.';
    if (failure.code === 'PRODUCT_EDIT_REVIEW_CHANGED') return 'Ürün sürümü değişti. Kayıtlı sonucu kontrol edip güncel sürümü inceleyin; aynı bilgileri aynı işlemle yeniden gönderebilirsiniz.';
    if (failure.code === 'PRODUCT_EDIT_LIMIT_EXCEEDED') return 'Ürün kaydı sürüm sınırına ulaştı. Korunan işlem kaydını ve ürünü inceleyin.';
    if (failure.status === 404) return 'Ürün veya kayıtlı düzenleme sonucu bulunamadı. Korunan işlem silinmedi.';
    if (failure.status === 401 || failure.status === 403) return 'Ürün düzenleme yetkisi doğrulanamadı. Korunan işlem silinmedi.';
  }
  return 'Ürün düzenleme sonucu doğrulanamadı. Korunan işlemle kayıtlı sonucu kontrol edin; farklı bir gönderim başlatmayın.';
}

type Ownership = { owner: object; actorId: string; productId: string; scope: string; isCurrent: () => boolean };
type Activity = 'idle' | 'sending' | 'checking' | 'reviewing' | 'uploading';
type Callbacks = { onClose: () => void; onConfirmed: (result: ProductEditResult) => Promise<void>; onSessionExpired: () => void };
type Ticket = { ownership: Ownership; token: number; abort: AbortController; callbacks: Callbacks; activity: Exclude<Activity, 'idle'> };

export function ProductEditEditor({ owner, actorId, productId, scope, initialProduct, isCurrent, onClose, onConfirmed, onSessionExpired }: Ownership & Callbacks & { initialProduct?: Product }) {
  const ownership: Ownership = { owner, actorId, productId, scope, isCurrent };
  const live = useRef(ownership); live.current = ownership;
  let actor = '', target = '';
  try { actor = canonicalProductEditId(actorId); target = canonicalProductEditId(productId); } catch { /* Invalid targets remain visibly blocked. */ }
  const allowed = !!actor && !!target && actor === actorId && target === productId && productEditScope(scope) && scope.split(':')[0] === actor;
  const [draft, setDraft] = useState<ProductEditDraft>(emptyDraft), [review, setReview] = useState<ProductEditReview | null>(null);
  const initialDraft = useRef<ProductEditDraft>(emptyDraft());
  const [ready, setReady] = useState(false), [blocked, setBlocked] = useState(false), [pending, setPending] = useState<ProductEditPending | null>(null), [result, setResult] = useState<ProductEditResult | null>(null);
  const [activity, setActivity] = useState<Activity>('idle'), [checked, setChecked] = useState(false), [retryReady, setRetryReady] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const dialog = useRef<HTMLDialogElement>(null), firstInput = useRef<HTMLInputElement>(null), resultHeading = useRef<HTMLHeadingElement>(null), opener = useRef<HTMLElement | null>(null);
  const mounted = useRef(false), generation = useRef(0), controller = useRef<AbortController | null>(null), inFlight = useRef<Ticket | null>(null), held = useRef<ProductEditPending | null>(null);
  const confirmed = useRef<ProductEditResult | null>(null), cleanupFailed = useRef(false), notifiedKey = useRef<string | null>(null), dispatched = useRef(false);
  const busy = activity !== 'idle', conflicted = pending?.hold === 'conflict';
  const fieldsDisabled = !ready || blocked || busy || !!result || !!conflicted;
  const submitDisabled = fieldsDisabled || !review || (!!pending && (!checked || !retryReady));

  function owns(expected: Ownership) {
    const current = live.current;
    return mounted.current && expected.owner === current.owner && expected.actorId === current.actorId && expected.productId === current.productId && expected.scope === current.scope && expected.isCurrent();
  }
  function current(ticket: Ticket) { return owns(ticket.ownership) && !ticket.abort.signal.aborted && ticket.token === generation.current; }
  function guardedStorage(expected: Ownership, ticket?: Ticket): Pick<Storage, 'getItem' | 'setItem'> {
    const check = () => { if (!owns(expected) || ticket && !current(ticket)) throw new Error('PRODUCT_EDIT_OWNER_CHANGED'); };
    return { getItem(key) { check(); return sessionStorage.getItem(key); }, setItem(key, value) { check(); sessionStorage.setItem(key, value); } };
  }
  function begin(next: Exclude<Activity, 'idle'>): Ticket | null {
    if (inFlight.current || !allowed || !owns(ownership)) return null;
    controller.current?.abort();
    const ticket: Ticket = { ownership, token: ++generation.current, abort: new AbortController(), callbacks: { onClose, onConfirmed, onSessionExpired }, activity: next };
    controller.current = ticket.abort; inFlight.current = ticket;
    setActivity(next); setError(''); setNotice('');
    return ticket;
  }
  function end(ticket: Ticket) { if (inFlight.current === ticket && current(ticket)) { inFlight.current = null; setActivity('idle'); } }
  function keep(ticket: Ticket, saved: ProductEditPending | null) { if (current(ticket)) { held.current = saved; setPending(saved); } }
  function requireReview(ticket: Ticket, saved: ProductEditPending, conflict = false) {
    if (!current(ticket)) return;
    setChecked(false); setRetryReady(false);
    try { const value = holdProductEditPending(saved, conflict ? 'conflict' : 'review', guardedStorage(ticket.ownership, ticket)); if (current(ticket)) keep(ticket, value); }
    catch { if (current(ticket)) { keep(ticket, { ...saved, hold: conflict || saved.hold === 'conflict' ? 'conflict' : 'review' }); setBlocked(true); } }
  }
  function ownPending(ticket: Ticket, saved: ProductEditPending) {
    if (!current(ticket)) throw new Error('PRODUCT_EDIT_OWNER_CHANGED');
    const actual = readProductEditPending(actor, target, guardedStorage(ticket.ownership, ticket));
    // A completed cleanup write may already have removed the ref before a readback fails.
    const confirmedCleanup = actual === null && cleanupFailed.current && confirmed.current?.idempotencyKey === saved.key && confirmed.current.actorId === saved.actorId && confirmed.current.productId === saved.productId;
    if (!samePending(actual, saved) && !confirmedCleanup) throw new Error('PRODUCT_EDIT_REFERENCE_CHANGED');
  }
  function sessionFailure(ticket: Ticket, failure: unknown) {
    if (!current(ticket) || !(failure instanceof ApiError) || ![401, 403].includes(failure.status)) return false;
    ticket.abort.abort(); ++generation.current;
    // Recheck the original capture before an authentication callback, not a latest callback ref.
    if (owns(ticket.ownership)) ticket.callbacks.onSessionExpired();
    return true;
  }
  async function accept(ticket: Ticket, value: ProductEditResult, saved: ProductEditPending) {
    if (!current(ticket)) return;
    confirmed.current = value; setResult(value); setChecked(false); setRetryReady(false);
    try {
      if (!current(ticket)) return;
      completeProductEditPending(saved, guardedStorage(ticket.ownership, ticket));
      if (!current(ticket)) return;
      cleanupFailed.current = false; keep(ticket, null); setBlocked(false);
    } catch {
      if (!current(ticket)) return;
      cleanupFailed.current = true; keep(ticket, saved); setBlocked(true);
      setError('Düzenleme sunucuda doğrulandı; korunan kayıt güvenle temizlenemedi. Yeni gönderim kapalı. Aynı kayıtlı sonucu tekrar doğrulayın.');
    }
    if (!current(ticket)) return;
    setNotice('Ürün bilgi işlemi kaydedildi ve doğrulandı.');
    if (notifiedKey.current !== saved.key) {
      notifiedKey.current = saved.key;
      if (!current(ticket)) return;
      try { await ticket.callbacks.onConfirmed(value); }
      catch { if (current(ticket)) setError('Düzenleme doğrulandı; katalog listeleri yenilenemedi. Listeyi ayrıca yenileyin.'); }
    }
  }
  async function resolveResult(ticket: Ticket, saved: ProductEditPending) {
    ownPending(ticket, saved);
    if (!current(ticket)) return;
    const response = await api<unknown>(productEditPath(target, true), { idempotencyKey: saved.key, signal: ticket.abort.signal });
    if (!current(ticket)) return;
    const value = await readProductEditAttempt(response, saved);
    if (!current(ticket)) return;
    if (value.state === 'committed') await accept(ticket, value.result, saved);
    else {
      const retained = holdProductEditPending(saved, saved.hold === 'conflict' ? 'conflict' : 'review', guardedStorage(ticket.ownership, ticket));
      if (!current(ticket)) return;
      keep(ticket, retained); setBlocked(false); setChecked(true); setRetryReady(false);
      setNotice('Kayıtlı sonuç henüz doğrulanmadı. Aynı bilgileri yeniden göndermeden önce güncel ürün sürümünü ayrıca inceleyin.');
    }
  }
  async function checkResult(saved = held.current) {
    if (!saved) return;
    const ticket = begin('checking'); if (!ticket) return;
    try { await resolveResult(ticket, saved); }
    catch (failure) { if (!current(ticket)) return; requireReview(ticket, saved, failure instanceof ApiError && failure.code === 'IDEMPOTENCY_CONFLICT'); if (!sessionFailure(ticket, failure)) setError(networkMessage(failure)); }
    finally { end(ticket); }
  }
  async function refreshReview() {
    const saved = held.current;
    if (blocked || result || saved?.hold === 'conflict' || saved && !checked) return;
    const ticket = begin('reviewing'); if (!ticket) return;
    setRetryReady(false);
    try {
      if (saved) ownPending(ticket, saved);
      if (!current(ticket)) return;
      const response = await api<unknown>(productEditPath(target), { signal: ticket.abort.signal });
      if (!current(ticket)) return;
      const value = readProductEditReview(response, target);
      if (!current(ticket)) return;
      setReview(value); setRetryReady(!!saved);
      setNotice(saved ? 'Güncel sürüm incelendi. Önceki gönderimdeki aynı alanları ve değerleri girerek korunan işlemle devam edin. Form bilgileri saklanmaz.' : 'Güncel ürün sürümü incelendi. Girilen alanlar değiştirilmedi.');
    } catch (failure) { if (current(ticket) && !sessionFailure(ticket, failure)) setError('Güncel ürün bilgileri ve sürümü doğrulanamadı. Korunan işlem ve girilen alanlar değiştirilmedi.'); }
    finally { end(ticket); }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitDisabled || !review || held.current && (!checked || !retryReady)) return;
    const ticket = begin('sending'); if (!ticket) return;
    let saved = held.current, phase: 'intent' | 'journal' | 'network' = 'intent';
    try {
      const intent = buildProductEditIntent(draft), body = productEditBody(intent, review.version);
      const signature = await productEditSignature(actor, target, intent);
      if (!current(ticket)) return;
      if (saved && signature !== saved.signature) { setError('Girilen alanlar korunan gönderimle aynı değil. Farklı bilgiler gönderilmedi; önceki alan ve değerleri aynen girin.'); return; }
      phase = 'journal';
      const existing = readProductEditPending(actor, target, guardedStorage(ticket.ownership, ticket));
      if (existing && !saved) { keep(ticket, existing); setChecked(false); setRetryReady(false); setError('Bu ürünün korunan işlemi var. Önce kayıtlı sonucu kontrol edin.'); return; }
      if (saved) ownPending(ticket, saved);
      if (!current(ticket)) return;
      saved = claimProductEditPending(actor, target, signature, guardedStorage(ticket.ownership, ticket));
      if (!current(ticket)) return;
      keep(ticket, saved); setChecked(false); setRetryReady(false);
      phase = 'network';
      if (!current(ticket)) return;
      dispatched.current = true;
      const response = await api<unknown>(productEditPath(target), { method: 'PATCH', body, idempotencyKey: saved.key, signal: ticket.abort.signal });
      if (!current(ticket)) return;
      const value = await readProductEditResult(response, saved);
      if (!current(ticket)) return;
      await accept(ticket, value, saved);
    } catch (failure) {
      if (!current(ticket)) return;
      if (phase === 'network' && saved) requireReview(ticket, saved, failure instanceof ApiError && failure.code === 'IDEMPOTENCY_CONFLICT');
      if (phase === 'journal') { setBlocked(true); setError(storageMessage); }
      else if (phase === 'intent') setError('Ürün adı, marka, kategori, açıklama ve görsel adreslerini kontrol edin. En fazla sekiz geçerli görsel kullanılabilir.');
      else if (!sessionFailure(ticket, failure)) setError(networkMessage(failure));
    } finally { end(ticket); }
  }
  async function reloadJournal() {
    const ticket = begin('checking'); if (!ticket) return;
    try {
      const saved = readProductEditPending(actor, target, guardedStorage(ticket.ownership, ticket));
      if (!current(ticket)) return;
      if (held.current && !samePending(saved, held.current)) throw new Error('PRODUCT_EDIT_REFERENCE_CHANGED');
      if (saved) { keep(ticket, saved); setBlocked(false); await resolveResult(ticket, saved); }
      else if (!dispatched.current && initialProduct) {
        const value = readProductEditReview(initialProduct, target);
        if (!current(ticket)) return;
        setReview(value); setReady(true); setBlocked(false); setNotice('Korunan kayıt okunabildi. Yeni bir gönderim yapılmadı.');
      } else throw new Error('PRODUCT_EDIT_REFERENCE_MISSING');
    } catch (failure) { if (current(ticket) && !sessionFailure(ticket, failure)) { setBlocked(true); setError(storageMessage); } }
    finally { end(ticket); }
  }

  async function uploadPhotos(files: FileList | null) {
    if (!files?.length || fieldsDisabled || held.current || inFlight.current || !owns(ownership)) return;
    const selected = Array.from(files), ticket = begin('uploading'); if (!ticket) return;
    try {
      const images = [...parseProductEditIntent({images:draft.images.split('\n').map(value=>value.trim()).filter(Boolean)}).images!];
      if (images.length + selected.length > 8) throw new Error('Ürün başına en fazla sekiz fotoğraf eklenebilir.');
      for (const file of selected) {
        const url = await uploadProductImage(file, ticket.abort.signal);
        if (!current(ticket)) return;
        if (!images.includes(url)) images.push(url);
        setDraft(previous => ({ ...previous, images: images.join('\n') }));
      }
      if (current(ticket)) setNotice('Doğrulanan fotoğraf dosyaları düzenleme listesine eklendi. Ürün henüz kaydedilmedi; eski dosyalar silinmedi.');
    } catch (failure) {
      if (current(ticket) && !sessionFailure(ticket, failure)) setError((failure instanceof Error ? failure.message : 'Fotoğraf yüklenemedi.') + ' Önceki fotoğraf listesi ve doğrulanan dosyalar korunuyor; ürün otomatik değiştirilmedi.');
    } finally { end(ticket); }
  }

  useEffect(() => {
    mounted.current = true;
    if (!owns(ownership)) return () => { mounted.current = false; };
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog.current?.showModal();
    try {
      if (!allowed) throw new Error('PRODUCT_EDIT_TARGET_INVALID');
      const saved = readProductEditPending(actor, target, guardedStorage(ownership));
      if (!owns(ownership)) return;
      held.current = saved; setPending(saved); setReady(true);
      if (initialProduct) {
        const value = readProductEditReview(initialProduct, target);
        if (!owns(ownership)) return;
        setReview(value);
        if (!saved) {
          const initial = { name: value.name, description: value.description, brand: value.brand, category: value.category, images: value.images.join('\n') };
          initialDraft.current = initial; setDraft(initial);
        }
      } else if (!saved) throw new Error('PRODUCT_EDIT_REFERENCE_MISSING');
      if (saved && !initialProduct) void checkResult(saved);
      else firstInput.current?.focus();
    } catch { if (owns(ownership)) { setReady(true); setBlocked(true); setError(storageMessage); } }
    return () => { mounted.current = false; ++generation.current; controller.current?.abort(); inFlight.current = null; dialog.current?.close(); };
    // Page keys this editor by exact immutable capture, including same-target replacement.
  }, [owner]);
  useEffect(() => { if (result && owns(ownership)) { if (dialog.current) dialog.current.scrollTop = 0; resultHeading.current?.focus({ preventScroll: true }); } }, [result]);
  function close() {
    if (inFlight.current && ['sending', 'uploading'].includes(inFlight.current.activity) || !owns(ownership)) return;
    // Compare literal inputs with the opening snapshot. A fresh reference GET
    // does not save local edits, and abandoning inputs never retires a journal.
    if (!result && (Object.keys(draft) as (keyof ProductEditDraft)[]).some(key => draft[key] !== initialDraft.current[key])) {
      if (!window.confirm('Kaydedilmemiş ürün bilgileri var. Girilen alanlardan vazgeçip pencereyi kapatmak istiyor musunuz? Korunan gönderim kaydı silinmez.')) return;
      if (!owns(ownership)) return;
    }
    ++generation.current; controller.current?.abort();
    dialog.current?.close();
    if (!owns(ownership)) return;
    const fallback = document.querySelector<HTMLButtonElement>('.sidebar nav .nav-item.active');
    const destination = opener.current?.isConnected && opener.current.getClientRects().length ? opener.current : fallback;
    if (destination && owns(ownership)) destination.focus({ preventScroll: true });
    if (owns(ownership)) onClose();
  }
  function field(key: keyof ProductEditDraft, value: string) { if (owns(ownership) && !fieldsDisabled && !inFlight.current) setDraft(previous => ({ ...previous, [key]: value })); }
  if (!isCurrent()) return null;
  return <dialog ref={dialog} className="modal product-edit-modal" aria-labelledby="product-edit-title" aria-describedby="product-edit-summary" onCancel={event => { event.preventDefault(); close(); }}>
    <div className="modal-top"><div><p className="eyebrow">MERKEZİ ÜRÜN BİLGİLERİ</p><h2 id="product-edit-title">Ürün bilgilerini düzenle</h2><p id="product-edit-summary" className="muted">Ürün bilgilerini kaydedin; kaydedilen alanları işlem sonucunda inceleyin.</p><small className="mono">Ürün: {productId}</small></div><button type="button" className="button secondary" aria-label="Pencereyi kapat" onClick={close} disabled={activity === 'sending' || activity === 'uploading'}>Kapat</button></div>
    <form onSubmit={event => void submit(event)}><div className="modal-content stack" aria-busy={busy}>
      {initialProduct?.trendyolContentPending===true&&<p className="info-note" role="status">Trendyol içerik değişikliği yayın onayı bekliyor. Bu gösterge dış kanala yeni gönderim yapmaz.</p>}
      {!result && <>{review && <div className="product-edit-review" role="group" aria-label="İncelenen güncel ürün bilgileri"><p>İncelenen ürün sürümü: <strong>{review.version}</strong>. Bu güncel bilgiler önceki işlemin tamamlandığını doğrulamaz.</p><dl><div><dt>Güncel ürün adı</dt><dd>{review.name}</dd></div><div><dt>Güncel marka / kategori</dt><dd>{review.brand} / {review.category}</dd></div></dl></div>}
        <fieldset className="product-edit-fields" disabled={fieldsDisabled}><legend>Düzenlenecek ürün bilgileri</legend><div className="form-grid">
          <label className="field span-2" htmlFor="product-edit-name"><span>Ürün adı *</span><input ref={firstInput} id="product-edit-name" value={draft.name} onChange={event => field('name', event.target.value)} required minLength={2} maxLength={100}/></label>
          <label className="field" htmlFor="product-edit-brand"><span>Marka *</span><input id="product-edit-brand" value={draft.brand} onChange={event => field('brand', event.target.value)} required maxLength={100}/></label>
          <label className="field" htmlFor="product-edit-category"><span>Merkezi kategori *</span><input id="product-edit-category" value={draft.category} onChange={event => field('category', event.target.value)} required maxLength={200}/></label>
          <label className="field" htmlFor="product-edit-model-code"><span>Model kodu *</span><input id="product-edit-model-code" value={review?.modelCode ?? ''} readOnly/><small>Model kodu bu düzenlemede gönderilmez.</small></label>
          <label className="field span-2" htmlFor="product-edit-description"><span>Açıklama</span><textarea id="product-edit-description" value={draft.description} onChange={event => field('description', event.target.value)} rows={3} maxLength={5000}/></label>
          <ProductEditPhotos value={draft.images} disabled={fieldsDisabled || !!pending} uploading={activity === 'uploading'} onChange={value => field('images', value)} onUpload={files => { void uploadPhotos(files); }}/>
          <label className="field span-2" htmlFor="product-edit-images"><span>Görsel adresleri</span><textarea id="product-edit-images" value={draft.images} onChange={event => field('images', event.target.value)} rows={3} aria-describedby="product-edit-images-hint"/><small id="product-edit-images-hint">Her satıra bir HTTPS adresi veya /images/ dosya yolu. En fazla sekiz görsel.</small></label>
        </div></fieldset>
      </>}
      {pending && !result && <div className="info-note" role="status">{conflicted ? 'Korunan işlem farklı bilgilere bağlı. Yeni gönderim kapalı; kayıtlı sonucu ve denetim kaydını inceleyin.' : 'Önceki gönderimin sonucu doğrulanmadı. Form bilgileri tarayıcıda saklanmaz. Sonuç yoksa önce güncel sürümü inceleyin, önceki aynı alanları ve değerleri yeniden girin.'}</div>}
      {error && <div className="notice error" role="alert">{error}</div>}{notice && <p className="product-edit-notice" role="status">{notice}</p>}
      {result && <SavedFields result={result} headingRef={resultHeading}/>}
    </div><div className="modal-footer"><button type="button" className="button secondary" onClick={close} disabled={activity === 'sending' || activity === 'uploading'}>{!pending && !result ? 'Vazgeç' : 'Kapat'}</button>
      {!result && <>{pending && <button type="button" className="button secondary" disabled={busy} onClick={() => void checkResult()}>Kayıtlı düzenleme sonucunu kontrol et</button>}
        {blocked && <button type="button" className="button secondary" disabled={busy} onClick={() => void reloadJournal()}>Korunan kaydı yeniden oku</button>}
        <button type="button" className="button secondary" disabled={busy || blocked || !!conflicted || !!pending && !checked} onClick={() => void refreshReview()}>{pending ? 'Güncel ürün bilgilerini yenile ve incele' : 'Güncel ürün bilgilerini yenile'}</button>
        <button type="submit" className="button primary" disabled={submitDisabled}>{activity === 'sending' ? 'Kaydediliyor…' : pending ? 'Aynı düzenlemeyi yeniden dene' : 'Değişiklikleri kaydet'}</button>
      </>}{result && pending && <button type="button" className="button secondary" disabled={busy} onClick={() => void checkResult()}>Korunan kaydı tekrar doğrula</button>}
    </div></form>
  </dialog>;
}

function SavedFields({ result, headingRef }: { result: ProductEditResult; headingRef: { current: HTMLHeadingElement | null } }) {
  const labels: Record<keyof ProductEditIntent, string> = { name: 'Ürün adı', description: 'Açıklama', brand: 'Marka', category: 'Merkezi kategori', images: 'Görsel adresleri' };
  const keys = (['name', 'brand', 'category', 'description', 'images'] as const).filter(key => Object.hasOwn(result.intent, key));
  return <section className="product-edit-result" aria-label="Doğrulanan ürün düzenlemesi"><h3 ref={headingRef} tabIndex={-1}>Kaydedilen alanlar</h3><p>Bu değerler doğrulanan özgün gönderimin kaydıdır. Güncel katalog daha sonra değişmiş olabilir. Gönderilmeyen alanlar bu kayda eklenmez.</p>
    {keys.length ? <dl>{keys.map(key => <div key={key} data-product-edit-field={key}><dt>{labels[key]}</dt><dd>{key === 'images' ? result.intent.images!.length ? <ol>{result.intent.images!.map((image, index) => <li key={index}>{image}</li>)}</ol> : '(boş liste)' : result.intent[key] === '' ? '(boş)' : result.intent[key]}</dd></div>)}</dl> : <p>Bu gönderimde düzenlenebilir alan gönderilmedi.</p>}
    <p>Kaydedilen ürün sürümü: <strong>{result.beforeVersion} → {result.afterVersion}</strong></p><p>{result.contentJobId ? <>Kaydedilen içerik görevi: <span className="mono">{result.contentJobId}</span>. Dış kanalın sonucunu senkronizasyon ekranından ayrıca izleyin.</> : 'Bu gönderimde içerik görevi kaydedilmedi.'}</p>
  </section>;
}

export function ProductEditPendingReferences({ owner, actorId, scope, isCurrent, refreshKey, disabled, onOpen }: Omit<Ownership, 'productId'> & { refreshKey: string; disabled: boolean; onOpen: (target: ProductEditRecoveryTarget) => void }) {
  const headingId = useId(), [nonce, setNonce] = useState(0);
  const [state, setState] = useState<{ owner: object; actorId: string; scope: string; entries: ProductEditPending[]; error: string } | null>(null);
  const live = useRef({ owner, actorId, scope }); live.current = { owner, actorId, scope };
  useEffect(() => {
    const original = { owner, actorId, scope, isCurrent }, current = () => original.owner === live.current.owner && original.actorId === live.current.actorId && original.scope === live.current.scope && original.isCurrent();
    if (!current()) return;
    try {
      if (!productEditScope(scope) || scope.split(':')[0] !== actorId) throw new Error('PRODUCT_EDIT_SCOPE_INVALID');
      const entries = listProductEditPending(actorId);
      if (current()) setState({ owner, actorId, scope, entries, error: '' });
    } catch { if (current()) setState({ owner, actorId, scope, entries: [], error: storageMessage }); }
  }, [owner, actorId, scope, refreshKey, nonce]);
  const visible = state?.owner === owner && state.actorId === actorId && state.scope === scope && isCurrent() ? state : null;
  if (!visible || !visible.entries.length && !visible.error) return null;
  function open(saved: ProductEditPending) {
    if (disabled || !isCurrent() || owner !== live.current.owner) return;
    try {
      if (!samePending(readProductEditPending(actorId, saved.productId), saved)) throw new Error('PRODUCT_EDIT_REFERENCE_CHANGED');
      if (isCurrent() && owner === live.current.owner) onOpen({ kind: 'product-edit-recovery', productId: saved.productId });
    } catch { if (isCurrent() && owner === live.current.owner) setState({ owner, actorId, scope, entries: visible!.entries, error: storageMessage }); }
  }
  return <section className="panel product-edit-pending" aria-labelledby={headingId}><div className="panel-heading"><div><p className="eyebrow">KORUNAN İŞLEMLER</p><h2 id={headingId}>Korunan ürün düzenlemeleri</h2><p className="muted small">Bu oturumdaki hesabınıza ait işlem kayıtları. Ürün güncel sayfada görünmese de kayıtlı sonucu kontrol edebilirsiniz.</p></div></div>
    {visible.error && <div className="notice error" role="alert">{visible.error}<button type="button" className="text-button" disabled={disabled} onClick={() => { if (isCurrent()) setNonce(value => value + 1); }}>Korunan ürün kayıtlarını yeniden oku</button></div>}
    <ul>{visible.entries.map(entry => <li key={entry.productId}><div><strong className="mono">{entry.productId}</strong><p>{entry.hold === 'conflict' ? 'İşlem inceleme için korunuyor.' : 'Düzenleme sonucu kontrol edilmeli.'}</p></div><button type="button" className="button secondary" data-product-edit-pending={entry.productId} aria-label={`Korunan ürün düzenlemesini aç: ${entry.productId}`} disabled={disabled} onClick={() => open(entry)}>Kayıtlı sonucu aç</button></li>)}</ul>
  </section>;
}
