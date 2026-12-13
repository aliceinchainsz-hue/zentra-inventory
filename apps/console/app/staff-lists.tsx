'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { readStaffPage, StaffListResource, StaffPage, STAFF_PAGE_SIZE, STAFF_SEARCH_DELAY, staffListPath } from '../lib/staff-list';
import type { MovementFilters } from '../lib/stock-history';
import type { ProductFilterQuery } from '../lib/product-filters';

type Navigation = { key: string; cursor: string | null; history: string[]; nonce: number };
type Result<T> = { key: string; page: StaffPage<T>; history: string[] };
export type StaffPaging = {
  total: number; itemCount: number; pageNumber: number; loading: boolean; error: string; notice: string;
  canPrevious: boolean; canNext: boolean; refresh: () => void; previous: () => void; next: () => void;
};

export function useStaffList<T>({ path, search, variantId, from, until, kind, productFilters, scope, refreshKey = 0, enabled = true, paused = false, onUnauthorized }: {
  path: StaffListResource; search?: string; variantId?: string; productFilters?:ProductFilterQuery; scope: string; refreshKey?: number; enabled?: boolean; paused?: boolean; onUnauthorized: () => void;
} & MovementFilters) {
  const filterKey=JSON.stringify(productFilters??null);
  const key = JSON.stringify([path, search, variantId, scope, refreshKey, from, until, kind,filterKey]);
  const [navigation, setNavigation] = useState<Navigation>({ key: '', cursor: null, history: [], nonce: 0 });
  const request = navigation.key === key ? navigation : { key, cursor: null, history: [], nonce: 0 };
  const [result, setResult] = useState<Result<T> | null>(null);
  const [state, setState] = useState({ key: '', loading: false, error: '', notice: '' });
  const generation = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const unauthorized = useRef(onUnauthorized);
  unauthorized.current = onUnauthorized;
  const cancel = useCallback(() => { ++generation.current; controller.current?.abort(); }, []);

  useEffect(() => {
    cancel();
    if (!enabled || paused) return;
    const current = generation.current;
    const abort = new AbortController();
    controller.current = abort;
    setState(previous => ({ key, loading: true, error: '', notice: previous.key === key ? previous.notice : '' }));
    const timer = setTimeout(() => {
      void api<unknown>(staffListPath(path, { search, variantId, from, until, kind, productFilters:JSON.parse(filterKey)??undefined, cursor: request.cursor }), { signal: abort.signal })
        .then(value => {
          if (abort.signal.aborted || current !== generation.current) return;
          const page = readStaffPage<T>(path, value, STAFF_PAGE_SIZE, path === '/inventory/movements' ? variantId : undefined, { from, until, kind });
          setResult({ key, page, history: request.history });
          setState(previous => ({ ...previous, key, loading: false, error: '' }));
        })
        .catch(error => {
          if (abort.signal.aborted || current !== generation.current) return;
          if (error instanceof ApiError && (error.status === 401 || (error.status === 403 && path === '/inventory/movements' && variantId !== undefined))) {
            setResult(null);
            unauthorized.current();
          }
          if (error instanceof ApiError && error.status === 409 && error.code === 'STAFF_LIST_CHANGED' && request.cursor) {
            setResult(null);
            setState({ key, loading: true, error: '', notice: 'Liste değişti. Güncel kayıtlarla ilk sayfa açılıyor.' });
            setNavigation({ key, cursor: null, history: [], nonce: request.nonce + 1 });
          } else {
            setState(previous => ({ ...previous, key, loading: false, error: error instanceof Error ? error.message : 'Liste yüklenemedi.' }));
          }
        });
    }, search === undefined ? 0 : STAFF_SEARCH_DELAY);
    return () => { clearTimeout(timer); abort.abort(); ++generation.current; };
  }, [key, path, search, variantId, from, until, kind, filterKey, request.cursor, request.nonce, enabled, paused, cancel]);

  const visible = result?.key === key ? result : null;
  const loading = enabled && !paused && (state.key !== key || state.loading);
  const navigate = (cursor: string | null, history: string[]) => {
    cancel();
    setState({ key, loading: true, error: '', notice: '' });
    setNavigation(previous => ({ key, cursor, history, nonce: previous.nonce + 1 }));
  };
  const refresh = () => navigate(null, []);
  const previous = () => {
    if (loading || paused || !visible?.history.length) return;
    navigate(visible.history[visible.history.length - 1], visible.history.slice(0, -1));
  };
  const next = () => {
    if (loading || paused || !visible?.page.nextCursor) return;
    navigate(visible.page.nextCursor, [...visible.history, visible.page.pageCursor]);
  };
  return {
    items: visible?.page.items ?? [], total: visible?.page.total ?? 0, asOf: visible?.page.asOf,
    itemCount: visible?.page.items.length ?? 0, pageNumber: (visible?.history.length ?? 0) + 1,
    loading, error: state.key === key ? state.error : '', notice: state.key === key ? state.notice : '',
    canPrevious: !!visible?.history.length, canNext: !!visible?.page.nextCursor, refresh, previous, next, cancel,
  };
}

export function ListPager({ label, paging, busy = false }: { label: string; paging: StaffPaging; busy?: boolean }) {
  const first = paging.itemCount ? (paging.pageNumber - 1) * STAFF_PAGE_SIZE + 1 : 0;
  return <div className="staff-paging">
    <div className="staff-list-status" role="status" aria-live="polite" aria-atomic="true">
      {paging.loading ? 'Kayıtlar yükleniyor…' : `${first ? `${first}–${first + paging.itemCount - 1} / ` : ''}${paging.total.toLocaleString('tr')} kayıt · Sayfa ${paging.pageNumber}`}
    </div>
    <nav aria-label={`${label} sayfalama`}>
      <button className="button secondary small-button" onClick={paging.previous} disabled={busy} aria-disabled={busy || paging.loading || !paging.canPrevious} aria-label={`${label}: önceki sayfa`}>Önceki</button>
      <button className="button secondary small-button" onClick={paging.next} disabled={busy} aria-disabled={busy || paging.loading || !paging.canNext} aria-label={`${label}: sonraki sayfa`}>Sonraki</button>
      <button className="text-button" onClick={() => { if (!paging.loading && !busy) paging.refresh(); }} disabled={busy} aria-disabled={busy || paging.loading} aria-label={`${label}: listeyi yenile`}>Listeyi yenile</button>
    </nav>
    {paging.notice && <p className="notice" role="status">{paging.notice}</p>}
    {paging.error && <p className="notice error" role="alert">{paging.error}</p>}
  </div>;
}
