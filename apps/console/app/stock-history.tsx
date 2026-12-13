'use client';

import { ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { Movement, statusText } from '../lib/domain';
import { STOCK_MOVEMENT_KINDS, stockHistoryFilters, stockHistoryIdentity, stockHistoryScope, type MovementFilters, type StockHistoryIdentity } from '../lib/stock-history';
import { ListPager, useStaffList } from './staff-lists';

type Selection = StockHistoryIdentity & { scope: string; revision: number; trigger: HTMLElement };
type ReturnFocus = { scope: string; variantId: string; trigger: HTMLElement; focusAtClose: Element | null };

export function useStockHistorySelection({ scope, active, busy, productLoading }: { scope: string; active: boolean; busy: boolean; productLoading: boolean }) {
  const validScope = stockHistoryScope(scope);
  const [selected, setSelected] = useState<Selection | null>(null);
  const [closeRevision, setCloseRevision] = useState(0);
  const returnFocus = useRef<ReturnFocus | null>(null);
  const openRevision = useRef(0);
  const selection = active && validScope && selected?.scope === validScope ? selected : null;
  const latest = useRef({ validScope, active, busy, productLoading, selection });
  latest.current = { validScope, active, busy, productLoading, selection };

  useEffect(() => { setSelected(null); returnFocus.current = null; }, [validScope, active]);

  const open = useCallback((identity: StockHistoryIdentity, trigger: HTMLElement) => {
    const current = latest.current;
    const normalized = stockHistoryIdentity(identity);
    if (!current.active || !current.validScope || !normalized) return;
    returnFocus.current = null;
    setSelected({ ...normalized, scope: current.validScope, revision: ++openRevision.current, trigger });
  }, []);
  const close = useCallback(() => {
    const current = latest.current;
    if (current.selection) returnFocus.current = { scope: current.selection.scope, variantId: current.selection.variantId, trigger: current.selection.trigger, focusAtClose: document.activeElement };
    setSelected(null);
    setCloseRevision(value => value + 1);
  }, []);

  useEffect(() => {
    if (!returnFocus.current) return;
    const moved = (event: FocusEvent) => {
      const request = returnFocus.current;
      if (request && event.target !== request.focusAtClose && event.target !== document.body && event.target !== document.documentElement) returnFocus.current = null;
    };
    document.addEventListener('focusin', moved);
    const frame = requestAnimationFrame(() => {
      const request = returnFocus.current;
      if (!request) return;
      const current = latest.current;
      if (!current.active || current.validScope !== request.scope || current.selection) { returnFocus.current = null; return; }
      if (current.busy || current.productLoading) return;
      const focused = document.activeElement;
      if (focused !== request.focusAtClose && focused !== document.body && focused !== document.documentElement) { returnFocus.current = null; return; }
      const usable = (element: HTMLElement | null): element is HTMLElement => !!element && element.isConnected && !element.matches(':disabled') && element.getClientRects().length > 0;
      const liveTrigger = request.trigger.dataset.stockHistoryVariant === request.variantId && usable(request.trigger) ? request.trigger : Array.from(document.querySelectorAll<HTMLElement>('button[data-stock-history-variant]')).find(button => button.dataset.stockHistoryVariant === request.variantId && usable(button));
      const target = liveTrigger ?? document.querySelector<HTMLElement>('.sidebar nav .nav-item.active');
      returnFocus.current = null;
      if (usable(target ?? null)) target!.focus();
    });
    return () => { cancelAnimationFrame(frame); document.removeEventListener('focusin', moved); };
  }, [closeRevision, validScope, active, busy, productLoading, selection]);

  return { selection, open, close };
}

export function StockHistoryPane({ selection, refreshKey, busy, onUnauthorized, onClose, renderTable }: {
  selection: Selection; refreshKey: number; busy: boolean; onUnauthorized: () => void; onClose: () => void; renderTable: (items: Movement[]) => ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement | null>(null);
  const filterScope = JSON.stringify([selection.scope, selection.variantId, selection.revision]);
  const [storedFilters, setStoredFilters] = useState({ scope: '', fromDay: '', untilDay: '', kind: '', invalidFrom: false, invalidUntil: false });
  const draft = storedFilters.scope === filterScope ? storedFilters : { scope: filterScope, fromDay: '', untilDay: '', kind: '', invalidFrom: false, invalidUntil: false };
  let filters: MovementFilters = {}, filterError = '';
  try {
    if (draft.invalidFrom || draft.invalidUntil) throw new Error('Geçerli bir gün seçin.');
    filters = stockHistoryFilters(draft.fromDay, draft.untilDay, draft.kind);
  }
  catch (error) { filterError = error instanceof Error ? error.message : 'Hareket filtreleri doğrulanamadı.'; }
  const list = useStaffList<Movement>({ path: '/inventory/movements', variantId: selection.variantId, ...filters, scope: selection.scope, refreshKey, enabled: !filterError, paused: busy, onUnauthorized });
  const changeFilter = (field: 'fromDay' | 'untilDay' | 'kind', value: string, invalid = false) => {
    // Cancel the old response and forget its cursor even for an invalid draft or
    // when the user restores the same previous filter value.
    list.refresh();
    setStoredFilters({ ...draft, [field]: value, ...(field === 'fromDay' ? { invalidFrom: invalid } : field === 'untilDay' ? { invalidUntil: invalid } : {}) });
  };
  const filtered = !!(draft.fromDay || draft.untilDay || draft.kind || draft.invalidFrom || draft.invalidUntil);
  const refreshBlocked = busy || list.loading || !!filterError;
  const clearBlocked = busy || !filtered;
  useEffect(() => {
    const focusAtOpen = document.activeElement;
    const frame = requestAnimationFrame(() => {
      if (document.activeElement !== focusAtOpen && document.activeElement !== document.body) return;
      heading.current?.focus({ preventScroll: true });
      heading.current?.scrollIntoView({ block: 'start', behavior: 'auto' });
    });
    return () => cancelAnimationFrame(frame);
  }, [selection.scope, selection.variantId, selection.revision]);

  return <section className="panel" id="stock-history-panel" role="region" aria-label="Seçili varyantın stok hareketleri">
    <div className="panel-heading"><div><p className="eyebrow">VARYANT GEÇMİŞİ</p><h2 ref={heading} tabIndex={-1}>Seçili varyantın stok hareketleri</h2></div><div className="table-actions"><button className="text-button" onClick={() => { if (!refreshBlocked) list.refresh(); }} disabled={busy} aria-disabled={refreshBlocked} style={refreshBlocked ? { cursor: 'not-allowed', opacity: .52 } : undefined}>Hareketleri yenile</button><button className="button secondary small-button" onClick={onClose}>Tüm stok hareketleri</button></div></div>
    <p><strong>{selection.productName || 'Ürün'}</strong> · <span className="mono">{selection.sku}</span>{Object.values(selection.options).filter(Boolean).length > 0 && <> · {Object.values(selection.options).filter(Boolean).join(' / ')}</>}{selection.barcode && <small className="mono"> · {selection.barcode}</small>}</p>
    <p className="muted small">Ürün adı ve SKU, seçim anındaki katalog bilgisidir.</p>
    <p className="muted small">Hareket satırlarındaki ad/SKU güncel katalog bilgisidir; “Son bakiye” hareket sonrasındaki tarihsel bakiyedir.</p>
    <fieldset className="variant-fieldset inset" disabled={busy} aria-describedby="stock-history-filter-help">
      <legend style={{ color: 'var(--ink)' }}>Hareketleri filtrele</legend>
      <div className="form-grid">
        <label className="field"><span>Başlangıç günü (dahil)</span><input type="date" min="0001-01-01" max="9999-12-31" value={draft.fromDay} onChange={event => changeFilter('fromDay', event.target.value, event.target.validity.badInput)} aria-invalid={!!filterError} aria-describedby={filterError ? 'stock-history-filter-error' : 'stock-history-filter-help'} /></label>
        <label className="field"><span>Bitiş günü (hariç)</span><input type="date" min="0001-01-01" max="9999-12-31" value={draft.untilDay} onChange={event => changeFilter('untilDay', event.target.value, event.target.validity.badInput)} aria-invalid={!!filterError} aria-describedby={filterError ? 'stock-history-filter-error' : 'stock-history-filter-help'} /></label>
        <div className="field"><label htmlFor="stock-history-kind">Hareket türü</label><select id="stock-history-kind" value={draft.kind} onChange={event => changeFilter('kind', event.target.value)}><option value="">Bütün hareket türleri</option>{STOCK_MOVEMENT_KINDS.map(kind => <option key={kind} value={kind}>{statusText(kind)}</option>)}</select></div>
      </div>
      <p id="stock-history-filter-help" className="muted small">Filtre günleri tarayıcınızın yerel saat dilimindedir; hareket saatleri İstanbul saat diliminde gösterilir. Başlangıç günü dahil, bitiş günü hariçtir. Boş bırakılan sınır uygulanmaz.</p>
      <button type="button" className="text-button" disabled={busy} aria-disabled={clearBlocked} style={clearBlocked ? { cursor: 'not-allowed', opacity: .52 } : undefined} onClick={() => { if (clearBlocked) return; list.refresh(); setStoredFilters({ scope: filterScope, fromDay: '', untilDay: '', kind: '', invalidFrom: false, invalidUntil: false }); }}>Filtreleri temizle</button>
    </fieldset>
    {filterError ? <p id="stock-history-filter-error" className="notice error" role="alert">{filterError}</p> : busy || list.loading ? <div className="staff-list-loading" role="status">Seçili varyantın stok hareketleri yükleniyor…</div> : !list.error && (list.items.length ? renderTable(list.items) : <div className="empty-state"><strong>{filtered ? 'Bu filtrelerle eşleşen stok hareketi yok.' : 'Bu varyantın henüz stok hareketi yok.'}</strong><p>{filtered ? 'Gün aralığını veya hareket türünü değiştirin.' : 'Stok girişi, satış veya düzeltme sonrasında hareketler burada görünür.'}</p></div>)}
    <ListPager label="Seçili varyantın stok hareketleri" paging={filterError ? { ...list, total: 0, itemCount: 0, pageNumber: 1, loading: false, error: '', notice: '', canPrevious: false, canNext: false } : list} busy={busy || !!filterError} />
  </section>;
}
