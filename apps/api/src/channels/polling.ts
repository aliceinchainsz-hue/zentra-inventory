import { TrendyolError } from './types.js';
import type { BatchResult, OrderStreamPage, OrderStreamQuery } from './types.js';
import type { TrendyolClient } from './trendyol.client.js';

export async function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new TrendyolError('READ_TIMEOUT', 'İşlem durduruldu.');
  return new Promise((resolve, reject) => {
    const stop = () => { clearTimeout(timer); signal?.removeEventListener('abort', stop); reject(new TrendyolError('READ_TIMEOUT', 'İşlem durduruldu.')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
    signal?.addEventListener('abort', stop, { once: true });
  });
}

export interface BatchPollingOptions {
  expectedBarcodes?: readonly string[];
  timeoutMs?: number;
  intervalMs?: number;
  maxIntervalMs?: number;
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Reads only; never re-submits an uncertain write. Persist the result before the four-hour provider retention expires. */
export async function pollBatch(client: Pick<TrendyolClient, 'getBatch'>, batchRequestId: string, options: BatchPollingOptions = {}): Promise<{
  completed: boolean; result: BatchResult | null; reason: 'completed' | 'deadline' | 'aborted';
}> {
  const now = options.now ?? Date.now, sleep = options.sleep ?? abortableDelay;
  const timeoutMs = options.timeoutMs ?? 60000;
  const maxIntervalMs = options.maxIntervalMs ?? 10000;
  let interval = options.intervalMs ?? 2000;
  if (![timeoutMs, maxIntervalMs, interval].every((n) => Number.isFinite(n) && n > 0) || timeoutMs > 4 * 3600000 || interval > maxIntervalMs) {
    throw new TrendyolError('CONFIGURATION', 'Toplu işlem sorgulama ayarları geçersiz.');
  }
  const deadline = now() + timeoutMs;
  let result: BatchResult | null = null;
  while (now() < deadline) {
    if (options.signal?.aborted) return { completed: false, result, reason: 'aborted' };
    let requestedDelay = interval;
    try {
      result = await client.getBatch(batchRequestId, options.expectedBarcodes);
      if (result.terminal) return { completed: true, result, reason: 'completed' };
    } catch (error) {
      if (!(error instanceof TrendyolError) || !['RATE_LIMITED', 'UPSTREAM_UNAVAILABLE', 'NETWORK_ERROR', 'READ_TIMEOUT'].includes(error.code)) throw error;
      requestedDelay = Math.max(interval, error.retryAfterMs ?? 0);
    }
    const remaining = deadline - now();
    if (remaining <= 0) break;
    try { await sleep(Math.min(requestedDelay, remaining), options.signal); }
    catch (error) { if (options.signal?.aborted) return { completed: false, result, reason: 'aborted' }; throw error; }
    interval = Math.min(maxIntervalMs, interval * 2);
  }
  return { completed: false, result, reason: 'deadline' };
}

/** Frozen query filters remain identical while the provider's opaque cursor advances. */
export async function* pollOrdersStream(
  client: Pick<TrendyolClient, 'getOrdersStream'>, query: OrderStreamQuery = {},
  options: { maxPages?: number; signal?: AbortSignal; sleep?: (ms: number, signal?: AbortSignal) => Promise<void> } = {},
): AsyncGenerator<OrderStreamPage> {
  const maxPages = options.maxPages ?? 1000;
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) throw new TrendyolError('CONFIGURATION', 'Akış sayfa sınırı geçersiz.');
  const frozen = { ...query, ...(query.packageItemStatuses ? { packageItemStatuses: [...query.packageItemStatuses] } : {}) };
  const seen = new Set<string>();
  let nextCursor = query.nextCursor;
  if (nextCursor) seen.add(nextCursor);
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    if (options.signal?.aborted) throw new TrendyolError('READ_TIMEOUT', 'İşlem durduruldu.');
    const page = await client.getOrdersStream({ ...frozen, ...(nextCursor ? { nextCursor } : {}) });
    if (page.hasMore && (!page.nextCursor || seen.has(page.nextCursor))) throw new TrendyolError('INVALID_RESPONSE', 'Sipariş akışı ilerlemiyor.');
    yield page;
    if (!page.hasMore) return;
    nextCursor = page.nextCursor!;
    seen.add(nextCursor);
    if (pageIndex + 1 < maxPages) await (options.sleep ?? abortableDelay)(5000, options.signal);
  }
  throw new TrendyolError('INVALID_RESPONSE', 'Sipariş akışı sayfa sınırına ulaştı; kaydedilen devam anahtarından sürdürün.');
}
