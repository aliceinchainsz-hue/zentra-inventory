'use client';

import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { acceptsSalesRead, readSalesDetail, readSalesReviewPage, SALES_SEARCH_DELAY, salesDetailPath, salesReviewPath, salesReviewScope, type SalesReviewPage } from '../lib/sales-review';
import type { OrderDetail } from '../lib/domain';
import type { StaffPaging } from './staff-lists';

// A repeated key after an intervening render is a new read, including actor/query ABA.
function useReadEpoch(key: string): string {
  const epoch = useRef({ key, value: 0 });
  if (epoch.current.key !== key) epoch.current = { key, value: epoch.current.value + 1 };
  return JSON.stringify([key, epoch.current.value]);
}

type Navigation = { key: string; cursor: string | null; history: string[]; nonce: number };
type ReadState = { requestId: string; loading: boolean; error: string; notice: string };

export function useSalesReviewList({ scope, search, status, refreshKey, busy, onUnauthorized }: {
  scope: string; search: string; status: string | null; refreshKey: number; busy: boolean; onUnauthorized: () => void;
}) {
  const canonicalScope = salesReviewScope(scope);
  const key = JSON.stringify([canonicalScope, search, status, refreshKey]);
  const [navigation, setNavigation] = useState<Navigation>({ key: '', cursor: null, history: [], nonce: 0 });
  const request = navigation.key === key ? navigation : { key, cursor: null, history: [], nonce: 0 };
  const requestId = useReadEpoch(JSON.stringify([key, request.cursor, request.nonce, busy]));
  const [result, setResult] = useState<{ requestId: string; page: SalesReviewPage; history: string[] } | null>(null);
  const [state, setState] = useState<ReadState>({ requestId: '', loading: false, error: '', notice: '' });
  const generation = useRef(0);
  const live = useRef({ requestId, blocked: busy || !canonicalScope });
  live.current = { requestId, blocked: busy || !canonicalScope };
  const unauthorized = useRef(onUnauthorized); unauthorized.current = onUnauthorized;

  useEffect(() => {
    const current = ++generation.current, abort = new AbortController();
    setResult(null);
    if (navigation.key !== key) setNavigation({ key, cursor: null, history: [], nonce: 0 });
    if (busy || !canonicalScope) return () => { abort.abort(); ++generation.current; };
    setState(previous => ({ requestId, loading: true, error: '', notice: navigation.key === key ? previous.notice : '' }));
    const ticket = { requestId, generation: current };
    const accepted = () => acceptsSalesRead(ticket, { requestId: live.current.requestId, generation: generation.current }, live.current.blocked, abort.signal.aborted);
    const timer = setTimeout(() => {
      void (async () => readSalesReviewPage(await api<unknown>(salesReviewPath(search, status, request.cursor), { signal: abort.signal }), status))()
        .then(page => {
          if (!accepted()) return;
          setResult({ requestId, page, history: request.history });
          setState(previous => ({ ...previous, requestId, loading: false, error: '' }));
        }).catch(error => {
          if (!accepted()) return;
          setResult(null);
          if (error instanceof ApiError && error.status === 401) unauthorized.current();
          if (error instanceof ApiError && error.status === 409 && error.code === 'STAFF_LIST_CHANGED' && request.cursor) {
            setState({ requestId, loading: true, error: '', notice: 'Satış listesi değişti. Güncel kayıtlarla ilk sayfa açılıyor.' });
            setNavigation({ key, cursor: null, history: [], nonce: request.nonce + 1 });
          } else {
            const message = error instanceof ApiError
              ? error.status === 403 ? 'Satış görünümünü okumaya yetkiniz yok. Oturumunuzu ve yetkinizi kontrol edin.' : 'Satış görünümü yüklenemedi. Listeyi yenileyin.'
              : 'Liste yanıtı doğrulanamadı. Yenileyerek tekrar deneyin.';
            setState({ requestId, loading: false, error: message, notice: '' });
          }
        });
    }, SALES_SEARCH_DELAY);
    return () => { clearTimeout(timer); abort.abort(); ++generation.current; };
  }, [canonicalScope, key, requestId, search, status, request.cursor, request.nonce, busy]);

  const currentState = state.requestId === requestId ? state : null;
  const loading = !busy && !!canonicalScope && (!currentState || currentState.loading);
  const visible = !busy && !!canonicalScope && !loading && !currentState?.error && result?.requestId === requestId ? result : null;
  const navigate = (cursor: string | null, history: string[]) => {
    if (busy || loading || !canonicalScope) return;
    ++generation.current; setResult(null); setState({ requestId, loading: true, error: '', notice: '' });
    setNavigation(previous => ({ key, cursor, history, nonce: previous.key === key ? previous.nonce + 1 : 1 }));
  };
  const paging: StaffPaging = {
    total: visible?.page.total ?? 0, itemCount: visible?.page.items.length ?? 0, pageNumber: (visible?.history.length ?? request.history.length) + 1,
    loading, error: canonicalScope ? currentState?.error ?? '' : 'Satış görünümü için geçerli oturum gerekli.', notice: currentState?.notice ?? '',
    canPrevious: !!visible?.history.length, canNext: !!visible?.page.nextCursor,
    refresh: () => navigate(null, []),
    previous: () => { if (visible?.history.length) navigate(visible.history.at(-1)!, visible.history.slice(0, -1)); },
    next: () => { if (visible?.page.nextCursor) navigate(visible.page.nextCursor, [...visible.history, visible.page.pageCursor]); },
  };
  return { items: visible?.page.items ?? [], summary: visible?.page.summary ?? null, paging };
}

export function useSalesDetail({ scope, selectedId, refreshKey, busy, onUnauthorized }: {
  scope: string; selectedId: string | null; refreshKey: number; busy: boolean; onUnauthorized: () => void;
}) {
  const canonicalScope = salesReviewScope(scope);
  const [nonce, setNonce] = useState(0);
  const requestId = useReadEpoch(JSON.stringify([canonicalScope, selectedId?.toLowerCase(), refreshKey, nonce, busy]));
  const [result, setResult] = useState<{ requestId: string; detail: OrderDetail } | null>(null);
  const [state, setState] = useState({ requestId: '', loading: false, error: '' });
  const generation = useRef(0);
  const live = useRef({ requestId, blocked: busy || !canonicalScope || !selectedId });
  live.current = { requestId, blocked: busy || !canonicalScope || !selectedId };
  const unauthorized = useRef(onUnauthorized); unauthorized.current = onUnauthorized;

  useEffect(() => {
    const current = ++generation.current, abort = new AbortController();
    setResult(null);
    if (busy || !canonicalScope || !selectedId) return () => { abort.abort(); ++generation.current; };
    setState({ requestId, loading: true, error: '' });
    const ticket = { requestId, generation: current };
    const accepted = () => acceptsSalesRead(ticket, { requestId: live.current.requestId, generation: generation.current }, live.current.blocked, abort.signal.aborted);
    void (async () => readSalesDetail(await api<unknown>(salesDetailPath(selectedId), { signal: abort.signal }), selectedId))()
      .then(detail => {
        if (!accepted()) return;
        setResult({ requestId, detail }); setState({ requestId, loading: false, error: '' });
      }).catch(error => {
        if (!accepted()) return;
        setResult(null);
        if (error instanceof ApiError && error.status === 401) unauthorized.current();
        const message = error instanceof ApiError
          ? error.status === 403 ? 'Satış ayrıntısını okumaya yetkiniz yok. Oturumunuzu ve yetkinizi kontrol edin.' : 'Satış ayrıntısı yüklenemedi. Ayrıntıyı yenileyin.'
          : 'Satış ayrıntısı doğrulanamadı. Ayrıntıyı yenileyin.';
        setState({ requestId, loading: false, error: message });
      });
    return () => { abort.abort(); ++generation.current; };
  }, [canonicalScope, selectedId, refreshKey, nonce, requestId, busy]);

  const currentState = state.requestId === requestId ? state : null;
  const loading = !busy && !!canonicalScope && !!selectedId && (!currentState || currentState.loading);
  const detail = !busy && !!canonicalScope && !!selectedId && !loading && !currentState?.error && result?.requestId === requestId ? result.detail : null;
  return { detail, loading, error: canonicalScope ? currentState?.error ?? '' : 'Satış ayrıntısı için geçerli oturum gerekli.',
    refresh: () => { if (!busy && !loading && canonicalScope && selectedId) { ++generation.current; setResult(null); setState({ requestId, loading: true, error: '' }); setNonce(value => value + 1); } } };
}
