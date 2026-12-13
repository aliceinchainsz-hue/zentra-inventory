// Session admission, bootstrap reads and the legacy mutation path (one write in flight, idempotency key,
// refresh after success, expiry on 401). Extracted verbatim from the page controller.
import { useCallback, useEffect, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { api, ApiError, setCsrf } from '../lib/api';
import type { Dashboard, Settings, SyncJob } from '../lib/domain';
import type { ChannelReadState } from '../lib/channel-observation';
import { completeOperation, isRecoverableMutation, operationKey, operationSignature } from '../lib/mutation-journal';
import type { LegacySessionLifetime, LegacySessionStamp } from '../lib/legacy-session';
import { canRetrySyncJob, sendingSyncRetry, syncJobId, syncRetryAcknowledgement, syncRetryFailure, type SyncRetryResult } from '../lib/sync-jobs';
import type { BootstrapSnapshot, JobRetryCapture, Session } from './page-model';

export function useSessionReads({ legacyLifetime, retireBootstrap, clearLegacyDialogs, refreshGeneration, mutationInFlight, setBusy, setLoading, setSession, setError, setNotice, setAuth, error, setBootstrapReadState, setListRevision, session, dashboard, jobs, settings, acceptedBootstrap, setBootstrapSnapshot, setObservationClock, jobRetryCaptures, setJobRetryResults, expireSession }: {
  legacyLifetime: LegacySessionLifetime;
  retireBootstrap: () => void;
  clearLegacyDialogs: () => void;
  refreshGeneration: RefObject<number>;
  mutationInFlight: RefObject<{ session: LegacySessionStamp; } | null>;
  setBusy: Dispatch<SetStateAction<boolean>>;
  setLoading: Dispatch<SetStateAction<boolean>>;
  setSession: Dispatch<SetStateAction<Session | null>>;
  setError: Dispatch<SetStateAction<string>>;
  setNotice: Dispatch<SetStateAction<string>>;
  setAuth: Dispatch<SetStateAction<"loading" | "login" | "setup" | "error">>;
  error: string;
  setBootstrapReadState: Dispatch<SetStateAction<ChannelReadState>>;
  setListRevision: Dispatch<SetStateAction<number>>;
  session: Session | null;
  dashboard: Dashboard | null;
  jobs: SyncJob[];
  settings: Settings | null;
  acceptedBootstrap: RefObject<BootstrapSnapshot | null>;
  setBootstrapSnapshot: Dispatch<SetStateAction<BootstrapSnapshot | null>>;
  setObservationClock: Dispatch<SetStateAction<number>>;
  jobRetryCaptures: RefObject<Map<string, JobRetryCapture>>;
  setJobRetryResults: Dispatch<SetStateAction<Record<string, SyncRetryResult>>>;
  expireSession: () => void;
}) {
  const acceptSession = useCallback((value: Session) => {
    legacyLifetime.begin(`${value.user.id}:${value.user.role.toLowerCase()}`);
    retireBootstrap(); clearLegacyDialogs(); ++refreshGeneration.current; mutationInFlight.current = null;
    setBusy(false); setLoading(true); setCsrf(value.csrfToken); setSession(value); setError(''); setNotice('');
  }, [legacyLifetime, retireBootstrap, clearLegacyDialogs]);
  const checkAuth = useCallback(async () => {
    const generation = legacyLifetime.generation();
    setAuth('loading'); setError('');
    try { const value = await api<Session>('/auth/me'); if (generation === legacyLifetime.generation()) acceptSession(value); }
    catch (error) {
      if (generation !== legacyLifetime.generation()) return;
      if (error instanceof ApiError && error.status === 401) {
        try { const status = await api<{ setupRequired: boolean }>('/auth/status'); if (generation === legacyLifetime.generation()) setAuth(status.setupRequired ? 'setup' : 'login'); }
        catch (statusError) { if (generation !== legacyLifetime.generation()) return; setError(statusError instanceof Error ? statusError.message : 'Bağlantı kurulamadı.'); setAuth('error'); }
      } else { setError(error instanceof Error ? error.message : 'Bağlantı kurulamadı.'); setAuth('error'); }
    }
  }, [acceptSession, legacyLifetime]);
  useEffect(() => { void checkAuth(); }, [checkAuth]);
  const refresh = useCallback(async (stamp = legacyLifetime.capture()) => {
    if (!stamp || !legacyLifetime.owns(stamp)) return;
    const generation = ++refreshGeneration.current;
    setLoading(true);setBootstrapReadState('reading'); setError(''); setListRevision(value => value + 1);
    try {
      const [dashboardData, jobsData, settingsData] = await Promise.all([
        api<Dashboard>('/dashboard'), api<{ items: SyncJob[] }>('/sync/jobs'), api<Settings>('/settings/status'),
      ]);
      if (generation !== refreshGeneration.current || !legacyLifetime.owns(stamp)) return;
      const accepted = { session: stamp, dashboard: dashboardData, jobs: jobsData.items, settings: settingsData,acceptedAt:new Date().toISOString() };
      acceptedBootstrap.current = accepted; setBootstrapSnapshot(accepted);
      setBootstrapReadState('ready');
      setObservationClock(Date.now());
      // Only a fresh accepted read can release a finished retry; never release a POST still awaiting a reply.
      for (const [id, capture] of jobRetryCaptures.current) if (capture.result.kind !== 'sending') jobRetryCaptures.current.delete(id);
      setJobRetryResults(Object.fromEntries([...jobRetryCaptures.current].map(([id, capture]) => [id, capture.result])));
    } catch (error) {
      if (generation !== refreshGeneration.current || !legacyLifetime.owns(stamp)) return;
      if (error instanceof ApiError && error.status === 401) { expireSession(); return; }
      setBootstrapReadState('failed');
      setError(error instanceof Error ? error.message : 'Veriler yüklenemedi.');
    } finally { if (generation === refreshGeneration.current && legacyLifetime.owns(stamp)) setLoading(false); }
  }, [legacyLifetime, expireSession]);
  useEffect(() => { if (session) void refresh(); }, [session, refresh]);
  return { acceptSession, checkAuth, refresh };
}

export function useSessionMutations({ error, publicationGuard, operationsGuard, runtimeGuard, queueGuard, setNotice, renderSession, mutationInFlight, session, ownsRenderSession, legacyLifetime, refreshGeneration, productList, movementList, setBusy, setError, refresh, expireSession, setLoading, snapshot, isAdmin, canPublish, busy, loading, ownsBootstrap, jobs, jobRetryCaptures, setJobRetryResults, allowExternalLeave }: {
  error: string;
  publicationGuard: RefObject<boolean>;
  operationsGuard: RefObject<boolean>;
  runtimeGuard: RefObject<boolean>;
  queueGuard: RefObject<boolean>;
  setNotice: Dispatch<SetStateAction<string>>;
  renderSession: LegacySessionStamp | null;
  mutationInFlight: RefObject<{ session: LegacySessionStamp; } | null>;
  session: Session | null;
  ownsRenderSession: () => boolean;
  legacyLifetime: LegacySessionLifetime;
  refreshGeneration: RefObject<number>;
  productList: { cancel: () => void };
  movementList: { cancel: () => void };
  setBusy: Dispatch<SetStateAction<boolean>>;
  setError: Dispatch<SetStateAction<string>>;
  refresh: (stamp?: LegacySessionStamp | null) => Promise<void>;
  expireSession: () => void;
  setLoading: Dispatch<SetStateAction<boolean>>;
  snapshot: BootstrapSnapshot | null;
  isAdmin: boolean;
  canPublish: boolean;
  busy: boolean;
  loading: boolean;
  ownsBootstrap: () => boolean;
  jobs: SyncJob[];
  jobRetryCaptures: RefObject<Map<string, JobRetryCapture>>;
  setJobRetryResults: Dispatch<SetStateAction<Record<string, SyncRetryResult>>>;
  allowExternalLeave: () => boolean;
}) {
  async function mutate(path: string, body: unknown, success: string | ((data: Record<string, unknown>) => string), method = 'POST', isCurrent?: () => boolean, onFailure?: (error: unknown) => void) {
    if(publicationGuard.current||operationsGuard.current||runtimeGuard.current||queueGuard.current){setNotice('Önce korunan işlemin sonucunu kontrol edin. Yeni işlem gönderilmedi.');return false;}
    const stamp = renderSession;
    if (mutationInFlight.current || !session || !stamp || !ownsRenderSession() || (isCurrent && !isCurrent())) return false;
    const operation = { session: stamp };
    mutationInFlight.current = operation;
    const current = () => legacyLifetime.owns(stamp) && (!isCurrent || isCurrent());
    // Any read begun before this write must not overwrite the subsequent refresh.
    ++refreshGeneration.current;
    productList.cancel(); movementList.cancel();
    setBusy(true); setError(''); setNotice('');
    let signature = '';
    const recoverable = isRecoverableMutation(path);
    try {
      signature = await operationSignature(session.user.id, method, path, body);
      if (!current()) return false;
      const key = operationKey(signature, recoverable);
      const data = await api<Record<string, unknown>>(path, { method, body, idempotencyKey: key });
      if (!current()) return false;
      completeOperation(signature, recoverable);
      setNotice(typeof success === 'function' ? success(data) : success);
      // Successful logout retires the UI in its caller without waiting for post-logout reads.
      if (path !== '/auth/logout') await refresh(stamp);
      return current();
    } catch (error) {
      if (!current()) return false;
      onFailure?.(error);
      if (error instanceof ApiError && error.status === 401) { expireSession(); return false; }
      setError(error instanceof Error ? error.message : 'İşlem tamamlanamadı.'); return false;
    } finally {
      if (mutationInFlight.current === operation) {
        mutationInFlight.current = null;
        if (legacyLifetime.owns(stamp)) { setBusy(false); setLoading(false); }
      }
    }
  }
  function retryJob(job: SyncJob) {
    const owner = snapshot, stamp = renderSession;
    if (!owner || !stamp || !isAdmin || !canPublish || busy || loading || mutationInFlight.current || !ownsBootstrap() || !ownsRenderSession() ||
        !owner.jobs.includes(job) || !syncJobId(job.id) || !canRetrySyncJob(job.status) || jobRetryCaptures.current.has(job.id)) return;
    const capture = { session: stamp, result: sendingSyncRetry() };
    jobRetryCaptures.current.set(job.id, capture);
    const current = () => legacyLifetime.owns(stamp) && jobRetryCaptures.current.get(job.id) === capture;
    const publish = () => { if (current()) setJobRetryResults(Object.fromEntries([...jobRetryCaptures.current].map(([id, item]) => [id, item.result]))); };
    publish();
    void mutate(`/sync/jobs/${job.id}/retry`, {}, data => {
      capture.result = syncRetryAcknowledgement(data); publish(); return capture.result.message;
    }, 'POST', current, error => {
      capture.result = syncRetryFailure(error instanceof ApiError ? error.status : undefined); publish();
    });
  }
  async function logout() {
    if (!allowExternalLeave()) return;
    const stamp = renderSession;
    if (await mutate('/auth/logout', {}, '') && legacyLifetime.owns(stamp)) expireSession();
  }
  return { mutate, retryJob, logout };
}
