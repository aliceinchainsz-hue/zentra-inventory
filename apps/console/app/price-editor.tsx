'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError } from '../lib/api';
import { money, toCents } from '../lib/domain';
import { priceBody, pricePath, priceScope, priceSignature, priceUuid, readPriceAttempt, readPriceResult, readPriceReview, type PriceResult, type PriceSelection, type PriceSnapshot } from '../lib/price-contract';
import { claimPricePending, completePricePending, holdPricePending, readPricePending, type PricePending } from '../lib/price-journal';
import './price-editor.css';

type Activity = 'idle' | 'sending' | 'checking' | 'reviewing';
const samePending = (left: PricePending | null, right: PricePending) => !!left && left.actorId === right.actorId && left.variantId === right.variantId && left.productId === right.productId && left.key === right.key && left.signature === right.signature;
const message = (failure: unknown) => {
  if (!(failure instanceof ApiError)) return failure instanceof Error ? failure.message : 'Fiyat işlemi doğrulanamadı.';
  if (failure.code === 'IDEMPOTENCY_CONFLICT') return 'Korunan işlem anahtarı farklı fiyat bilgilerine bağlı. Anahtar inceleme için korunuyor; yeniden gönderim kapalı.';
  if (failure.code === 'PRICE_REVIEW_CHANGED') return 'Fiyat sürümü değişti. Kayıtlı sonucu kontrol edin, güncel fiyatı yenileyip aynı işlemi yeniden inceleyin.';
  if (failure.code === 'PRICE_PUBLISH_PENDING') return 'Bekleyen ürün yayını fiyat değişikliğini engelliyor. Yayın sonucunu izleyin; tamamlandıktan sonra kayıtlı sonucu ve güncel fiyatı yeniden inceleyin.';
  if (failure.code === 'PRICE_LIMIT_EXCEEDED') return 'Fiyat veya sürüm sınırı nedeniyle gönderim durdu. Anahtar korunuyor; kayıtlı sonucu ve güncel fiyatı inceleyin.';
  if (failure.status === 404) return 'Fiyat hedefi bulunamadı. Korunan işlem anahtarı silinmedi.';
  if (failure.status === 409) return 'Fiyat sonucu eksiksiz doğrulanamadı. Korunan anahtarla kayıtlı sonucu kontrol edin.';
  return 'Fiyat sonucu doğrulanamadı. Korunan anahtarla kayıtlı sonucu kontrol edin.';
};

export function PriceEditor({ selection, scope, onClose, onConfirmed, onSessionExpired }: {
  selection: PriceSelection; scope: string; onClose: () => void; onConfirmed: (result: PriceResult) => Promise<void>; onSessionExpired: () => void;
}) {
  const actor = selection.actorId, target = selection.variant.id, parent = selection.product.id;
  const allowed = priceScope(scope) && scope.split(':')[0] === actor && priceUuid(target) && target === target.toLowerCase() && priceUuid(parent) && parent === parent.toLowerCase() && selection.product.variants.filter(item => item.id === target).length === 1;
  const [draft, setDraft] = useState({ price: (selection.variant.priceCents / 100).toFixed(2), listPrice: selection.variant.listPriceCents === null ? '' : (selection.variant.listPriceCents / 100).toFixed(2) });
  const initialDraft = useRef(draft);
  const [review, setReview] = useState<PriceSnapshot | null>(null);
  const [ready, setReady] = useState(false), [blocked, setBlocked] = useState(false), [pending, setPending] = useState<PricePending | null>(null), [result, setResult] = useState<PriceResult | null>(null);
  const [activity, setActivity] = useState<Activity>('idle'), [checked, setChecked] = useState(false), [retryReady, setRetryReady] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const dialog = useRef<HTMLDialogElement>(null), input = useRef<HTMLInputElement>(null), resultHeading = useRef<HTMLHeadingElement>(null);
  const mounted = useRef(false), inFlight = useRef(false), generation = useRef(0), controller = useRef<AbortController | null>(null), held = useRef<PricePending | null>(null);
  const callbacks = useRef({ onClose, onConfirmed, onSessionExpired }); callbacks.current = { onClose, onConfirmed, onSessionExpired };
  const busy = activity !== 'idle', conflicted = pending?.hold === 'conflict';
  const fieldsDisabled = !ready || !review || blocked || busy || !!result || !!conflicted || (!!pending && !retryReady);

  function keep(saved: PricePending | null) { held.current = saved; setPending(saved); }
  function current(token: number, signal: AbortSignal) { return mounted.current && !signal.aborted && token === generation.current; }
  function begin(next: Activity) {
    if (inFlight.current || !allowed || !mounted.current) return null;
    ++generation.current; controller.current?.abort();
    const abort = new AbortController(); controller.current = abort; inFlight.current = true; setActivity(next); setError(''); setNotice('');
    return { token: generation.current, abort };
  }
  function end(token: number) { if (mounted.current && token === generation.current) { inFlight.current = false; setActivity('idle'); } }
  function sessionFailure(failure: unknown) {
    if (failure instanceof ApiError && [401, 403].includes(failure.status)) {
      ++generation.current; controller.current?.abort(); callbacks.current.onClose(); callbacks.current.onSessionExpired(); return true;
    }
    return false;
  }
  function requireReview(saved: PricePending, conflict = false) {
    setChecked(false); setRetryReady(false);
    try { keep(holdPricePending(saved, conflict ? 'conflict' : 'review')); }
    catch { keep({ ...saved, hold: conflict || saved.hold === 'conflict' ? 'conflict' : 'review' }); setBlocked(true); }
  }
  function owned(saved: PricePending) {
    if (!samePending(readPricePending(actor, target), saved)) throw new Error('Korunan fiyat kaydı değişti veya okunamadı. Gönderim kapalı.');
  }
  async function accept(value: PriceResult, saved: PricePending) {
    setResult(value); setChecked(false); setRetryReady(false);
    try { completePricePending(saved); keep(null); setBlocked(false); }
    catch { setBlocked(true); setError('Fiyat işlemi doğrulandı; korunan anahtar güvenle temizlenemedi. Kayıtlı sonucu yeniden doğrulayın.'); }
    setNotice(value.changed ? 'Fiyat işlemi kaydedildi ve doğrulandı.' : 'Fiyatlar aynıydı; yeni fiyat görevi oluşturulmadı.');
    try { await callbacks.current.onConfirmed(value); }
    catch { if (mounted.current) setError('Fiyat işlemi doğrulandı; listeler yenilenemedi. Katalog listesini ayrıca yenileyin.'); }
  }
  async function checkResult(saved = held.current) {
    if (!saved) return;
    const action = begin('checking'); if (!action) return;
    try {
      owned(saved);
      const response = await api<unknown>(pricePath(target, true), { idempotencyKey: saved.key, signal: action.abort.signal });
      const value = await readPriceAttempt(response, saved);
      if (!current(action.token, action.abort.signal)) return;
      if (value.state === 'committed') await accept(value.result, saved);
      else {
        const retained = holdPricePending(saved, saved.hold === 'conflict' ? 'conflict' : 'review'); keep(retained);
        setChecked(true); setRetryReady(false); setNotice('Kayıtlı sonuç henüz doğrulanmadı. Anahtar korunuyor; yeniden göndermeden önce güncel fiyatı yenileyip aynı bilgileri inceleyin.');
      }
    } catch (failure) {
      if (!current(action.token, action.abort.signal)) return;
      requireReview(saved); if (!sessionFailure(failure)) setError(message(failure));
    } finally { end(action.token); }
  }
  async function refreshReview() {
    const saved = held.current;
    if (blocked || saved?.hold === 'conflict' || (saved && !checked)) return;
    const action = begin('reviewing'); if (!action) return;
    setRetryReady(false);
    try {
      if (saved) owned(saved);
      const response = await api<unknown>(`/products/${parent}`, { signal: action.abort.signal });
      const value = readPriceReview(response, { productId: parent, variantId: target });
      if (!current(action.token, action.abort.signal)) return;
      setReview(value); setRetryReady(!!saved); setNotice(saved ? 'Güncel sürüm incelendi. Korunan işlemle aynı satış ve liste fiyatını girerek aynı anahtarla devam edin.' : 'Güncel fiyat ve sürüm yenilendi. Girilen fiyatlar korunuyor.');
    } catch (failure) {
      if (!current(action.token, action.abort.signal)) return;
      if (!sessionFailure(failure)) setError(message(failure));
    } finally { end(action.token); }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready || !review || blocked || result || conflicted || (held.current && (!checked || !retryReady))) return;
    const action = begin('sending'); if (!action) return;
    let saved = held.current;
    try {
      const sale = toCents(draft.price), body = priceBody(sale, draft.listPrice ? toCents(draft.listPrice) : sale, review.version);
      const signature = await priceSignature(actor, target, body);
      if (!current(action.token, action.abort.signal)) return;
      const existing = readPricePending(actor, target);
      if (existing && !saved) { keep(existing); throw new Error('Bu varyantın korunan fiyat işlemi var. Önce kayıtlı sonucu kontrol edin.'); }
      if (saved) { owned(saved); if (saved.signature !== signature || saved.productId !== parent) throw new Error('Girilen fiyatlar korunan işlemle aynı değil. Anahtar korunuyor; farklı fiyat gönderilmedi.'); }
      saved = claimPricePending(actor, target, parent, signature); keep(saved); setChecked(false); setRetryReady(false);
      const response = await api<unknown>(pricePath(target), { method: 'PATCH', body, idempotencyKey: saved.key, signal: action.abort.signal });
      const value = await readPriceResult(response, saved);
      if (!current(action.token, action.abort.signal)) return;
      await accept(value, saved);
    } catch (failure) {
      if (!current(action.token, action.abort.signal)) return;
      if (saved) requireReview(saved, failure instanceof ApiError && failure.code === 'IDEMPOTENCY_CONFLICT');
      if (!sessionFailure(failure)) setError(message(failure));
    } finally { end(action.token); }
  }

  useEffect(() => {
    mounted.current = true;
    if (allowed) {
      dialog.current?.showModal(); input.current?.focus();
      try {
        const initialReview = readPriceReview(selection.product, { productId: parent, variantId: target });
        setReview(initialReview);
        const saved = readPricePending(actor, target);
        if (saved && saved.productId !== parent) throw new Error('Korunan fiyat kaydı seçilen ürünle eşleşmiyor. Gönderim kapalı.');
        keep(saved); setReady(true);
        if (saved) void checkResult(saved);
      } catch (failure) { setBlocked(true); setReady(true); setError(message(failure)); }
    }
    return () => { mounted.current = false; ++generation.current; controller.current?.abort(); inFlight.current = false; dialog.current?.close(); };
    // Actor/target replacement is owned by the scoped parent key; no catalog refresh remounts this editor.
  }, [allowed, actor, target, parent]);
  useEffect(() => { if (ready && !blocked && !pending && !result) input.current?.focus({ preventScroll: true }); }, [ready, blocked, pending, result]);
  useEffect(() => { if (result) resultHeading.current?.focus({ preventScroll: true }); }, [result]);
  function close() {
    if (activity === 'sending' || !mounted.current) return;
    if (!result && (draft.price !== initialDraft.current.price || draft.listPrice !== initialDraft.current.listPrice)) {
      if (!window.confirm('Kaydedilmemiş fiyat bilgileri var. Girilen fiyatlardan vazgeçip pencereyi kapatmak istiyor musunuz? Korunan gönderim kaydı silinmez.')) return;
      if (!mounted.current) return;
    }
    ++generation.current; controller.current?.abort(); dialog.current?.close(); callbacks.current.onClose();
  }
  if (!allowed) return null;
  return <dialog ref={dialog} className="modal price-editor-modal" aria-labelledby="price-editor-title" aria-describedby="price-editor-description" onCancel={event => { event.preventDefault(); close(); }}>
    <div className="modal-top"><div><p className="eyebrow">MERKEZİ FİYAT</p><h2 id="price-editor-title">Fiyatı düzenle</h2><p id="price-editor-description" className="muted">{selection.product.name} · SKU: {selection.variant.sku} · Barkod: {selection.variant.barcode}</p></div><button type="button" className="button secondary" onClick={close} disabled={activity === 'sending'}>Kapat</button></div>
    <form onSubmit={event => void submit(event)}><div className="modal-content stack" aria-busy={busy}>
      <div className="price-editor-options" aria-label="Varyant seçenekleri">{Object.entries(selection.variant.options).map(([key, value]) => <span key={key}>{key || '(boş anahtar)'}: {value || '(boş)'}</span>)}</div>
      {!result && <>{review && <p className="price-editor-review">İncelenen merkezi fiyat: {money(review.priceCents)} · Liste: {money(review.listPriceCents)} · Varyant sürümü {review.version} · Ürün sürümü {review.productVersion}</p>}<fieldset disabled={fieldsDisabled} className="price-editor-fields"><legend>Fiyat bilgileri</legend><div className="form-grid"><label className="field" htmlFor="price-editor-sale"><span>Satış fiyatı (₺)</span><input ref={input} id="price-editor-sale" value={draft.price} onChange={event => setDraft(value => ({ ...value, price: event.target.value }))} required inputMode="decimal" maxLength={24}/></label><label className="field" htmlFor="price-editor-list"><span id="price-editor-list-label">Liste fiyatı (₺)</span><input id="price-editor-list" aria-labelledby="price-editor-list-label" aria-describedby="price-editor-list-hint" value={draft.listPrice} onChange={event => setDraft(value => ({ ...value, listPrice: event.target.value }))} inputMode="decimal" maxLength={24}/><small id="price-editor-list-hint">Boş bırakılırsa satış fiyatıyla aynı olur.</small></label></div></fieldset></>}
      {pending && !result && <div className="info-note" role="status">{conflicted ? 'Korunan anahtar farklı bir işleme bağlı. Yeniden gönderim kapalı; kayıtlı sonucu ve denetim kaydını inceleyin.' : 'Doğrulanmamış fiyat işlemi korunuyor. Kayıtlı sonucu kontrol edin; sonuç yoksa güncel fiyatı yenileyip aynı satış ve liste fiyatını girin. Form bilgileri kaydedilmez.'}</div>}
      {error && <div className="notice error" role="alert">{error}</div>}{notice && <p className="price-editor-notice" role="status">{notice}</p>}
      {result && <div className="price-editor-result"><h3 ref={resultHeading} tabIndex={-1}>Fiyat işlemi doğrulandı</h3><p>Bu değerler doğrulanan fiyat işleminin kaydıdır. Güncel katalog daha sonra değişmiş olabilir.</p><dl><div><dt>Kaydedilen satış fiyatı</dt><dd>{money(result.before.priceCents)} → {money(result.after.priceCents)}</dd></div><div><dt>Kaydedilen liste fiyatı</dt><dd>{money(result.before.listPriceCents)} → {money(result.after.listPriceCents)}</dd></div><div><dt>Varyant sürümü</dt><dd>{result.before.version} → {result.after.version}</dd></div><div><dt>Ürün sürümü</dt><dd>{result.before.productVersion} → {result.after.productVersion}</dd></div></dl><p>Dış kanal sonucunu senkronizasyon ekranından izleyin.</p></div>}
    </div><div className="modal-footer">{!result && <>
      {pending && <button type="button" className="button secondary" disabled={busy} onClick={() => void checkResult()}>Kayıtlı fiyat sonucunu kontrol et</button>}
      <button type="button" className="button secondary" disabled={busy || blocked || !!conflicted || (!!pending && !checked)} onClick={() => void refreshReview()}>{pending ? 'Güncel fiyatı yenile ve incele' : 'Güncel fiyatı yenile'}</button>
      <button type="submit" className="button primary" disabled={fieldsDisabled}>{activity === 'sending' ? 'Kaydediliyor…' : pending ? 'Aynı fiyat işlemini yeniden dene' : 'Kaydet'}</button>
    </>}{result && pending && <button type="button" className="button secondary" disabled={busy} onClick={() => void checkResult()}>Korunan kaydı tekrar doğrula</button>}</div></form>
  </dialog>;
}
