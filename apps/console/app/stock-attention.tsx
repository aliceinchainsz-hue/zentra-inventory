'use client';

import { useId, useState } from 'react';
import type { StockHistoryIdentity } from '../lib/stock-history';
import { STOCK_STATES, type StockState } from '../lib/stock-attention';
import { ListPager } from './staff-lists';
import { useStockAttentionList } from './stock-attention-list';

const labels: Record<StockState, string> = { all: 'Tüm varyantlar', unavailable: 'Web kullanılabilir adet yok', suspended: 'Askıda', deficit: 'Kapasite açığı' };
const status = { draft: 'Taslak', active: 'Aktif', archived: 'Arşivde' };
const number = (value: number) => value.toLocaleString('tr');

export function StockAttention({ scope, refreshKey, busy, onUnauthorized, onOpenHistory }: {
  scope: string; refreshKey: number; busy: boolean; onUnauthorized: () => void;
  onOpenHistory: (identity: StockHistoryIdentity, trigger: HTMLElement) => void;
}) {
  const [search, setSearch] = useState('');
  const [state, setState] = useState<StockState>('all');
  const id = useId();
  const list = useStockAttentionList({ scope, search, state, refreshKey, busy, onUnauthorized });
  return <section className="panel stock-attention" aria-labelledby={`${id}-heading`} aria-busy={list.paging.loading || busy}>
    <div className="panel-heading"><div><p className="eyebrow">GÜNCEL STOK</p><h2 id={`${id}-heading`}>Stok görünümü</h2></div></div>
    <div className="stock-attention-controls">
      <label className="stock-attention-search" htmlFor={`${id}-search`}>Stokta ara
        <input id={`${id}-search`} type="search" value={search} maxLength={200} disabled={busy}
          placeholder="Ürün, SKU veya barkod" aria-describedby={`${id}-search-hint`} onChange={event => setSearch(event.target.value)}/>
      </label>
      <p id={`${id}-search-hint`} className="muted small">Ürün adı, marka, kategori, SKU veya barkod ile arayın.</p>
      <div className="stock-attention-filters" role="group" aria-label="Stok durumu">
        {STOCK_STATES.map(filter => <button type="button" key={filter} aria-pressed={state === filter} disabled={busy}
          onClick={() => setState(filter)}><span>{labels[filter]}</span><strong>{list.summary ? number(list.summary[filter === 'all' ? 'variants' : filter]) : '—'}</strong></button>)}
      </div>
      <p className="stock-attention-note">Sayılar, aramanızla eşleşen tüm varyantları kapsar. Askıdaki ve kapasite açığı olan varyantlar web kullanılabilir adedi olmayan gruba da girer; sayılar örtüşür.</p>
      <p className="stock-attention-note">Web kullanılabilir adet stok kapasitesidir. Ürün durumu ve web yayını, satışa açık olmasını ayrıca belirler.</p>
      <p className="stock-attention-note">Bu değerler güncel stok durumudur. Hareketlerdeki işlem sonrası bakiye, işlemin yapıldığı andaki kayıttır. Satış bakiyesinden kesinleşmiş satışlar düşülmüştür; raftaki fiziksel adet farklı olabilir.</p>
    </div>
    {busy ? <p className="staff-list-loading" role="status">İşlem tamamlanınca stok görünümü yenilenecek.</p>
      : list.paging.loading ? <p className="staff-list-loading" role="status">Stok görünümü yükleniyor…</p>
      : list.paging.error ? null : list.items.length === 0 ? <div className="stock-attention-empty">
        <h3>{search || state !== 'all' ? 'Bu arama ve durum için varyant bulunamadı.' : 'Henüz stok kaydı yok.'}</h3>
        <p>{search || state !== 'all' ? 'Aramayı veya stok durumunu değiştirerek tekrar inceleyin.' : 'Katalogdaki varyantların güncel stok durumu burada görünecek.'}</p>
      </div> : <div className="stock-attention-rows">{list.items.map(row => <article className="stock-attention-row" key={row.id}>
        <div className="stock-attention-identity"><div><h3>{row.productName}</h3><p>{Object.values(row.options).filter(Boolean).join(' / ') || 'Standart'}</p></div>
          <span className="stock-attention-status">{status[row.productStatus]}</span></div>
        <div className="stock-attention-codes"><span><b>SKU</b> {row.sku}</span><span><b>Barkod</b> {row.barcode || 'Belirtilmedi'}</span></div>
        <div className="stock-attention-flags">{row.suspended && <span>Yeni satışa askıda</span>}{row.capacityGap > 0 && <span>Kapasite açığı var</span>}</div>
        <dl className="stock-attention-quantities">{[
          ['Satış bakiyesi', row.balance], ['Web rezervasyonu', row.reserved], ['Kanal tahsisi', row.allocated],
          ['Güvenlik stoğu', row.safety], ['Web kullanılabilir adet', row.available], ['Kapasite açığı', row.capacityGap],
        ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{number(value as number)}</dd></div>)}</dl>
        <button type="button" className="text-button stock-attention-history" data-stock-history-variant={row.id.toLowerCase()}
          aria-label={`${row.sku} varyantının stok hareketlerini göster`} disabled={busy}
          onClick={event => onOpenHistory({ variantId: row.id.toLowerCase(), productName: row.productName, sku: row.sku, barcode: row.barcode, options: row.options }, event.currentTarget)}>Bu varyantın hareketleri</button>
      </article>)}</div>}
    <ListPager label="Stok görünümü" paging={list.paging} busy={busy}/>
  </section>;
}
