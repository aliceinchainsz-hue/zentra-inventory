'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { ListPager } from './staff-lists';
import { useSalesDetail, useSalesReviewList } from './sales-review-list';
import { readSalesStatusSelection, salesReviewScope, salesStatusLabel, salesStatusSelection } from '../lib/sales-review';
import { dateTime, money, statusText } from '../lib/domain';
import './sales-review.css';
import { SaleOperations } from './sale-operations';

export function Orders({ requestedId, scope, refreshKey, busy, onUnauthorized }: { requestedId?: string | null; scope: string; refreshKey: number; busy: boolean; onUnauthorized: () => void }) {
  const canonicalScope = salesReviewScope(scope);
  const statusLabelId = useId();
  const identity = useRef({ scope: canonicalScope, epoch: 0 });
  if (identity.current.scope !== canonicalScope) identity.current = { scope: canonicalScope, epoch: identity.current.epoch + 1 };
  const epoch = identity.current.epoch;
  const [manualBusy,setManualBusy]=useState(false);
  const [filters, setFilters] = useState<{ epoch: number; search: string; status: string | null }>({ epoch, search: '', status: null });
  const currentFilters = filters.epoch === epoch ? filters : { epoch, search: '', status: null };
  const { search, status } = currentFilters;
  const [selection, setSelection] = useState<{ epoch: number; id: string | null }>({ epoch, id: canonicalScope ? requestedId ?? null : null });
  const selectedId = selection.epoch === epoch && canonicalScope ? selection.id : null;
  const request = useRef(requestedId);
  const [controlError, setControlError] = useState({ epoch, message: '' });
  const list = useSalesReviewList({ search, status, scope, refreshKey, busy, onUnauthorized });
  const { items, summary, paging } = list;
  const detailRead = useSalesDetail({ selectedId, scope, refreshKey, busy, onUnauthorized });
  const selected = detailRead.detail;
  const detailHeading = useRef<HTMLHeadingElement | null>(null);
  const listHeading = useRef<HTMLHeadingElement | null>(null);
  const selectedTrigger = useRef<{ epoch: number; id: string; element: HTMLButtonElement } | null>(null);
  useEffect(() => {
    if (filters.epoch !== epoch) setFilters({ epoch, search: '', status: null });
    if (selection.epoch !== epoch) setSelection({ epoch, id: null });
    if (selectedTrigger.current?.epoch !== epoch) selectedTrigger.current = null;
  }, [epoch, filters.epoch, selection.epoch]);
  useEffect(() => {
    if (request.current !== requestedId) {
      request.current = requestedId;
      if (requestedId && canonicalScope) setSelection({ epoch, id: requestedId });
    }
  }, [requestedId, canonicalScope, epoch]);
  useEffect(() => {
    if (!selectedId) return;
    detailHeading.current?.focus({ preventScroll: true });
    detailHeading.current?.scrollIntoView({ block: 'start', behavior: 'auto' });
  }, [selectedId, epoch]);
  function closeDetail() {
    if(manualBusy)return;
    const origin = selectedTrigger.current;
    setSelection({ epoch, id: null });
    if (origin?.epoch === epoch && origin.element.isConnected) origin.element.focus({ preventScroll: true });
    else listHeading.current?.focus({ preventScroll: true });
    selectedTrigger.current = null;
  }
  function selectStatus(value: string) {
    try { setFilters({ epoch, search, status: readSalesStatusSelection(value) }); setControlError({ epoch, message: '' }); }
    catch { setControlError({ epoch, message: 'Durum seçimi doğrulanamadı. Yeniden seçin.' }); }
  }
  const choices = summary?.statuses ?? [];
  const selectedMissing = status !== null && !choices.some(item => item.status === status);
  return <>
    <div className="info-note standalone sales-review-intro">Satış kayıtları, stok etkisi ve manuel fatura/kargo bilgileri birlikte izlenir. Bilinmeyen tutarlar sıfır olarak gösterilmez. Manuel kayıtlar stok hareketi veya sağlayıcı işlemi oluşturmaz.</div>
    <section className="panel sales-review-panel" aria-label="Satış inceleme görünümü">
      <div className="panel-heading"><div><p className="eyebrow">SATIŞ İNCELEMESİ</p><h2 ref={listHeading} tabIndex={-1}>Satış kayıtları</h2></div></div>
      <div className="list-toolbar sales-review-toolbar"><div className="search-box"><input aria-label="Sipariş numarası veya kanal ara" placeholder="Sipariş numarası veya kanal ara…" value={search} maxLength={200} onChange={event => setFilters({ epoch, search: event.target.value, status })}/></div><label className="field sales-review-status"><span id={statusLabelId}>Satış durumu</span><select aria-labelledby={statusLabelId} value={salesStatusSelection(status)} onChange={event => selectStatus(event.target.value)} disabled={busy}><option value={salesStatusSelection(null)}>Tüm durumlar{summary ? ` (${summary.sales})` : ''}</option>{selectedMissing && <option value={salesStatusSelection(status)}>{salesStatusLabel(status!)}</option>}{choices.map(item => <option key={salesStatusSelection(item.status)} value={salesStatusSelection(item.status)} disabled={item.status.length > 200}>{salesStatusLabel(item.status)} ({item.count}){item.status.length > 200 ? ' — yalnızca tüm durumlarda' : ''}</option>)}</select></label><button className="text-button" onClick={paging.refresh} disabled={paging.loading || busy}>{paging.loading ? 'Yükleniyor…' : 'Satışları yenile'}</button></div>
      <p className="muted small sales-review-note">Arama ve durum seçimi tüm satış kayıtlarına uygulanır. Ödendi, web ödeme sonucudur; Doğrulandı, dış kanalda kaydedilen stok etkisidir.</p>
      {summary && <div className="sales-review-counts" role="group" aria-label="Aramayla eşleşen satış durumları"><p><strong>{summary.sales.toLocaleString('tr')}</strong> aramayla eşleşen satış. Durum adetleri sayfalama ve durum seçimi öncesindeki kayıtları kapsar.</p><ul>{summary.statuses.map(item => <li key={salesStatusSelection(item.status)}><span className="sales-status-code">{salesStatusLabel(item.status)}</span><strong>{item.count.toLocaleString('tr')}</strong></li>)}</ul>{summary.statuses.some(item => item.status.length > 200) && <p className="small">200 karakteri aşan durum kodları tüm durumlarda okunabilir; bu kodlarla durum filtresi gönderilemez.</p>}</div>}
      {controlError.epoch === epoch && controlError.message && <p className="notice error" role="alert">{controlError.message}</p>}
      {busy || paging.loading ? <div className="inline-loading" role="status">Satış kayıtları yükleniyor…</div> : paging.error ? null : !items.length ? <div className="empty"><h3>{search || status !== null ? 'Eşleşen satış bulunamadı.' : 'Henüz satış kaydı yok.'}</h3><p>Web ve Trendyol satışları kaydedildikten sonra burada görünür.</p></div> : <div className="table-scroll"><table><thead><tr><th>Sipariş referansı</th><th>Kanal</th><th>Durum</th><th>Tutar</th><th>Oluşturulma</th></tr></thead><tbody>{items.map(item => <tr key={item.id}><td><button className="text-button" data-sale-id={item.id.toLowerCase()} aria-label={`${item.orderNumber ?? item.id} satış ayrıntısını aç`} onClick={event => { selectedTrigger.current = { epoch, id: item.id, element: event.currentTarget }; setSelection({ epoch, id: item.id }); }}>{item.orderNumber ?? item.externalId ?? item.id.slice(0, 8)}</button><small className="mono">{item.id}</small></td><td>{statusText(item.channel)}</td><td className="sales-status-code">{salesStatusLabel(item.status)}</td><td>{item.totalCents == null ? <span className="muted">Bilinmiyor</span> : money(item.totalCents)}</td><td className="nowrap">{dateTime(item.createdAt)}</td></tr>)}</tbody></table></div>}
      <ListPager label="Satışlar" paging={paging} busy={busy}/>
    </section>
    {selectedId && <section className="panel sales-detail-panel" aria-label="Satış ayrıntısı">
      <div className="panel-heading"><div><p className="eyebrow">SATIŞ VE STOK BAĞLANTISI</p><h2 ref={detailHeading} tabIndex={-1}>Satış ayrıntısı</h2><small className="mono">{selectedId}</small></div><div className="heading-actions"><button className="text-button" disabled={busy || detailRead.loading} onClick={detailRead.refresh}>Ayrıntıyı yenile</button><button className="button secondary small-button" disabled={manualBusy} onClick={closeDetail}>Ayrıntıyı kapat</button></div></div>
      {detailRead.error && <div className="notice error inset" role="alert">{detailRead.error}</div>}
      {busy || detailRead.loading ? <div className="inline-loading" role="status">Satış ayrıntısı yükleniyor…</div> : selected && <>
        <dl className="detail-list"><div><dt>Kanal / durum</dt><dd>{statusText(selected.channel)} · <span className="sales-status-code">{salesStatusLabel(selected.status)}</span></dd></div><div><dt>Kaydedilen toplam</dt><dd>{selected.totalCents == null ? 'Bilinmiyor' : money(selected.totalCents)}</dd></div>{selected.expiresAt && <div><dt>Rezervasyon bitişi</dt><dd>{dateTime(selected.expiresAt)}</dd></div>}</dl>
        <div className="info-note">Ad, SKU ve seçenekler güncel katalog eşlemesidir. Web birim fiyatı satış oluşturulurken kaydedilen fiyattır; dış kanal fiyatı son kaydedilen gözlemdir. Bilinmeyen değerler hesaplanarak doldurulmaz.</div>
        {!selected.lines.length ? <div className="inline-loading">Bu satış için kaydedilmiş ürün satırı bulunmuyor.</div> : <div className="table-scroll" role="region" aria-label="Kaydedilen satış satırları" tabIndex={0}><table><thead><tr><th>Ürün / SKU / seçenek</th><th>Kaydedilen adet</th><th>Kaydedilen birim fiyat</th><th>Stoktan düşülen</th><th>Kanal ödeme kontrolü</th><th>Web rezervasyonu</th></tr></thead><tbody>{selected.lines.map(line => <tr key={line.id}><td><strong>{line.productName ?? 'Ürün eşlemesi yok'}</strong><small>{line.sku ?? 'SKU bilinmiyor'} · {Object.values(line.options).filter(Boolean).join(' / ') || 'Standart'}</small><small className="mono">{line.barcode ?? 'Barkod bilinmiyor'}</small>{line.externalLineId && <small>Satır: {line.externalLineId}</small>}</td><td>{line.quantity ?? 'Bilinmiyor'}</td><td>{line.unitPriceCents == null ? 'Bilinmiyor' : money(line.unitPriceCents)}</td><td>{line.appliedQuantity}</td><td>{line.awaitingQuantity}</td><td>{line.reservation ? <><strong>{statusText(line.reservation.status)} · {line.reservation.quantity} adet</strong><small>{dateTime(line.reservation.expiresAt)}</small></> : 'Web rezervasyonu yok'}</td></tr>)}</tbody></table></div>}
        <SaleOperations key={`${canonicalScope}:${selectedId}`} saleId={selectedId} actorId={canonicalScope!.split(':')[0]} isAdmin={canonicalScope!.endsWith(':admin')} isCurrent={()=>identity.current.epoch===epoch&&identity.current.scope===canonicalScope} onUnauthorized={onUnauthorized} onBusy={setManualBusy}/>
        <div className="section-heading"><h3>İlgili stok hareketleri</h3></div>
        {!selected.movements.length ? <div className="inline-loading">Bu satışla ilişkilendirilmiş stok hareketi yok.</div> : <div className="table-scroll" role="region" aria-label="Satışla ilişkili stok hareketleri" tabIndex={0}><table><thead><tr><th>Ürün / SKU</th><th>Hareket</th><th>Bakiye değişimi</th><th>Rezervasyon / tahsis değişimi</th><th>Referans</th><th>Zaman</th></tr></thead><tbody>{selected.movements.map(movement => <tr key={movement.id}><td><strong>{movement.productName}</strong><small>{movement.sku}</small></td><td>{statusText(movement.kind)}</td><td>{movement.delta}</td><td>Web: {movement.reservedDelta ?? 0} · Kanal: {movement.allocatedDelta ?? 0}</td><td><small className="mono">{movement.reference ?? '—'}</small></td><td className="nowrap">{dateTime(movement.createdAt)}</td></tr>)}</tbody></table></div>}
      </>}
    </section>}
  </>;
}
