'use client';

import { useEffect, useRef, useState } from 'react';
import { dateTime } from '../lib/domain';
import { receiptHistoryId, receiptHistoryScope, type ReceiptHistory, type ReceiptHistorySelection } from '../lib/receipt-history';
import { fetchReceiptHistory, ReceiptHistoryReadError } from '../lib/receipt-history-read';
import type { IssueSummary } from '../lib/receipt-contract';
import './receipt-history.css';

export function ReceiptHistoryDialog({ selection, scope, onClose, onSessionExpired }: {
  selection: ReceiptHistorySelection; scope: string; onClose: () => void; onSessionExpired: () => void;
}) {
  const [item, setItem] = useState<ReceiptHistory | null>(null), [error, setError] = useState(''), [loading, setLoading] = useState(true), [retry, setRetry] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null), heading = useRef<HTMLHeadingElement>(null), generation = useRef(0), abort = useRef<AbortController | null>(null);
  const callbacks = useRef({ onClose, onSessionExpired }); callbacks.current = { onClose, onSessionExpired };
  const allowed = selection.scope === scope && receiptHistoryScope(scope) && receiptHistoryId(selection.id);

  useEffect(() => {
    if (!allowed) return;
    const element = dialog.current; element?.showModal(); heading.current?.focus({ preventScroll: true });
    return () => { ++generation.current; abort.current?.abort(); element?.close(); };
  }, [allowed, selection.id, scope]);
  useEffect(() => {
    ++generation.current; abort.current?.abort();
    if (!allowed) return;
    const current = generation.current, controller = new AbortController(); abort.current = controller;
    setLoading(true); setError(''); setItem(null);
    void fetchReceiptHistory(selection.id, scope, { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted && current === generation.current) setItem(value);
    }).catch(failure => {
      if (controller.signal.aborted || current !== generation.current) return;
      if (failure instanceof ReceiptHistoryReadError && [401, 403].includes(failure.status)) {
        ++generation.current; controller.abort(); callbacks.current.onClose(); callbacks.current.onSessionExpired(); return;
      }
      setError(failure instanceof ReceiptHistoryReadError ? failure.message : 'Geçmiş kayıt doğrulanamadı.');
    }).finally(() => { if (!controller.signal.aborted && current === generation.current) setLoading(false); });
    return () => { ++generation.current; controller.abort(); };
  }, [allowed, selection.id, scope, retry]);

  function close() {
    ++generation.current; abort.current?.abort(); dialog.current?.close(); callbacks.current.onClose();
    if (!allowed) return;
    const trigger = selection.trigger;
    const fallback = document.querySelector<HTMLElement>('.sidebar nav .nav-item.active');
    (trigger?.isConnected ? trigger : fallback)?.focus({ preventScroll: true });
  }
  if (!allowed) return null;
  return <dialog ref={dialog} className="modal receipt-history-modal" aria-labelledby="receipt-history-title" aria-describedby="receipt-history-description" onCancel={event => { event.preventDefault(); close(); }}>
    <div className="modal-top"><div><p className="eyebrow">KAYITLI MAL KABULÜ</p><h2 ref={heading} id="receipt-history-title" tabIndex={-1}>Mal kabulü geçmişi</h2><p id="receipt-history-description" className="muted">İşlem anında kaydedilen tarihsel değerlerdir. Güncel stok bakiyesini göstermez.</p></div><button type="button" className="button secondary" onClick={close}>Kapat</button></div>
    <div className="modal-content" aria-busy={loading}>
      <p className="receipt-history-reference mono">Kayıt: {selection.id}</p>
      {loading && <p role="status">Mal kabulü geçmişi okunuyor…</p>}
      {error && <div className="notice error" role="alert"><p>{error}</p><button type="button" className="button secondary" onClick={() => setRetry(value => value + 1)}>Kaydı yeniden oku</button></div>}
      {item?.receiptId === selection.id && <><dl className="receipt-history-summary"><div><dt>Kayıt zamanı</dt><dd><time dateTime={item.createdAt}>{dateTime(item.createdAt)} · İstanbul</time></dd></div><div><dt>Kaydedilen toplam</dt><dd>{item.lines.length} varyant · {item.totalQuantity.toLocaleString('tr-TR')} gelen adet</dd></div></dl><section className="receipt-history-reason" aria-label="Ortak mal kabulü gerekçesi"><h3>Ortak mal kabulü gerekçesi</h3><p>{item.reason}</p></section>
        <div className="receipt-history-lines">{item.lines.map((line, index) => <article key={line.variantId} className="receipt-history-line" aria-labelledby={`receipt-history-line-${index}`}>
          <h3 id={`receipt-history-line-${index}`}>{line.productName}</h3><p className="mono">SKU: {line.sku} · Barkod: {line.barcode || '(boş)'}</p>
          <dl className="receipt-history-options" aria-label="Kaydedilen varyant seçenekleri">{Object.entries(line.options).map(([key, value]) => <div key={key}><dt>{key || '(boş anahtar)'}</dt><dd>{value || '(boş)'}</dd></div>)}</dl>
          <p className="receipt-history-balance">Kaydedilen bakiye <strong>{line.balanceBefore} → {line.balanceAfter}</strong> · Gelen adet <strong>+{line.quantity}</strong></p>
          <dl className="receipt-history-stock"><div><dt>Web rezervasyonu (R)</dt><dd>{line.reserved}</dd></div><div><dt>Kanal tahsisi (A)</dt><dd>{line.allocated}</dd></div><div><dt>Güvenlik payı (S)</dt><dd>{line.safety}</dd></div><div><dt>Kaydedilen web kullanılabilir</dt><dd>{line.available}</dd></div><div><dt>Satışa kapalı</dt><dd>{line.suspendedBefore ? 'Evet' : 'Hayır'} → {line.suspended ? 'Evet' : 'Hayır'}</dd></div><div><dt>Stok sürümü</dt><dd>{line.inventoryVersionBefore} → {line.inventoryVersion}</dd></div></dl>
          <div className="receipt-history-issues"><IssueSummaryView label="İşlem öncesi açık sorunlar" summary={line.openIssuesBefore}/><IssueSummaryView label="İşlem sonrası açık sorunlar" summary={line.openIssues}/></div>
          <p className="receipt-history-reference mono">Varyant: {line.variantId}<br/>Stok hareketi: {line.movementId}</p>
        </article>)}</div></>}
    </div>
  </dialog>;
}

function IssueSummaryView({ label, summary }: { label: string; summary: IssueSummary }) {
  return <div role="group" aria-label={label}><h4>{label}: {summary.count}</h4>{summary.kinds.length > 0 ? <ul>{summary.kinds.map(kind => <li key={kind}>{kind || '(boş tür)'}</li>)}</ul> : <p>Yok</p>}</div>;
}
