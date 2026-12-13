import { TrendyolError } from './types.js';
import type { BatchItemResult, BatchResult, ListingState, ProductStatus } from './types.js';

export function asObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function parseBatchResult(payload: unknown, expectedBarcodes?: readonly string[], expectedContentIds?:readonly number[]): BatchResult {
  const data = asObject(payload);
  if (typeof data.batchRequestId !== 'string' || !Array.isArray(data.items)) {
    throw new TrendyolError('INVALID_RESPONSE', 'Sağlayıcı toplu işlem yanıtı doğrulanamadı.');
  }
  const items: BatchItemResult[] = data.items.map((value: unknown) => {
    const item = asObject(value);
    const request = asObject(item.requestItem);
    const barcode = request.barcode ?? asObject(request.product).barcode ?? asObject(request.updateRequest).barcode;
    const contentId=asObject(request.updateRequest).contentId??request.contentId;
    const failureReasons = Array.isArray(item.failureReasons) && item.failureReasons.length > 0
      ? ['Sağlayıcı öğe işlemini reddetti; yetkili panel üzerinden ayrıntıyı kontrol edin.'] : [];
    const state = ['SUCCESS', 'FAILED', 'IN_PROGRESS'].includes(String(item.status)) ? item.status as BatchItemResult['state'] : 'UNKNOWN';
    return { barcode: typeof barcode === 'string' ? barcode : null,
      ...(expectedContentIds?{contentId:Number.isSafeInteger(contentId)&&Number(contentId)>0?Number(contentId):null}:{}),
      state: state === 'SUCCESS' && failureReasons.length ? 'UNKNOWN' : state, failureReasons };
  });
  const status = data.status === 'IN_PROGRESS' || data.status === 'COMPLETED' ? data.status : null;
  const declaredCount = Number.isSafeInteger(data.itemCount) && Number(data.itemCount) >= 0 ? Number(data.itemCount) : items.length;
  const expected = expectedContentIds ? new Set<string|number>(expectedContentIds) : expectedBarcodes ? new Set<string|number>(expectedBarcodes) : null;
  const actual = new Set(items.map((item) => expectedContentIds?item.contentId:item.barcode));
  const presentBarcodes:Array<string|number> = items.map(item=>expectedContentIds?item.contentId:item.barcode).filter((value):value is string|number=>value!==null&&value!==undefined);
  const uniqueBarcodes = new Set(presentBarcodes).size === presentBarcodes.length;
  const completeCoverage = items.length > 0 && declaredCount === items.length && uniqueBarcodes && (!expected || (
    expected.size === (expectedContentIds??expectedBarcodes)!.length && actual.size === items.length && expected.size === actual.size && [...expected].every((barcode) => actual.has(barcode))
  ));
  const unknown = items.some((item) => item.state === 'UNKNOWN') || (data.status !== undefined && status === null) || Boolean(expectedContentIds&&status===null);
  const failedItemCount = items.filter((item) => item.state === 'FAILED').length;
  const terminal = completeCoverage && !unknown && status !== 'IN_PROGRESS' && items.every((item) => item.state === 'SUCCESS' || item.state === 'FAILED');
  let state: BatchResult['state'] = 'PENDING';
  if (unknown || !completeCoverage) state = 'UNKNOWN';
  else if (terminal) state = failedItemCount === 0 ? 'SUCCEEDED' : failedItemCount === items.length ? 'FAILED' : 'PARTIALLY_FAILED';
  return { batchRequestId: data.batchRequestId, status, state, terminal, items, failedItemCount, itemCount: declaredCount };
}

/** Approval is separate from a provider's explicit onSale observation. */
export function mapListingState(value: unknown): ListingState {
  const data = asObject(value);
  if (data.blacklisted === true) return 'BLOCKED';
  if (data.locked === true) return 'LOCKED';
  if (data.archived === true) return 'ARCHIVED';
  if (data.status === 'rejected') return 'REJECTED';
  if (data.status === 'pendingApproval') return 'PENDING_APPROVAL';
  if (data.onSale === true) return 'ON_SALE';
  if (data.onSale === false) return 'NOT_ON_SALE';
  if (data.approved === true) return 'APPROVED';
  return 'UNKNOWN';
}

export function parseProductStatus(value: unknown): ProductStatus {
  const data = asObject(value);
  if (typeof data.barcode !== 'string') throw new TrendyolError('INVALID_RESPONSE', 'Ürün durum yanıtı doğrulanamadı.');
  return {
    barcode: data.barcode,
    approved: typeof data.approved === 'boolean' ? data.approved : null,
    archived: typeof data.archived === 'boolean' ? data.archived : null,
    listingId: typeof data.listingId === 'string' ? data.listingId : null,
    contentId: Number.isSafeInteger(data.contentId) ? Number(data.contentId) : null,
    state: mapListingState(data),
  };
}
