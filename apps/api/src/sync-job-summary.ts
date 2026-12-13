import { validBarcode } from './channels/validation.js';

export type SyncBatchSummary = {
  itemCount: number; successfulItemCount: number; failedItemCount: number;
  failedBarcodes: string[]; omittedFailedBarcodeCount: number;
  identityKind?: 'content';failedContentIds?:number[];omittedFailedContentIdCount?:number;
};

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Read-only projection of a complete stored batch, never provider text or request items. */
export function summarizeJobBatch(value: unknown, batchId: unknown, jobStatus?: unknown): SyncBatchSummary | null {
  if (!record(value) || typeof batchId !== 'string' || !batchId || batchId.length > 200 || value.batchRequestId !== batchId || value.terminal !== true ||
      typeof value.state !== 'string' || !['SUCCEEDED', 'FAILED', 'PARTIALLY_FAILED'].includes(value.state) || (value.status !== null && value.status !== 'COMPLETED') ||
      !Array.isArray(value.items) || value.items.length < 1 || value.items.length > 1000 || value.itemCount !== value.items.length ||
      !Number.isSafeInteger(value.failedItemCount) || (jobStatus === 'partial_failed' && value.state !== 'PARTIALLY_FAILED')) return null;
  const content=value.items.every(item=>record(item)&&item.barcode===null&&typeof item.contentId==='number'&&Number.isSafeInteger(item.contentId)&&item.contentId>0);
  const seen = new Set<string>(), failed: string[] = [],failedContentIds:number[]=[];
  for (const item of value.items) {
    if (!record(item))return null;
    const identity=content?String(item.contentId):validBarcode(item.barcode)?item.barcode:null;
    if (identity===null || seen.has(identity) || (item.state !== 'SUCCESS' && item.state !== 'FAILED') ||
        !Array.isArray(item.failureReasons) || item.failureReasons.length > 1 || (item.state === 'SUCCESS' && item.failureReasons.length !== 0) ||
        !item.failureReasons.every(reason => typeof reason === 'string' && reason.length <= 200)) return null;
    seen.add(identity);
    if (item.state === 'FAILED'){if(content)failedContentIds.push(Number(item.contentId));else failed.push(identity);}
  }
  const itemCount = value.items.length, failedItemCount = content?failedContentIds.length:failed.length;
  const expectedState = failedItemCount === 0 ? 'SUCCEEDED' : failedItemCount === itemCount ? 'FAILED' : 'PARTIALLY_FAILED';
  if (value.state !== expectedState || value.failedItemCount !== failedItemCount) return null;
  return { itemCount, successfulItemCount: itemCount - failedItemCount, failedItemCount,
    failedBarcodes: failed.slice(0, 50), omittedFailedBarcodeCount: Math.max(0, failed.length - 50),...(content?{identityKind:'content' as const,failedContentIds:failedContentIds.slice(0,50),omittedFailedContentIdCount:Math.max(0,failedContentIds.length-50)}:{}) };
}
