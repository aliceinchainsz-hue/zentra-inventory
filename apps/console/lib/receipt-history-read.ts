import { readReceiptHistory, receiptHistoryPath, receiptHistoryScope, RECEIPT_HISTORY_MAX_BYTES, type ReceiptHistory } from './receipt-history.ts';

// Same default as lib/api.ts: console and API share one origin behind /api unless a build sets a base.
const API_URL = process.env.NEXT_PUBLIC_API_URL ?? '/api';
export class ReceiptHistoryReadError extends Error {
  status: number;
  constructor(message: string, status = 0) { super(message); this.status = status; }
}
const invalid = () => new ReceiptHistoryReadError('Geçmiş kayıt eksiksiz doğrulanamadı. Yalnızca kaydı yeniden okumayı deneyin.');
const statusMessage = (status: number) => status === 401 || status === 403 ? 'Bu geçmiş kaydı okuma yetkiniz yok. Yeniden giriş yapın.' :
  status === 404 ? 'Bu mal kabulü kaydı bulunamadı.' : status === 409 ? 'Bu mal kabulünün tarihsel kaydı eksiksiz doğrulanamadı.' : 'Geçmiş kayıt okunamadı. Kaydı yeniden okumayı deneyin.';

/** Fixed GET only: no journal, operation key, CSRF header, mutation body or catalog enrichment. */
export async function fetchReceiptHistory(id: string, scope: string, options: { signal?: AbortSignal; fetcher?: typeof fetch; timeoutMs?: number; apiBase?: string } = {}): Promise<ReceiptHistory> {
  const path = receiptHistoryPath(id);
  if (!receiptHistoryScope(scope)) throw new ReceiptHistoryReadError('Geçmiş kayıt için etkin personel oturumu gerekli.');
  const controller = new AbortController();
  let timedOut = false, reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const externalAbort = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) externalAbort();
  else options.signal?.addEventListener('abort', externalAbort, { once: true });
  const timeoutMs = options.timeoutMs ?? 15_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15_000) {
    options.signal?.removeEventListener('abort', externalAbort);
    throw new ReceiptHistoryReadError('Geçmiş kayıt okuma süresi geçersiz.');
  }
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  let stopRead: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    stopRead = () => { void reader?.cancel().catch(() => {}); reject(controller.signal.reason ?? new DOMException('Aborted', 'AbortError')); };
    if (controller.signal.aborted) stopRead();
    else controller.signal.addEventListener('abort', stopRead, { once: true });
  });
  try {
    const read = async () => {
      controller.signal.throwIfAborted();
      const response = await (options.fetcher ?? fetch)(`${options.apiBase ?? API_URL}${path}`, { method: 'GET', headers: { Accept: 'application/json' }, credentials: 'include', cache: 'no-store', signal: controller.signal });
      controller.signal.throwIfAborted();
      if (!response.ok) { void response.body?.cancel().catch(() => {}); throw new ReceiptHistoryReadError(statusMessage(response.status), response.status); }
      const length = response.headers.get('content-length');
      if (length && /^\d+$/.test(length) && Number(length) > RECEIPT_HISTORY_MAX_BYTES) { void response.body?.cancel().catch(() => {}); throw invalid(); }
      if (!response.body) throw invalid();
      reader = response.body.getReader();
      const chunks: Uint8Array[] = []; let bytes = 0;
      try {
        while (true) {
          const chunk = await reader.read(); controller.signal.throwIfAborted();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > RECEIPT_HISTORY_MAX_BYTES) { await reader.cancel(); throw invalid(); }
          chunks.push(chunk.value);
        }
      } finally { reader.releaseLock(); reader = undefined; }
      const data = new Uint8Array(bytes); let offset = 0;
      for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.byteLength; }
      try { return readReceiptHistory(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)), id); }
      catch { throw invalid(); }
    };
    return await Promise.race([read(), aborted]);
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason ?? new DOMException('Aborted', 'AbortError');
    if (error instanceof ReceiptHistoryReadError) throw error;
    throw new ReceiptHistoryReadError(timedOut ? 'Geçmiş kayıt zamanında okunamadı. Kaydı yeniden okumayı deneyin.' : 'Geçmiş kayda bağlanılamadı. Kaydı yeniden okumayı deneyin.');
  } finally {
    clearTimeout(timer); options.signal?.removeEventListener('abort', externalAbort);
    if (stopRead) controller.signal.removeEventListener('abort', stopRead);
  }
}
