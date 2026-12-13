'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, ApiError } from '../lib/api';
import { readPricePolicy, readSettle, readShortfalls, settleable, shortfallKindText, type StockShortfall } from '../lib/stock-shortfalls';

/** INV-002: open stock shortfalls (sales that happened beyond physical stock). */
export function StockShortfalls({ admin, refreshKey, onUnauthorized, onChanged }: { admin: boolean; refreshKey: number; onUnauthorized: () => void; onChanged?: () => void }) {
  const [items, setItems] = useState<StockShortfall[] | null>(null), [error, setError] = useState(''), [notice, setNotice] = useState(''), [busy, setBusy] = useState(false), [writeOff, setWriteOff] = useState<StockShortfall | null>(null), [expanded, setExpanded] = useState(false);
  const fail = useCallback((failure: unknown) => { if (failure instanceof ApiError && [401, 403].includes(failure.status)) { onUnauthorized(); return; } setError(failure instanceof Error ? failure.message : 'İşlem tamamlanamadı.'); }, [onUnauthorized]);
  const load = useCallback(async () => { setError(''); try { setItems(readShortfalls(await api<unknown>('/inventory/shortfalls'))); } catch (failure) { fail(failure); } }, [fail]);
  // Read on demand: the list is fetched only after the panel is opened (and on refresh while open).
  useEffect(() => { if (expanded) void load(); }, [expanded, load, refreshKey]);
  async function settle(item: StockShortfall) {
    if (busy) return; setBusy(true); setNotice(''); setError('');
    try { const r = readSettle(await api<unknown>('/inventory/shortfalls/' + item.id + '/settle', { method: 'POST', body: {} })); setNotice(r.settled ? r.settled + ' adet açık mevcut stokla kapatıldı; kalan açık: ' + r.open + '.' : 'Kapatılacak fiziksel stok yok. Önce mal kabulü yapın.'); await load(); onChanged?.(); }
    catch (failure) { fail(failure); } finally { setBusy(false); }
  }
  async function submitWriteOff(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!writeOff || busy) return; const reason = String(new FormData(event.currentTarget).get('reason') ?? '').trim();
    setBusy(true); setError('');
    try { await api('/inventory/issues/' + writeOff.id + '/resolve', { method: 'POST', body: { reason, writeOff: true } }); setNotice('Açık gerekçeyle silindi ve inceleme kapatıldı.'); setWriteOff(null); await load(); onChanged?.(); }
    catch (failure) { fail(failure); } finally { setBusy(false); }
  }
  const open = items?.filter(item => item.open > 0) ?? [];
  return <section className="panel stock-shortfalls" aria-labelledby="stock-shortfalls-title">
    <div className="panel-heading"><div><p className="eyebrow">STOK AÇIKLARI</p><h2 id="stock-shortfalls-title">Stoktan fazla gerçekleşmiş satışlar</h2></div><div><button type="button" className="button secondary" aria-expanded={expanded} aria-controls="stock-shortfalls-body" onClick={() => setExpanded(value => !value)}>{expanded ? 'Stok açıklarını gizle' : 'Stok açıklarını göster'}</button>{expanded && <> <button type="button" className="button secondary" disabled={busy} onClick={() => void load()}>Yenile</button></>}</div></div>
    {expanded && <div id="stock-shortfalls-body">
    <p className="info-note">Fiziksel stok hiçbir zaman eksiye düşmez. Pazaryerinde ya da web sitesinde zaten gerçekleşmiş satış stoktan fazlaysa eksik miktar burada açık kayıt olarak tutulur ve varyant satışa kapatılır. Mal kabulünden sonra <strong>Stoktan kapat</strong> ile açığı kapatın.</p>
    {error && <p role="alert" className="error">{error}</p>}{notice && <p role="status" className="notice">{notice}</p>}
    {items === null ? <p>Yükleniyor…</p> : open.length === 0 ? <p className="empty">Açık stok açığı yok.</p> :
      <table><thead><tr><th>Ürün / SKU</th><th>Kaynak</th><th>Açık</th><th>Kapatılan</th><th>Fiziksel stok</th><th>Tarih</th>{admin && <th>İşlem</th>}</tr></thead>
        <tbody>{open.map(item => <tr key={item.id}><td><strong>{item.productName}</strong><br /><code>{item.sku}</code></td><td>{shortfallKindText[item.kind] ?? item.kind}</td><td>{item.open}</td><td>{item.settled} / {item.quantity}</td><td>{item.balance}</td><td>{new Date(item.createdAt).toLocaleString('tr-TR')}</td>
          {admin && <td><button type="button" className="button primary" disabled={busy || settleable(item) === 0} title={settleable(item) === 0 ? 'Önce mal kabulü yapın' : undefined} onClick={() => void settle(item)}>Stoktan kapat ({settleable(item)})</button> <button type="button" className="button secondary" disabled={busy} onClick={() => setWriteOff(item)}>Gerekçeyle sil</button></td>}</tr>)}</tbody></table>}
    {writeOff && <form className="write-off" onSubmit={e => void submitWriteOff(e)}><label>Silme gerekçesi ({writeOff.sku}, {writeOff.open} adet)<textarea name="reason" required minLength={10} maxLength={500} /></label><button className="button primary" disabled={busy}>Açığı sil ve kapat</button> <button type="button" className="button secondary" disabled={busy} onClick={() => setWriteOff(null)}>Vazgeç</button></form>}
    </div>}
  </section>;
}

/** INV-005: per-variant Trendyol price policy toggle for the price editor. */
export function TrendyolPricePolicy({ variantId, linked: initial, managed, onChanged, onUnauthorized }: { variantId: string; linked: boolean; managed: boolean; onChanged?: () => void; onUnauthorized: () => void }) {
  const [linked, setLinked] = useState(initial), [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  if (managed) return <p className="info-note">Yönetilen kanal ürünü: Trendyol fiyatı her zaman web fiyatına bağlıdır.</p>;
  async function change(next: boolean) {
    if (busy) return; setBusy(true); setMessage('');
    try { const r = readPricePolicy(await api<unknown>('/variants/' + variantId + '/trendyol-price-policy', { method: 'PATCH', body: { linked: next } }), variantId, next); setLinked(r.linked); setMessage(r.linked ? (r.priceJobId ? 'Trendyol fiyatı web fiyatına bağlandı; bir fiyat işi kuyruğa alındı.' : 'Trendyol fiyatı web fiyatına bağlı.') : 'Trendyol fiyatı bağımsız; web fiyatı değişince Trendyol fiyatı değişmez.'); onChanged?.(); }
    catch (failure) { if (failure instanceof ApiError && [401, 403].includes(failure.status)) onUnauthorized(); else setMessage(failure instanceof Error ? failure.message : 'Politika değiştirilemedi.'); }
    finally { setBusy(false); }
  }
  return <fieldset className="price-policy"><legend>Trendyol fiyat politikası</legend>
    <label><input type="radio" name={'policy-' + variantId} checked={linked} disabled={busy} onChange={() => void change(true)} /> Web fiyatına bağlı</label>
    <label><input type="radio" name={'policy-' + variantId} checked={!linked} disabled={busy} onChange={() => void change(false)} /> Bağımsız</label>
    {message && <p role="status">{message}</p>}</fieldset>;
}
