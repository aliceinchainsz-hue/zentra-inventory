'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError } from '../lib/api';
import { dateTime, statusText } from '../lib/domain';
import { addReceiptLine, buildReceiptBody, lookupPath, readReceiptLookup, readReceiptRecovery, readReceiptResult, receiptIntent, receiptSignature, type LookupKind, type ReceiptBody, type ReceiptDraftLine, type ReceiptResult } from '../lib/receipt-contract';
import { claimReceiptPending, completeReceiptPending, readReceiptPending, requireReceiptReview, type ReceiptPending } from '../lib/receipt-journal';
import './goods-receipt.css';

type Review = { body: ReceiptBody; signature: string };
type Attempt = { body: ReceiptBody; pending: ReceiptPending };

export function GoodsReceipt({ actorId, active, disabled = false, onConfirmed, onSessionExpired }: {
  actorId: string; active: boolean; disabled?: boolean; onConfirmed: (receipt: ReceiptResult) => Promise<void>; onSessionExpired: () => void;
}) {
  const [open, setOpen] = useState(false), [ready, setReady] = useState(false), [journalBlocked, setJournalBlocked] = useState(false);
  const [pending, setPending] = useState<ReceiptPending | null>(null);
  const [rows, setRows] = useState<ReceiptDraftLine[]>([]), [reason, setReason] = useState('');
  const [kind, setKind] = useState<'sku' | 'barcode'>('barcode'), [query, setQuery] = useState('');
  const [review, setReview] = useState<Review | null>(null), [attempt, setAttempt] = useState<Attempt | null>(null);
  const [guardRequired, setGuardRequired] = useState(false), [result, setResult] = useState<ReceiptResult | null>(null);
  const [sending, setSending] = useState(false), [preparing, setPreparing] = useState(false), [checking, setChecking] = useState(false), [lookupBusy, setLookupBusy] = useState(false);
  const [error, setError] = useState(''), [notice, setNotice] = useState('');
  const mounted = useRef(false), writeInFlight = useRef(false), readInFlight = useRef(false);
  const rowsRef = useRef<ReceiptDraftLine[]>([]);
  const dialog = useRef<HTMLDialogElement>(null), trigger = useRef<HTMLButtonElement>(null), scanInput = useRef<HTMLInputElement>(null), reviewHeading = useRef<HTMLHeadingElement>(null);
  const lookupGeneration = useRef(0), lookupAbort = useRef<AbortController | null>(null), recoveryAbort = useRef<AbortController | null>(null), hasOpened = useRef(false);
  const busy = sending || preparing || checking;
  const locked = busy || disabled || journalBlocked || !!review || !!attempt || !!pending?.reviewRequired || !!result;

  useEffect(() => {
    mounted.current = true;
    try { setPending(readReceiptPending(actorId)); }
    catch (failure) { setJournalBlocked(true); setError(failure instanceof Error ? failure.message : 'Kurtarma kaydı okunamadı.'); }
    setReady(true);
    return () => { mounted.current = false; ++lookupGeneration.current; lookupAbort.current?.abort(); recoveryAbort.current?.abort(); };
  }, [actorId]);
  useEffect(() => {
    if (!open) {
      if (hasOpened.current) {
        const target = trigger.current ?? document.querySelector<HTMLButtonElement>('.sidebar nav .nav-item.active');
        target?.focus({ preventScroll: true });
      }
      return;
    }
    hasOpened.current = true;
    const element = dialog.current; element?.showModal();
    if (!pending && !journalBlocked && !result) scanInput.current?.focus();
    return () => element?.close();
  }, [open]);
  useEffect(() => { if (review) reviewHeading.current?.focus({ preventScroll: true }); }, [review]);

  function cancelLookup() { ++lookupGeneration.current; lookupAbort.current?.abort(); setLookupBusy(false); }
  function replaceRows(next: ReceiptDraftLine[]) { rowsRef.current = next; setRows(next); }
  function close() { if (busy) return; cancelLookup(); setOpen(false); }
  function changeQuery(value: string) { cancelLookup(); setQuery(value); setError(''); }
  function changeKind(value: 'sku' | 'barcode') { cancelLookup(); setKind(value); setError(''); }
  function sessionFailure(failure: unknown) { if (failure instanceof ApiError && [401, 403].includes(failure.status)) onSessionExpired(); }

  async function lookup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (locked) return;
    cancelLookup(); const generation = lookupGeneration.current;
    const controller = new AbortController(); lookupAbort.current = controller;
    setLookupBusy(true); setError(''); setNotice('');
    const exact = query, lookupKind: LookupKind = kind;
    try {
      const response = await api<unknown>(lookupPath(lookupKind, exact), { signal: controller.signal });
      const item = readReceiptLookup(response, lookupKind, exact);
      if (controller.signal.aborted || generation !== lookupGeneration.current || !mounted.current) return;
      replaceRows(addReceiptLine(rowsRef.current, item));
      setQuery(''); setNotice(`${item.sku} eklendi. Aynı varyantı yeniden okutmak gelen adedi bir artırır.`);
      scanInput.current?.focus();
    } catch (failure) {
      if (controller.signal.aborted || generation !== lookupGeneration.current || !mounted.current) return;
      sessionFailure(failure); setError(failure instanceof Error ? failure.message : 'Varyant bulunamadı.');
    } finally { if (generation === lookupGeneration.current && mounted.current) setLookupBusy(false); }
  }

  async function prepareReview() {
    if (busy || disabled || journalBlocked || pending?.reviewRequired || result) return;
    setPreparing(true); setError(''); setNotice(''); cancelLookup();
    try {
      const body = buildReceiptBody(rows, reason), signature = await receiptSignature(actorId, receiptIntent(body));
      const saved = readReceiptPending(actorId);
      if (saved && (saved.reviewRequired || saved.signature !== signature)) {
        setPending(saved);
        throw new Error(saved.reviewRequired ? 'Korunan işlem anahtarı inceleme gerektiriyor. Kayıtlı sonucu kontrol edin.' : 'Korunan mal kabulünün gerekçesi ve miktarlarıyla eşleşmiyor. Farklı niyet için yeni anahtar oluşturulmadı.');
      }
      if (!mounted.current) return;
      setPending(saved); setReview({ body, signature }); setGuardRequired(false);
    } catch (failure) { if (mounted.current) setError(failure instanceof Error ? failure.message : 'Mal kabulü incelenemedi.'); }
    finally { if (mounted.current) setPreparing(false); }
  }

  async function acceptResult(receipt: ReceiptResult, saved: ReceiptPending) {
    if (!mounted.current) return;
    setResult(receipt); setReview(null); setGuardRequired(false); setNotice('Mal kabulü doğrulandı. Her satırın stok hareketi aynı kayıtla ilişkilendirildi.');
    try { completeReceiptPending(saved); setPending(null); setAttempt(null); }
    catch (failure) {
      setPending(saved); setJournalBlocked(true);
      setError('Mal kabulü kaydedildi; kurtarma anahtarı temizlenemedi. Yeni mal kabulü kapalı. Kayıtlı sonucu yeniden kontrol edin.');
    }
    try { await onConfirmed(receipt); }
    catch { if (mounted.current) setError(current => current || 'Mal kabulü kaydedildi; listeler yenilenemedi. Kaydı kontrol edip listeleri yenileyin.'); }
  }

  async function confirm() {
    if (writeInFlight.current || busy || disabled || journalBlocked || !review || guardRequired || pending?.reviewRequired || result) return;
    writeInFlight.current = true; setSending(true); setError(''); setNotice('');
    let request: Attempt | null = null;
    try {
      const saved = claimReceiptPending(actorId, review.signature);
      request = { body: review.body, pending: saved };
      setPending(saved); setAttempt(request);
      const response = await api<unknown>('/inventory/receipts', { method: 'POST', body: request.body, idempotencyKey: saved.key });
      const receipt = await readReceiptResult(response, saved);
      await acceptResult(receipt, saved);
    } catch (failure) {
      if (!mounted.current) return;
      sessionFailure(failure);
      if (request && failure instanceof ApiError && failure.code === 'IDEMPOTENCY_CONFLICT') {
        const held = { ...request.pending, reviewRequired: true };
        try { requireReceiptReview(request.pending); } catch { /* Existing pending key remains; the local hold still blocks writes. */ }
        setPending(held); setReview(null);
        setError('Bu işlem anahtarı farklı bilgiye bağlı. Anahtar inceleme için korunuyor; yeni gönderim yapılamaz. Kayıtlı sonucu kontrol edin.');
      } else if (request && failure instanceof ApiError && ['RECEIPT_REVIEW_CHANGED', 'RECEIPT_LIMIT_EXCEEDED'].includes(failure.code ?? '')) {
        setGuardRequired(true); setReview(null);
        setError('Varyant veya stok incelemesi değişti. Aynı gerekçe, miktarlar ve işlem anahtarı korunuyor. İncelemeyi yenileyip yeniden gözden geçirin.');
      } else {
        setError(failure instanceof Error ? failure.message : 'Mal kabulü sonucu doğrulanamadı.');
        try { setPending(readReceiptPending(actorId)); } catch { setJournalBlocked(true); }
      }
    } finally { writeInFlight.current = false; if (mounted.current) setSending(false); }
  }

  async function refreshReview() {
    if (busy || disabled || pending?.reviewRequired || journalBlocked || !attempt || result) return;
    setPreparing(true); setError(''); setNotice(''); cancelLookup();
    const controller = new AbortController(); recoveryAbort.current = controller;
    try {
      const refreshed: ReceiptDraftLine[] = [];
      // Limit each wave; an explicit refresh never dispatches a stock write.
      for (let index = 0; index < attempt.body.lines.length; index += 5) {
        const wave = await Promise.all(attempt.body.lines.slice(index, index + 5).map(async line => {
          const response = await api<unknown>(lookupPath('id', line.variantId), { signal: controller.signal });
          return { item: readReceiptLookup(response, 'id', line.variantId), quantity: String(line.quantity) };
        }));
        refreshed.push(...wave);
      }
      if (!mounted.current || controller.signal.aborted) return;
      const body = buildReceiptBody(refreshed, attempt.body.reason);
      const signature = await receiptSignature(actorId, receiptIntent(body));
      if (signature !== attempt.pending.signature) throw new Error('Yenilenen inceleme korunan mal kabulüyle eşleşmiyor. Gönderim yapılmadı.');
      replaceRows(refreshed); setReason(attempt.body.reason); setAttempt({ ...attempt, body }); setReview(null); setGuardRequired(false);
      setNotice('İnceleme yenilendi. Korunan miktar ve gerekçeyle mal kabulünü yeniden gözden geçirin.');
    } catch (failure) { if (mounted.current && !controller.signal.aborted) { sessionFailure(failure); setError(failure instanceof Error ? failure.message : 'İnceleme yenilenemedi.'); } }
    finally { if (mounted.current) setPreparing(false); }
  }

  async function checkResult() {
    if (readInFlight.current || busy || disabled || !pending) return;
    readInFlight.current = true; setChecking(true); setError(''); setNotice(''); cancelLookup();
    const saved = pending, controller = new AbortController(); recoveryAbort.current = controller;
    try {
      const response = await api<unknown>('/inventory/receipts/attempt', { idempotencyKey: saved.key, signal: controller.signal });
      const recovered = await readReceiptRecovery(response, saved);
      if (controller.signal.aborted || !mounted.current) return;
      if (recovered.state === 'committed') { setJournalBlocked(false); await acceptResult(recovered.result, saved); }
      else setNotice('Kayıtlı sonuç henüz doğrulanmadı. İşlem devam ediyor olabilir; anahtar korunuyor. Yeni mal kabulü açılmadı.');
    } catch (failure) {
      if (!controller.signal.aborted && mounted.current) {
        sessionFailure(failure);
        setError(failure instanceof ApiError && failure.status === 404 ? 'Kayıt bulunamadı; bu yanıt işlemin daha sonra tamamlanamayacağını kanıtlamaz. Anahtar korunuyor.' : failure instanceof Error ? failure.message : 'Kayıtlı sonuç doğrulanamadı.');
      }
    } finally { readInFlight.current = false; if (mounted.current) setChecking(false); }
  }

  function startNew() {
    if (busy || pending || journalBlocked) return;
    replaceRows([]); setReason(''); setQuery(''); setReview(null); setAttempt(null); setGuardRequired(false); setResult(null); setError(''); setNotice('');
    queueMicrotask(() => scanInput.current?.focus());
  }

  if (!active && !open && !pending && !journalBlocked && !result) return null;
  return <section className="receipt-launch" aria-label="Mal kabulü">
    <div><strong>{pending || journalBlocked ? 'Mal kabulü kontrol bekliyor' : 'Gelen ürünleri birlikte kaydedin'}</strong><p>{pending ? 'Sonucu doğrulanmamış kayıt korunuyor. Yeni bir mal kabulü göndermeden önce kontrol edin.' : 'SKU veya barkodla en fazla 30 varyant, ortak gerekçe ve tek kayıt.'}</p></div>
    <button ref={trigger} className="button secondary" disabled={disabled || !ready || busy} onClick={() => setOpen(true)}>{pending || journalBlocked ? 'Mal kabulünü kontrol et' : result ? 'Son mal kabulünü görüntüle' : 'Mal kabulü başlat'}</button>
    {open && <dialog className="modal receipt-modal" ref={dialog} aria-labelledby="goods-receipt-title" onCancel={event => { event.preventDefault(); close(); }}>
      <div className="modal-top"><div><p className="eyebrow">DEPO · MAL KABULÜ</p><h2 id="goods-receipt-title">Gelen adetleri kaydedin.</h2><p className="muted">Pozitif stok girişi. Mevcut rezervasyon, kanal tahsisi ve güvenlik payı korunur.</p></div><button className="icon-button" aria-label="Mal kabulünü kapat" onClick={close} disabled={busy}>×</button></div>
      <div className="modal-content stack">
        {pending && !result && <div className="info-note" role="status">{pending.reviewRequired ? 'İşlem anahtarı inceleme için korunuyor. Yeni gönderim kapalı.' : attempt ? 'Gerekçe ve miktarlar korunan işleme bağlı. Yanıt kaybolduysa aynı anahtarla devam edin.' : 'F5 sonrası işlem anahtarı korundu. Önce sonucu kontrol edin; henüz doğrulanmadıysa aynı varyant, miktar ve gerekçeyi yeniden girerek devam edebilirsiniz. Form bilgileri kaydedilmez.'}<button type="button" className="text-button" onClick={() => void checkResult()} disabled={busy || disabled}>Kayıtlı sonucu kontrol et</button></div>}
        {error && <div className="notice error" role="alert">{error}</div>}
        {notice && <div className="notice" role="status">{notice}</div>}
        {!result && <>
          {!review && <><form className="receipt-lookup" onSubmit={event => void lookup(event)}><label className="field"><span>Arama türü</span><select value={kind} onChange={event => changeKind(event.target.value as 'sku' | 'barcode')} disabled={locked}><option value="barcode">Barkod</option><option value="sku">SKU</option></select></label><label className="field"><span>{kind === 'barcode' ? 'Barkodu okutun veya girin' : 'SKU girin'}</span><input ref={scanInput} value={query} onChange={event => changeQuery(event.target.value)} maxLength={kind === 'barcode' ? 40 : 100} autoComplete="off" spellCheck={false} disabled={locked}/><small>Büyük/küçük harf, baştaki sıfırlar ve boşluklar birebir korunur.</small></label><button className="button secondary" disabled={locked || lookupBusy}>{lookupBusy ? 'Aranıyor…' : 'Varyantı ekle'}</button></form>
            <div className="receipt-draft-status" role="status">{rows.length} / 30 farklı varyant</div>
            {!rows.length ? <p className="muted">İlk varyantı ekleyin. Aynı varyantı tekrar okutmak gelen adedi bir artırır.</p> : <div className="receipt-lines">{rows.map(row => <article className="receipt-line" key={row.item.variantId}><div><strong>{row.item.productName}</strong><p>{Object.entries(row.item.options).map(([key, value]) => `${key}: ${value || '—'}`).join(' · ') || 'Standart'}</p><small>SKU: <span className="mono">{row.item.sku}</span> · Barkod: <span className="mono">{row.item.barcode}</span></small><small>Satış bakiyesi: {row.item.balance} · Web kullanılabilir: {row.item.available}</small>{(row.item.suspended || row.item.openIssues.count > 0) && <small className="danger-text">{row.item.openIssues.count} açık sorun · Stok girişi sorunları kendiliğinden kapatmaz.</small>}{row.item.productStatus !== 'active' && <small className="muted">Ürün durumu: {statusText(row.item.productStatus)}. Bu işlem ürünü yayına açmaz.</small>}</div><label className="field"><span>{row.item.sku} gelen adet</span><input value={row.quantity} onChange={event => replaceRows(rowsRef.current.map(line => line.item.variantId === row.item.variantId ? { ...line, quantity: event.target.value } : line))} inputMode="numeric" maxLength={7} disabled={locked}/></label><button type="button" className="text-button danger-text" aria-label={`${row.item.sku} satırını kaldır`} disabled={locked} onClick={() => replaceRows(rowsRef.current.filter(line => line.item.variantId !== row.item.variantId))}>Kaldır</button></article>)}</div>}
            <label className="field"><span>Ortak mal kabulü gerekçesi *</span><textarea value={reason} onChange={event => setReason(event.target.value)} rows={3} maxLength={500} disabled={locked} placeholder="Örn. Kontrol edilen yeni ürün teslimatı."/><small>5–500 karakter. Bütün hareketlere aynı gerekçe kaydedilir.</small></label>
          </>}
          {guardRequired && <div className="info-note"><p>Korunan niyet aynı kalır. Güncel varyant ve stok bilgilerini yenileyip tekrar gözden geçirin.</p><button className="button secondary" onClick={() => void refreshReview()} disabled={busy || disabled}>İncelemeyi yenile</button></div>}
          {review && <div className="receipt-review"><h3 ref={reviewHeading} tabIndex={-1}>Mal kabulünü gözden geçirin</h3><p>{review.body.lines.length} varyant · Toplam {review.body.lines.reduce((sum, line) => sum + line.quantity, 0)} gelen adet</p><div className="receipt-lines">{review.body.lines.map(line => { const item = rows.find(row => row.item.variantId.toLowerCase() === line.variantId)!.item; return <article className="receipt-review-line" key={line.variantId}><div><strong>{item.productName}</strong><small className="mono">{item.sku} · {item.barcode}</small></div><strong>+{line.quantity} adet</strong><span>Satış bakiyesi {item.balance} → {item.balance + line.quantity}</span>{item.suspended && <small className="danger-text">Satış askısı korunur.</small>}</article>; })}</div><p><strong>Ortak gerekçe:</strong> {review.body.reason}</p><p className="muted small">Önce/sonra değerleri inceleme anındadır. Değişiklik olursa gönderim yeniden inceleme ister. Bütün satırlar birlikte kaydedilir.</p></div>}
          <div className="info-note">Satış bakiyesi raftaki fiziksel sayımla aynı değildir. Bu akış gelen adet ekler; rezervasyon, tahsis, satış veya açık sorunun çözümü değildir.</div>
        </>}
        {result && <div className="receipt-result" aria-label="Kaydedilen mal kabulü"><h3>Mal kabulü kaydedildi</h3><p className="mono">{result.receiptId}</p><p>{dateTime(result.createdAt)} · {result.lines.length} varyant · {result.totalQuantity} gelen adet</p><p><strong>Gerekçe:</strong> {result.intent.reason}</p><div className="receipt-lines">{result.lines.map(line => <article className="receipt-review-line" key={line.variantId}><div><strong>{line.productName}</strong><small className="mono">{line.sku} · {line.barcode}</small></div><strong>+{line.quantity} adet</strong><span>Kaydedilen bakiye {line.balanceBefore} → {line.balanceAfter}</span><small>Web kullanılabilir: {line.available} · Açık sorun: {line.openIssues.count}{line.suspended ? ' · Satış askısı korunuyor' : ''}</small></article>)}</div><p className="muted small">Bu değerler doğrulanan mal kabulü anının kaydıdır. Daha sonraki satış ve hareketlerle güncel bakiye değişebilir.</p>{pending && <button className="button secondary" onClick={() => void checkResult()} disabled={busy || disabled}>Kurtarma kaydını yeniden kontrol et</button>}</div>}
      </div>
      <div className="modal-footer"><button type="button" className="button secondary" onClick={close} disabled={busy}>Kapat</button>{result ? <button className="button primary" onClick={startNew} disabled={busy || !!pending || journalBlocked || disabled}>Yeni mal kabulü</button> : review ? <><button className="button secondary" onClick={() => setReview(null)} disabled={busy || !!attempt}>Girişe dön</button><button className="button primary" onClick={() => void confirm()} disabled={busy || disabled || journalBlocked || !!pending?.reviewRequired}>{sending ? 'Kaydediliyor…' : attempt ? 'Aynı mal kabulünü yeniden gönder' : 'Mal kabulünü onayla'}</button></> : <button className="button primary" onClick={() => void prepareReview()} disabled={busy || disabled || journalBlocked || !!pending?.reviewRequired || guardRequired || !rows.length}>{preparing ? 'İnceleniyor…' : 'Mal kabulünü gözden geçir'}</button>}</div>
    </dialog>}
  </section>;
}
