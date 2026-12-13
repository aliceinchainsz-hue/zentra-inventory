'use client';

import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { acceptsStockRead, readStockPage, STOCK_SEARCH_DELAY, stockAttentionScope, stockListPath, type StockPage, type StockState } from '../lib/stock-attention';
import type { StaffPaging } from './staff-lists';

type Navigation = { key: string; cursor: string | null; history: string[]; nonce: number };
type Result = { requestId: string; page: StockPage; history: string[] };
type ReadState = { requestId: string; loading: boolean; error: string; notice: string };

export function useStockAttentionList({ scope, search, state, refreshKey, busy, onUnauthorized }: {
  scope: string; search: string; state: StockState; refreshKey: number; busy: boolean; onUnauthorized: () => void;
}) {
  const canonicalScope = stockAttentionScope(scope);
  const key = JSON.stringify([canonicalScope, search, state, refreshKey]);
  const [navigation, setNavigation] = useState<Navigation>({ key: '', cursor: null, history: [], nonce: 0 });
  const request = navigation.key === key ? navigation : { key, cursor: null, history: [], nonce: 0 };
  const requestId = JSON.stringify([key, request.cursor, request.nonce]);
  const [result, setResult] = useState<Result | null>(null);
  const [readState, setReadState] = useState<ReadState>({ requestId: '', loading: false, error: '', notice: '' });
  const generation = useRef(0);
  const live = useRef({ requestId, blocked: busy || !canonicalScope });
  live.current = { requestId, blocked: busy || !canonicalScope };
  const unauthorized = useRef(onUnauthorized);
  unauthorized.current = onUnauthorized;

  useEffect(() => {
    const current = ++generation.current;
    const abort = new AbortController();
    setResult(null);
    if (navigation.key !== key) setNavigation({ key, cursor: null, history: [], nonce: 0 });
    if (busy || !canonicalScope) return () => { abort.abort(); ++generation.current; };
    setReadState(previous => ({ requestId, loading: true, error: '', notice: previous.requestId === requestId ? previous.notice : '' }));
    const ticket = { requestId, generation: current };
    const accepted = () => acceptsStockRead(ticket, { requestId: live.current.requestId, generation: generation.current }, live.current.blocked, abort.signal.aborted);
    const timer = setTimeout(() => {
      void api<unknown>(stockListPath(search, state, request.cursor), { signal: abort.signal })
        .then(value => {
          if (!accepted()) return;
          const page = readStockPage(value, state);
          setResult({ requestId, page, history: request.history });
          setReadState(previous => ({ ...previous, requestId, loading: false, error: '' }));
        })
        .catch(error => {
          if (!accepted()) return;
          setResult(null);
          if (error instanceof ApiError && error.status === 401) unauthorized.current();
          if (error instanceof ApiError && error.status === 409 && error.code === 'STAFF_LIST_CHANGED' && request.cursor) {
            const nonce = request.nonce + 1;
            const firstId = JSON.stringify([key, null, nonce]);
            setReadState({ requestId: firstId, loading: true, error: '', notice: 'Stok listesi değişti. Güncel kayıtlarla ilk sayfa açılıyor.' });
            setNavigation({ key, cursor: null, history: [], nonce });
          } else {
            setReadState({ requestId, loading: false, error: error instanceof ApiError ? error.status === 403 ? 'Stok görünümünü okumaya yetkiniz yok. Oturumunuzu ve yetkinizi kontrol edin.' : 'Stok görünümü yüklenemedi. Listeyi yenileyin.' : error instanceof Error ? error.message : 'Stok listesi yüklenemedi.', notice: '' });
          }
        });
    }, STOCK_SEARCH_DELAY);
    return () => { clearTimeout(timer); abort.abort(); ++generation.current; };
  }, [key, requestId, search, state, request.cursor, request.nonce, busy, canonicalScope]);

  // Neither previous pages nor another actor's data remain visible while a read is pending or fails.
  const currentState = readState.requestId === requestId ? readState : null;
  const loading = !busy && !!canonicalScope && (!currentState || currentState.loading);
  const visible = !busy && !!canonicalScope && !loading && !currentState?.error && result?.requestId === requestId ? result : null;
  const navigate = (cursor: string | null, history: string[]) => {
    if (busy || loading || !canonicalScope) return;
    ++generation.current;
    setResult(null);
    setNavigation(previous => ({ key, cursor, history, nonce: previous.key === key ? previous.nonce + 1 : 1 }));
  };
  const paging: StaffPaging = {
    total: visible?.page.total ?? 0, itemCount: visible?.page.items.length ?? 0, pageNumber: (visible?.history.length ?? request.history.length) + 1,
    loading, error: canonicalScope ? currentState?.error ?? '' : 'Stok görünümü için geçerli oturum gerekli.', notice: currentState?.notice ?? '',
    canPrevious: !!visible?.history.length, canNext: !!visible?.page.nextCursor,
    refresh: () => navigate(null, []),
    previous: () => { if (visible?.history.length) navigate(visible.history.at(-1)!, visible.history.slice(0, -1)); },
    next: () => { if (visible?.page.nextCursor) navigate(visible.page.nextCursor, [...visible.history, visible.page.pageCursor]); },
  };
  return { items: visible?.page.items ?? [], summary: visible?.page.summary ?? null, paging };
}
