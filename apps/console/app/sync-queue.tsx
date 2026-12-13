import { dateTime, statusText, type SyncJob } from '../lib/domain';
import { canRetrySyncJob, readSyncBatchSummary, syncRetryScope, type SyncRetryResult } from '../lib/sync-jobs';
import './sync-queue.css';
import type { ReactNode } from 'react';

export function SyncQueue({ jobs, isAdmin, busy, reading, receipts, onRetry, onRead, empty }: { jobs: SyncJob[]; isAdmin: boolean; busy: boolean; reading: boolean; empty: ReactNode;
  receipts: Record<string, SyncRetryResult>; onRetry: (job: SyncJob) => void; onRead: () => void }) {
  return <><div className="info-note standalone"><strong>Gönderildi, tamamlandı demek değildir.</strong> Kanal kabulü, batch sonucu ve ürünün satışa açılması ayrı adımlardır. Sonucu belirsiz işlemler otomatik başarılı gösterilmez.</div>
    <section className="panel"><div className="panel-heading"><h2>İşlem kuyruğu</h2><span className="muted small">{jobs.length} kayıt</span></div>
      {jobs.length === 0 ? empty : <div className="table-scroll"><table><thead><tr><th>İşlem</th><th>Kanal</th><th>Durum</th><th>Deneme</th><th>Oluşturulma</th><th>Yeniden deneme</th></tr></thead><tbody>{jobs.map(job => {
        const summary = readSyncBatchSummary(job.batchSummary, job.status), receipt = receipts[job.id], eligible = canRetrySyncJob(job.status);
        const tone = ['SUCCEEDED', 'COMPLETED'].includes(job.status.toUpperCase()) ? 'success' : ['FAILED', 'PARTIAL_FAILED', 'BLOCKED', 'UNKNOWN','SAFETY_STOPPED'].includes(job.status.toUpperCase()) ? 'warning' : 'neutral';
        return <tr key={job.id} data-sync-job={job.id}><td><strong>{statusText(job.kind)}</strong>{job.lastError && <small className="danger-text job-error">{job.lastError}</small>}
          {job.status.toLowerCase()==='safety_stopped'&&<p className="notice error">Güvenlik durdurması: kanalın sıfır adedi doğrulandı; özgün yayın veya stok talebi başarılı sayılmaz. Stok askısı ve kapasite, gerekçeli manuel uzlaştırma tamamlanana kadar korunur.</p>}
          {summary ? <div className="job-result"><p>{job.status.toLowerCase()==='safety_stopped'?'Acil güvenlik işlemi sonucu':'Son toplu sonuç'}: {summary.itemCount} öğenin {summary.successfulItemCount} tanesi başarılı, {summary.failedItemCount} tanesi başarısız. Ürünün satışa açılması ayrı doğrulanır.</p>
            {summary.failedItemCount > 0 && <details><summary>Başarısız barkodları göster ({summary.failedItemCount})</summary><ul>{summary.failedBarcodes.map(barcode => <li key={barcode}>{barcode}</li>)}</ul>{summary.omittedFailedBarcodeCount > 0 && <p>İlk 50 barkod gösteriliyor; {summary.omittedFailedBarcodeCount} başarısız barkod daha var.</p>}</details>}</div> : ['PARTIAL_FAILED', 'FAILED'].includes(job.status.toUpperCase()) && <small className="job-result">Öğe ayrıntıları doğrulanamadı; hangi barkodların başarısız olduğu bilinmiyor.</small>}
        </td><td>{statusText(job.channel)}</td><td><span className={`badge ${tone}`}><span className="badge-dot"/>{statusText(job.status)}</span></td><td>{job.attempts}</td><td>{dateTime(job.createdAt)}</td>
          <td className="job-retry">{isAdmin && eligible && <><p>{syncRetryScope(job)}</p><button className="text-button" disabled={busy || !!receipt} onClick={() => onRetry(job)}>Yeniden dene</button></>}
            {receipt && <div role="status" aria-live="polite"><p>{receipt.message}</p><button className="text-button" disabled={reading} onClick={onRead}>Kuyruğu yeniden oku</button></div>}</td></tr>;
      })}</tbody></table></div>}
    </section></>;
}
