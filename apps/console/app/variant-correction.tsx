'use client';

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { api, ApiError } from '../lib/api';
import type { Product, Variant } from '../lib/domain';
import { buildVariantCorrectionIntent, canonicalVariantCorrectionId, variantCorrectionBody, variantCorrectionPath, variantCorrectionScope, variantCorrectionSignature, readVariantCorrectionAttempt, readVariantCorrectionResult, readVariantCorrectionReview, type VariantCorrectionDraft, type VariantCorrectionResult, type VariantCorrectionRejection, type VariantCorrectionSnapshot } from '../lib/variant-correction-contract';
import { claimVariantCorrectionPending, completeVariantCorrectionPending, retireRejectedVariantCorrectionPending, holdVariantCorrectionPending, listVariantCorrectionPending, readVariantCorrectionPending, type VariantCorrectionPending } from '../lib/variant-correction-journal';
import './variant-correction.css';

export type VariantCorrectionTarget = { productId: string; variantId: string; product?: Product };
const owners = new WeakMap<object, number>(); let sequence = 0;
export function variantCorrectionOwnerKey(owner: object) { let key = owners.get(owner); if (key === undefined) { key = ++sequence; owners.set(owner, key); } return key; }
/** A visible candidate only. The server also checks all historical use and channel linkage. */
export function variantCorrectionCandidate(product: Product, variant: Variant) {
  return product.status.toUpperCase() === 'DRAFT' && !product.websitePublished && !product.trendyolDesired && variant.balance === 0 && variant.reserved === 0 && variant.allocated === 0 && variant.safety === 0 && !variant.suspended && (variant.trendyolStatus === undefined || variant.trendyolStatus.toLowerCase() === 'not_connected');
}
const samePending = (left: VariantCorrectionPending | null, right: VariantCorrectionPending) => !!left && left.actorId === right.actorId && left.variantId === right.variantId && left.productId === right.productId && left.key === right.key && left.signature === right.signature;
const storageMessage = 'Korunan taslak varyant kaydı güvenle okunamadı veya saklanamadı. Yeni gönderim kapalı; oturum depolamasını kontrol edin.';
function networkMessage(failure: unknown) {
  if (failure instanceof ApiError) {
    if (failure.code === 'IDEMPOTENCY_CONFLICT') return 'Korunan işlem farklı bilgilere bağlı. Yeniden gönderim kapalı; kayıtlı sonucu ve denetim kaydını inceleyin.';
    if (failure.code === 'VARIANT_CORRECTION_INELIGIBLE') return 'Bu varyant düzeltmeye uygun değil (VARIANT_CORRECTION_INELIGIBLE). Yalnız stok kullanımı, satış, yayın veya kanal bağlantısı geçmişi olmayan taslak varyantlar düzeltilebilir. Kayıtlı sonucu kontrol edin.';
    if (failure.code === 'VARIANT_CORRECTION_REVIEW_CHANGED') return 'Ürün veya varyant sürümü değişti. Kayıtlı sonucu kontrol edip güncel sürümleri inceleyin; aynı bilgileri aynı işlemle yeniden gönderebilirsiniz.';
    if (failure.code === 'VARIANT_CORRECTION_IDENTITY_CONFLICT') return 'SKU, barkod veya seçenekler başka bir varyantta kullanılıyor. Kayıtlı sonucu kontrol edin; kesin ret doğrulanırsa güncel varyantı inceleyerek yeni bilgiler gönderebilirsiniz.';
    if (failure.code === 'VARIANT_CORRECTION_BUSY') return 'Ürünün bekleyen işlemi düzeltmeyi engelliyor. Korunan sonucu kontrol edin ve güncel sürümleri yeniden inceleyin.';
    if (failure.code === 'VARIANT_CORRECTION_LIMIT_EXCEEDED') return 'Varyant veya ürün sürümü sınırına ulaşıldı. Korunan işlem kaydını ve ürünü inceleyin.';
    if (failure.status === 404) return 'Varyant veya kayıtlı sonuç bulunamadı. Korunan işlem silinmedi.';
  }
  return 'Taslak varyant sonucu doğrulanamadı. Korunan işlemle kayıtlı sonucu kontrol edin; farklı bir gönderim başlatmayın.';
}
type Ownership = { owner: object; actorId: string; productId: string; variantId: string; scope: string; isCurrent: () => boolean };
type Activity = 'idle' | 'sending' | 'checking' | 'reviewing';
type Callbacks = { onClose: () => void; onConfirmed: (result: VariantCorrectionResult) => Promise<void>; onSessionExpired: () => void };
type Ticket = { ownership: Ownership; token: number; abort: AbortController; callbacks: Callbacks };
const emptyDraft = (): VariantCorrectionDraft => ({ sku: '', barcode: '', options: [] });

export function VariantCorrectionEditor({ owner, actorId, productId, variantId, scope, initialProduct, isCurrent, onClose, onConfirmed, onSessionExpired }: Ownership & Callbacks & { initialProduct?: Product }) {
  const ownership: Ownership = { owner, actorId, productId, variantId, scope, isCurrent }, live = useRef(ownership); live.current = ownership;
  let actor = '', target = '', parent = '';
  try { actor = canonicalVariantCorrectionId(actorId); target = canonicalVariantCorrectionId(variantId); parent = canonicalVariantCorrectionId(productId); } catch { /* Fail closed on malformed captures. */ }
  const allowed = !!actor && !!target && !!parent && actor === actorId && target === variantId && parent === productId && variantCorrectionScope(scope) && scope.split(':')[0] === actor;
  const [draft, setDraft] = useState<VariantCorrectionDraft>(emptyDraft), [review, setReview] = useState<VariantCorrectionSnapshot | null>(null);
  const [ready, setReady] = useState(false), [blocked, setBlocked] = useState(false), [pending, setPending] = useState<VariantCorrectionPending | null>(null), [result, setResult] = useState<VariantCorrectionResult | null>(null);
  const [activity, setActivity] = useState<Activity>('idle'), [checked, setChecked] = useState(false), [retryReady, setRetryReady] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const dialog = useRef<HTMLDialogElement>(null), firstInput = useRef<HTMLInputElement>(null), resultHeading = useRef<HTMLHeadingElement>(null), opener = useRef<HTMLElement | null>(null);
  const mounted = useRef(false), generation = useRef(0), controller = useRef<AbortController | null>(null), inFlight = useRef<Ticket | null>(null), held = useRef<VariantCorrectionPending | null>(null);
  const rejected = useRef<{ expected: VariantCorrectionPending; value: VariantCorrectionRejection } | null>(null), retiredKey = useRef<string | null>(null);
  const confirmed = useRef<VariantCorrectionResult | null>(null), cleanupFailed = useRef(false), notifiedKey = useRef<string | null>(null), dispatched = useRef(false);
  const busy = activity !== 'idle', conflicted = pending?.hold === 'conflict';
  const fieldsDisabled = !ready || blocked || busy || !!result || !!conflicted;
  const submitDisabled = fieldsDisabled || !review || (!!pending && (!checked || !retryReady));
  function owns(expected: Ownership) {
    const current = live.current;
    return mounted.current && expected.owner === current.owner && expected.actorId === current.actorId && expected.productId === current.productId && expected.variantId === current.variantId && expected.scope === current.scope && expected.isCurrent();
  }
  function current(ticket: Ticket) { return owns(ticket.ownership) && !ticket.abort.signal.aborted && ticket.token === generation.current; }
  function guardedStorage(expected: Ownership, ticket?: Ticket): Pick<Storage, 'getItem' | 'setItem'> {
    const check = () => { if (!owns(expected) || ticket && !current(ticket)) throw new Error('VARIANT_CORRECTION_OWNER_CHANGED'); };
    return { getItem(key) { check(); return sessionStorage.getItem(key); }, setItem(key, value) { check(); sessionStorage.setItem(key, value); } };
  }
  function begin(next: Exclude<Activity, 'idle'>): Ticket | null {
    if (inFlight.current || !allowed || !owns(ownership)) return null;
    controller.current?.abort(); const ticket: Ticket = { ownership, token: ++generation.current, abort: new AbortController(), callbacks: { onClose, onConfirmed, onSessionExpired } };
    controller.current = ticket.abort; inFlight.current = ticket; setActivity(next); setError(''); setNotice(''); return ticket;
  }
  function end(ticket: Ticket) { if (inFlight.current === ticket && current(ticket)) { inFlight.current = null; setActivity('idle'); } }
  function keep(ticket: Ticket, saved: VariantCorrectionPending | null) { if (current(ticket)) { held.current = saved; setPending(saved); } }
  function requireReview(ticket: Ticket, saved: VariantCorrectionPending, conflict = false) {
    if (!current(ticket)) return; setChecked(false); setRetryReady(false);
    try { keep(ticket, holdVariantCorrectionPending(saved, conflict ? 'conflict' : 'review', guardedStorage(ticket.ownership, ticket))); }
    catch { if (current(ticket)) { keep(ticket, { ...saved, hold: conflict || saved.hold === 'conflict' ? 'conflict' : 'review' }); setBlocked(true); } }
  }
  function ownPending(ticket: Ticket, saved: VariantCorrectionPending) {
    if (!current(ticket)) throw new Error('VARIANT_CORRECTION_OWNER_CHANGED');
    const actual = readVariantCorrectionPending(actor, target, guardedStorage(ticket.ownership, ticket));
    const cleaned = actual === null && cleanupFailed.current && (confirmed.current?.idempotencyKey === saved.key && confirmed.current.actorId === saved.actorId && confirmed.current.variantId === saved.variantId && confirmed.current.productId === saved.productId || samePending(rejected.current?.expected ?? null, saved));
    if (!samePending(actual, saved) && !cleaned) throw new Error('VARIANT_CORRECTION_REFERENCE_CHANGED');
  }
  function sessionFailure(ticket: Ticket, failure: unknown) {
    if (!current(ticket) || !(failure instanceof ApiError) || ![401, 403].includes(failure.status)) return false;
    ticket.abort.abort(); ++generation.current; if (owns(ticket.ownership)) ticket.callbacks.onSessionExpired(); return true;
  }
  async function accept(ticket: Ticket, value: VariantCorrectionResult, saved: VariantCorrectionPending) {
    if (!current(ticket)) return; confirmed.current = value; setResult(value); setChecked(false); setRetryReady(false);
    try {
      completeVariantCorrectionPending(saved, guardedStorage(ticket.ownership, ticket)); if (!current(ticket)) return;
      cleanupFailed.current = false; keep(ticket, null); setBlocked(false);
    } catch {
      if (!current(ticket)) return; cleanupFailed.current = true; keep(ticket, saved); setBlocked(true);
      setError('Düzeltme sunucuda doğrulandı; korunan kayıt güvenle temizlenemedi. Yeni gönderim kapalı. Aynı kayıtlı sonucu tekrar doğrulayın.');
    }
    if (!current(ticket)) return; setNotice(value.changed ? 'Taslak varyant düzeltmesi kaydedildi ve doğrulandı.' : 'Bilgiler aynıydı; sürümler değişmedi. İşlem doğrulandı.');
    if (notifiedKey.current !== saved.key) {
      notifiedKey.current = saved.key; if (!current(ticket)) return;
      try { await ticket.callbacks.onConfirmed(value); } catch { if (current(ticket)) setError('Düzeltme doğrulandı; katalog yenilenemedi. Listeyi ayrıca yenileyin.'); }
    }
  }
  async function acceptRejection(ticket: Ticket, value: VariantCorrectionRejection, saved: VariantCorrectionPending) {
    if (!current(ticket)) return;
    if (saved.hold === 'conflict') { setNotice('Kesin ret kaydı bulundu; işlem anahtarı çakışması inceleme için korunuyor. Yeni gönderim kapalı.'); return; }
    const retryMissing = cleanupFailed.current && samePending(rejected.current?.expected ?? null, saved);
    rejected.current = { expected: { ...saved }, value };
    try {
      await retireRejectedVariantCorrectionPending(saved, value, guardedStorage(ticket.ownership, ticket), retryMissing); if (!current(ticket)) return;
      cleanupFailed.current = false; retiredKey.current = saved.key; keep(ticket, null); setBlocked(false); setChecked(false); setRetryReady(false); setReview(null);
      setNotice('Önceki düzeltme SKU, barkod veya seçenek çakışması nedeniyle kesin reddedildi; varyant bilgileri değiştirilmedi. Yeni bilgiler göndermeden önce güncel varyantı yenileyin. Girilen alanlar korundu.');
    } catch {
      if (!current(ticket)) return; cleanupFailed.current = true; keep(ticket, saved); setBlocked(true); setChecked(false); setRetryReady(false);
      setError('Kesin ret doğrulandı; korunan kayıt güvenle temizlenemedi. Yeni gönderim kapalı. Aynı kayıtlı sonucu tekrar kontrol edin.');
    }
  }
  async function resolveResult(ticket: Ticket, saved: VariantCorrectionPending) {
    ownPending(ticket, saved); if (!current(ticket)) return;
    const response = await api<unknown>(variantCorrectionPath(target, true), { idempotencyKey: saved.key, signal: ticket.abort.signal }); if (!current(ticket)) return;
    const value = await readVariantCorrectionAttempt(response, saved); if (!current(ticket)) return;
    if (value.state === 'committed') await accept(ticket, value.result, saved);
    else if (value.state === 'rejected') await acceptRejection(ticket, value.rejection, saved);
    else {
      const retained = holdVariantCorrectionPending(saved, saved.hold === 'conflict' ? 'conflict' : 'review', guardedStorage(ticket.ownership, ticket)); if (!current(ticket)) return;
      keep(ticket, retained); setBlocked(false); setChecked(true); setRetryReady(false);
      setNotice('Kayıtlı sonuç henüz doğrulanmadı. Aynı bilgileri yeniden göndermeden önce güncel ürün ve varyant sürümlerini ayrıca inceleyin.');
    }
  }
  async function checkResult(saved = held.current) {
    if (!saved) return; const ticket = begin('checking'); if (!ticket) return;
    try { await resolveResult(ticket, saved); } catch (failure) { if (!current(ticket)) return; requireReview(ticket, saved, failure instanceof ApiError && failure.code === 'IDEMPOTENCY_CONFLICT'); if (!sessionFailure(ticket, failure)) setError(networkMessage(failure)); } finally { end(ticket); }
  }
  async function refreshReview() {
    const saved = held.current; if (blocked || result || saved?.hold === 'conflict' || saved && !checked) return;
    const ticket = begin('reviewing'); if (!ticket) return; setRetryReady(false);
    try {
      if (saved) ownPending(ticket, saved); if (!current(ticket)) return;
      const response = await api<unknown>(`/products/${parent}`, { signal: ticket.abort.signal }); if (!current(ticket)) return;
      const value = readVariantCorrectionReview(response, { productId: parent, variantId: target }); if (!current(ticket)) return;
      setReview(value); setRetryReady(!!saved); setNotice(saved ? 'Güncel sürümler incelendi. Önceki gönderimdeki aynı SKU, barkod ve seçenekleri girerek korunan işlemle devam edin. Form bilgileri saklanmaz.' : 'Güncel sürümler incelendi. Girilen alanlar değiştirilmedi.');
    } catch (failure) { if (current(ticket) && !sessionFailure(ticket, failure)) setError('Güncel ürün, varyant ve sürümler doğrulanamadı. Korunan işlem ve girilen alanlar değiştirilmedi.'); } finally { end(ticket); }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (submitDisabled || !review || held.current && (!checked || !retryReady)) return;
    const ticket = begin('sending'); if (!ticket) return; let saved = held.current, phase: 'intent' | 'journal' | 'network' = 'intent';
    try {
      const intent = buildVariantCorrectionIntent(draft), body = variantCorrectionBody(intent, review.version, review.productVersion), signature = await variantCorrectionSignature(actor, target, intent); if (!current(ticket)) return;
      if (saved && signature !== saved.signature) { setError('Girilen bilgiler korunan gönderimle aynı değil. Önceki SKU, barkod ve seçenekleri aynen girin; farklı bilgiler gönderilmedi.'); return; }
      phase = 'journal'; const existing = readVariantCorrectionPending(actor, target, guardedStorage(ticket.ownership, ticket));
      if (existing && !saved) { keep(ticket, existing); setChecked(false); setRetryReady(false); setError('Bu varyantın korunan işlemi var. Önce kayıtlı sonucu kontrol edin.'); return; }
      if (saved) ownPending(ticket, saved); if (!current(ticket)) return;
      saved = claimVariantCorrectionPending(actor, target, parent, signature, guardedStorage(ticket.ownership, ticket), undefined, retiredKey.current ?? undefined); if (!current(ticket)) return;
      keep(ticket, saved); rejected.current = null; cleanupFailed.current = false; setChecked(false); setRetryReady(false); phase = 'network'; dispatched.current = true;
      const response = await api<unknown>(variantCorrectionPath(target), { method: 'PATCH', body, idempotencyKey: saved.key, signal: ticket.abort.signal }); if (!current(ticket)) return;
      const value = await readVariantCorrectionResult(response, saved); if (!current(ticket)) return; await accept(ticket, value, saved);
    } catch (failure) {
      if (!current(ticket)) return;
      if (phase === 'network' && saved) requireReview(ticket, saved, failure instanceof ApiError && failure.code === 'IDEMPOTENCY_CONFLICT');
      if (phase === 'journal') { setBlocked(true); setError(storageMessage); }
      else if (phase === 'intent') setError('SKU zorunludur (en fazla 100 karakter). Barkod 1–40 harf, rakam, nokta, alt çizgi veya tire içermeli. Seçenek adları en fazla 40, değerleri en fazla 100 karakter olmalı ve adlar tekrarlanmamalı.');
      else if (!sessionFailure(ticket, failure)) setError(networkMessage(failure));
    } finally { end(ticket); }
  }
  async function reloadJournal() {
    const ticket = begin('checking'); if (!ticket) return;
    try {
      const saved = readVariantCorrectionPending(actor, target, guardedStorage(ticket.ownership, ticket)); if (!current(ticket)) return;
      if (held.current && !samePending(saved, held.current)) throw new Error('VARIANT_CORRECTION_REFERENCE_CHANGED');
      if (saved) { keep(ticket, saved); setBlocked(false); await resolveResult(ticket, saved); }
      else if (!dispatched.current && initialProduct) { setReview(readVariantCorrectionReview(initialProduct, { productId: parent, variantId: target })); setReady(true); setBlocked(false); setNotice('Korunan kayıt okunabildi. Yeni gönderim yapılmadı.'); }
      else throw new Error('VARIANT_CORRECTION_REFERENCE_MISSING');
    } catch (failure) { if (current(ticket) && !sessionFailure(ticket, failure)) { setBlocked(true); setError(storageMessage); } } finally { end(ticket); }
  }
  useEffect(() => {
    mounted.current = true; if (!owns(ownership)) return () => { mounted.current = false; };
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; dialog.current?.showModal();
    try {
      if (!allowed) throw new Error('VARIANT_CORRECTION_TARGET_INVALID');
      const saved = readVariantCorrectionPending(actor, target, guardedStorage(ownership)); if (!owns(ownership)) return;
      if (saved && saved.productId !== parent) throw new Error('VARIANT_CORRECTION_PARENT_CHANGED');
      held.current = saved; setPending(saved); setReady(true);
      if (initialProduct) {
        const value = readVariantCorrectionReview(initialProduct, { productId: parent, variantId: target }); if (!owns(ownership)) return;
        setReview(value); if (!saved) setDraft({ sku: value.sku, barcode: value.barcode, options: Object.entries(value.options).map(([key, value]) => ({ key, value })) });
      } else if (!saved) throw new Error('VARIANT_CORRECTION_REFERENCE_MISSING');
      if (saved && !initialProduct) void checkResult(saved); else firstInput.current?.focus();
    } catch { if (owns(ownership)) { setReady(true); setBlocked(true); setError(storageMessage); } }
    return () => { mounted.current = false; ++generation.current; controller.current?.abort(); inFlight.current = null; dialog.current?.close(); };
    // The parent keys each exact selection capture, including same actor/target replacement.
  }, [owner]);
  useEffect(() => { if (ready && !busy && !blocked && !result && owns(ownership)) firstInput.current?.focus({ preventScroll: true }); }, [ready]);
  useEffect(() => { if (result && owns(ownership)) { if (dialog.current) dialog.current.scrollTop = 0; resultHeading.current?.focus({ preventScroll: true }); } }, [result]);
  function close() {
    if (activity === 'sending' || !owns(ownership)) return; ++generation.current; controller.current?.abort(); dialog.current?.close(); if (!owns(ownership)) return;
    const available = (node: HTMLElement | null) => !!node && node.isConnected && !!node.getClientRects().length;
    const liveButton = Array.from(document.querySelectorAll<HTMLButtonElement>('button[data-variant-correction]')).find(button => button.dataset.variantCorrection === target && !button.disabled) ?? null;
    const recovery = Array.from(document.querySelectorAll<HTMLButtonElement>('button[data-variant-correction-pending]')).find(button => button.dataset.variantCorrectionPending === target && !button.disabled) ?? null;
    const fallback = document.querySelector<HTMLButtonElement>('.sidebar nav .nav-item.active');
    const destination = [opener.current, liveButton, recovery, fallback].find(available); if (destination && owns(ownership)) destination.focus({ preventScroll: true }); if (owns(ownership)) onClose();
  }
  function change(field: 'sku' | 'barcode', value: string) { if (owns(ownership) && !fieldsDisabled) setDraft(previous => ({ ...previous, [field]: value })); }
  function option(index: number, field: 'key' | 'value', value: string) { if (owns(ownership) && !fieldsDisabled) setDraft(previous => ({ ...previous, options: previous.options.map((item, at) => at === index ? { ...item, [field]: value } : item) })); }
  if (!isCurrent()) return null;
  return <dialog ref={dialog} className="modal variant-correction-modal" aria-labelledby="variant-correction-title" aria-describedby="variant-correction-summary" onCancel={event => { event.preventDefault(); close(); }}>
    <div className="modal-top"><div><p className="eyebrow">İLK KULLANIM ÖNCESİ</p><h2 id="variant-correction-title">Taslak varyantı düzelt</h2><p id="variant-correction-summary" className="muted">Yalnız hiç kullanılmamış ve yayınlanmamış taslak varyantın SKU, barkod ve seçeneklerini düzeltin. Sunucu stok, satış ve kanal geçmişini ayrıca kontrol eder.</p><small className="mono">Varyant: {variantId}</small></div><button type="button" className="button secondary" onClick={close} disabled={activity === 'sending'}>Kapat</button></div>
    <form onSubmit={event => void submit(event)}><div className="modal-content stack" aria-busy={busy}>
      {!result && <>{review && <div className="variant-correction-review"><p>İncelenen varyant sürümü: <strong>{review.version}</strong> · Ürün sürümü: <strong>{review.productVersion}</strong>. Güncel katalog önceki işlemin tamamlandığını doğrulamaz.</p><dl><div><dt>Güncel SKU</dt><dd>{review.sku}</dd></div><div><dt>Güncel barkod</dt><dd>{review.barcode}</dd></div></dl></div>}
        <fieldset disabled={fieldsDisabled} className="variant-correction-fields"><legend>Düzeltilecek varyant bilgileri</legend><div className="form-grid">
          <label className="field" htmlFor="variant-correction-sku"><span>SKU *</span><input ref={firstInput} id="variant-correction-sku" value={draft.sku} onChange={event => change('sku', event.target.value)} maxLength={100} required autoComplete="off"/></label>
          <label className="field" htmlFor="variant-correction-barcode"><span>Barkod *</span><input id="variant-correction-barcode" value={draft.barcode} onChange={event => change('barcode', event.target.value)} maxLength={40} required autoComplete="off"/></label>
        </div><p className="small">Büyük/küçük harf ve boşluklar aynen korunur. Seçenek adları en fazla 40, değerleri en fazla 100 karakter olabilir; boş seçenek adları ve değerleri desteklenir.</p>
        {draft.options.map((item, index) => <div className="variant-correction-option" key={index}><label className="field" htmlFor={`variant-correction-option-key-${index}`}><span>Seçenek adı {index + 1}</span><input id={`variant-correction-option-key-${index}`} value={item.key} maxLength={40} onChange={event => option(index, 'key', event.target.value)}/></label><label className="field" htmlFor={`variant-correction-option-value-${index}`}><span>Seçenek değeri {index + 1}</span><input id={`variant-correction-option-value-${index}`} value={item.value} maxLength={100} onChange={event => option(index, 'value', event.target.value)}/></label><button type="button" className="button secondary" aria-label={`Seçenek ${index + 1} kaldır`} onClick={() => { if (owns(ownership) && !fieldsDisabled) setDraft(previous => ({ ...previous, options: previous.options.filter((_, at) => at !== index) })); }}>Kaldır</button></div>)}
        <button type="button" className="button secondary" onClick={() => { if (owns(ownership) && !fieldsDisabled) setDraft(previous => ({ ...previous, options: [...previous.options, { key: '', value: '' }] })); }}>Seçenek ekle</button></fieldset>
        <div className="info-note">Varyant kimliği ve bağlı ürün, fiyat, KDV, menşei, stok ve işlem geçmişi korunur. Stok kullanımı veya satış geçmişi bulunan varyantlarda bu işlem kapalıdır.</div></>}
      {pending && !result && <p className="info-note" role="status">{conflicted ? 'Korunan işlem inceleme gerektiriyor. Yeniden gönderim kapalı; kayıtlı sonucu kontrol edin.' : 'Doğrulanmamış işlem korunuyor. Kayıtlı sonucu kontrol edin, sonuç yoksa güncel sürümleri inceleyip önceki aynı SKU, barkod ve seçenekleri girin. Form bilgileri saklanmaz.'}</p>}
      {error && <div className="notice error" role="alert">{error}</div>}{notice && <p className="variant-correction-notice" role="status">{notice}</p>}
      {result && <div className="variant-correction-result"><h3 ref={resultHeading} tabIndex={-1}>Taslak varyant işlemi doğrulandı</h3><p>Bu değerler doğrulanan işlemin ilk kaydıdır. Güncel katalog daha sonra değişmiş olabilir.</p><dl><div><dt>Kaydedilen SKU</dt><dd>{result.before.sku} → {result.after.sku}</dd></div><div><dt>Kaydedilen barkod</dt><dd>{result.before.barcode} → {result.after.barcode}</dd></div><div><dt>Varyant sürümü</dt><dd>{result.before.version} → {result.after.version}</dd></div><div><dt>Ürün sürümü</dt><dd>{result.before.productVersion} → {result.after.productVersion}</dd></div><div className="span-2"><dt>Kaydedilen seçenekler</dt><dd><pre>{JSON.stringify(result.before.options, null, 2)} → {JSON.stringify(result.after.options, null, 2)}</pre></dd></div></dl><p>Varyant: <span className="mono">{result.variantId}</span> · Ürün: <span className="mono">{result.productId}</span></p></div>}
    </div><div className="modal-footer">{!result && <>
      {pending && <button type="button" className="button secondary" disabled={busy} onClick={() => void checkResult()}>Kayıtlı varyant sonucunu kontrol et</button>}
      {blocked && <button type="button" className="button secondary" disabled={busy} onClick={() => void reloadJournal()}>Korunan varyant kaydını yeniden oku</button>}
      <button type="button" className="button secondary" disabled={busy || blocked || !!conflicted || (!!pending && !checked)} onClick={() => void refreshReview()}>{pending ? 'Güncel varyantı yenile ve incele' : 'Güncel varyantı yenile'}</button>
      <button type="submit" className="button primary" disabled={submitDisabled}>{activity === 'sending' ? 'Kaydediliyor…' : pending ? 'Aynı düzeltmeyi yeniden dene' : 'Taslak düzeltmesini kaydet'}</button>
    </>}{result && pending && <button type="button" className="button secondary" disabled={busy} onClick={() => void checkResult()}>Korunan kaydı tekrar doğrula</button>}</div></form>
  </dialog>;
}

export function VariantCorrectionPendingReferences({ owner, actorId, scope, isCurrent, refreshKey, disabled, onOpen }: { owner: object; actorId: string; scope: string; isCurrent: () => boolean; refreshKey: string; disabled: boolean; onOpen: (target: VariantCorrectionTarget) => void }) {
  const headingId = useId(), [nonce, setNonce] = useState(0), [state, setState] = useState<{ owner: object; actorId: string; scope: string; entries: VariantCorrectionPending[]; error: string } | null>(null);
  const live = useRef({ owner, actorId, scope, isCurrent }); live.current = { owner, actorId, scope, isCurrent };
  useEffect(() => {
    const original = { owner, actorId, scope, isCurrent }, current = () => original.owner === live.current.owner && original.actorId === live.current.actorId && original.scope === live.current.scope && original.isCurrent();
    if (!current()) return;
    try { if (!variantCorrectionScope(scope) || scope.split(':')[0] !== actorId) throw new Error('VARIANT_CORRECTION_SCOPE_INVALID'); const entries = listVariantCorrectionPending(actorId); if (current()) setState({ owner, actorId, scope, entries, error: '' }); }
    catch { if (current()) setState({ owner, actorId, scope, entries: [], error: storageMessage }); }
  }, [owner, actorId, scope, refreshKey, nonce]);
  const visible = state?.owner === owner && state.actorId === actorId && state.scope === scope && isCurrent() ? state : null;
  if (!visible || !visible.entries.length && !visible.error) return null;
  function open(saved: VariantCorrectionPending) {
    if (disabled || !isCurrent() || owner !== live.current.owner) return;
    try { if (!samePending(readVariantCorrectionPending(actorId, saved.variantId), saved)) throw new Error('VARIANT_CORRECTION_REFERENCE_CHANGED'); if (isCurrent() && owner === live.current.owner) onOpen({ productId: saved.productId, variantId: saved.variantId }); }
    catch { if (isCurrent() && owner === live.current.owner) setState({ owner, actorId, scope, entries: visible!.entries, error: storageMessage }); }
  }
  return <section className="panel variant-correction-pending" aria-labelledby={headingId}><div className="panel-heading"><div><p className="eyebrow">KORUNAN İŞLEMLER</p><h2 id={headingId}>Korunan taslak varyant düzeltmeleri</h2><p className="muted small">Bu hesaba ait işlem kayıtları. Varyant güncel listede görünmese de kayıtlı sonucu kontrol edebilirsiniz.</p></div></div>
    {visible.error && <div className="notice error" role="alert">{visible.error}<button type="button" className="text-button" disabled={disabled} onClick={() => { if (isCurrent()) setNonce(value => value + 1); }}>Korunan varyant kayıtlarını yeniden oku</button></div>}
    <ul>{visible.entries.map(entry => <li key={entry.variantId}><div><strong className="mono">{entry.variantId}</strong><p>{entry.hold === 'conflict' ? 'İşlem inceleme için korunuyor.' : 'Düzeltme sonucu kontrol edilmeli.'}</p></div><button type="button" className="button secondary" data-variant-correction-pending={entry.variantId} aria-label={`Korunan taslak varyant düzeltmesini aç: ${entry.variantId}`} disabled={disabled} onClick={() => open(entry)}>Kayıtlı sonucu aç</button></li>)}</ul>
  </section>;
}
