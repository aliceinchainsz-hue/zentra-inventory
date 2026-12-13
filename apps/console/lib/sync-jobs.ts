import type { SyncJob } from './domain';

export type SyncBatchSummary = {
  itemCount: number; successfulItemCount: number; failedItemCount: number;
  failedBarcodes: string[]; omittedFailedBarcodeCount: number;
};
export type SyncRetryResult = { kind: 'sending' | 'acknowledged' | 'rejected' | 'unknown'; message: string };
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1000;
const barcode = (value: unknown): value is string => typeof value === 'string' && /^[\p{L}\p{N}_.-]{1,40}$/u.test(value) && value !== '.' && value !== '..';
export const syncJobId = (value: unknown): value is string => typeof value === 'string' && /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(value);
export const canRetrySyncJob = (status: string) => ['blocked', 'failed', 'partial_failed'].includes(status.toLowerCase());

export function readSyncBatchSummary(value: unknown, jobStatus?: string): SyncBatchSummary | null {
  if (!record(value) || !count(value.itemCount) || value.itemCount < 1 || !count(value.successfulItemCount) || !count(value.failedItemCount) ||
      value.itemCount !== value.successfulItemCount + value.failedItemCount || !count(value.omittedFailedBarcodeCount) ||
      !Array.isArray(value.failedBarcodes) || value.failedBarcodes.length > 50 || value.failedBarcodes.length + value.omittedFailedBarcodeCount !== value.failedItemCount ||
      value.omittedFailedBarcodeCount !== Math.max(0, value.failedItemCount - 50) || !value.failedBarcodes.every(barcode) || new Set(value.failedBarcodes).size !== value.failedBarcodes.length ||
      (jobStatus?.toLowerCase() === 'partial_failed' && (value.successfulItemCount === 0 || value.failedItemCount === 0))) return null;
  return { itemCount: value.itemCount, successfulItemCount: value.successfulItemCount, failedItemCount: value.failedItemCount,
    failedBarcodes: [...value.failedBarcodes], omittedFailedBarcodeCount: value.omittedFailedBarcodeCount };
}

export function syncRetryScope(job: SyncJob): string {
  const hasBatch = typeof job.batchId === 'string' && job.batchId.length > 0 && job.batchId.length <= 200;
  if (hasBatch && job.phase === 'verify') return 'Mevcut işlemin ürün durumu yeniden okunarak doğrulanır; yeni kanal gönderimi başlatılmaz.';
  if (hasBatch && job.phase === 'poll' && !readSyncBatchSummary(job.batchSummary, job.status)) return 'Sunucu mevcut toplu sonucu kontrol ederek okumayı sürdürebilir veya güncel işin tamamını yeniden hazırlayabilir. Ayrıntı doğrulanamadı.';
  return 'Güncel işin tamamı yeniden hazırlanır; yalnız başarısız barkodlar için bir yeniden gönderim değildir. Başarılı öğeler de güncel kanal durumuna göre yeniden değerlendirilir.';
}

export const sendingSyncRetry = (): SyncRetryResult => ({ kind: 'sending', message: 'Yeniden deneme talebi gönderiliyor; henüz alındığı doğrulanmadı.' });
export function syncRetryAcknowledgement(value: unknown): SyncRetryResult {
  if (!record(value) || value.ok !== true || typeof value.state !== 'string' || !['pending', 'polling', 'verifying'].includes(value.state)) return syncRetryFailure(0);
  const detail = value.state === 'pending' ? 'Güncel iş yeniden hazırlanmayı bekliyor.' : value.state === 'polling' ? 'Mevcut toplu işlemin sonucu okunacak; yeni gönderim başlatılmaz.' : 'Mevcut işlemin ürün durumu doğrulanacak; yeni gönderim başlatılmaz.';
  return { kind: 'acknowledged', message: `Yeniden deneme talebi alındı. ${detail} İşlem tamamlandı anlamına gelmez.` };
}
export function syncRetryFailure(status?: number): SyncRetryResult {
  if (status && status >= 400 && status < 500) return { kind: 'rejected', message: status === 403 ? 'Yeniden deneme talebi reddedildi; bu işlem için yönetici yetkisi gerekli. Yeni talep göndermeden önce kuyruğu yeniden okuyun.' : 'Yeniden deneme talebi kabul edilmedi. İş değişmiş veya yeniden denemeye uygun olmayabilir; yeni talep göndermeden önce kuyruğu yeniden okuyun.' };
  return { kind: 'unknown', message: 'Yeniden deneme yanıtı doğrulanamadı; talep alınmış olabilir. Yeni talep göndermeden önce kuyruğu yeniden okuyun. Otomatik yeniden gönderim yapılmaz.' };
}
