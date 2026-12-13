import type { ReceiptHistory } from '../lib/receipt-history.ts';

export const historyId = (kind: number, index = 1) => `${kind}0000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
export const historyActor = historyId(9);
export function historyFixture(id = historyId(6)): { item: ReceiptHistory } {
  return { item: { receiptId: id, createdAt: '2026-10-02T12:34:56.789Z', reason: 'Two cartons checked together <script>window.historyInjected=true</script>', totalQuantity: 7, lines: [
    { variantId: historyId(0, 1), productId: historyId(2, 1), productName: 'Original archived dress <img src=x onerror=window.historyInjected=true>', sku: ' MiXeD-SKU ', barcode: '000AbC-1', options: Object.fromEntries([[' BEDEN ', ''], ['Renk🌺', 'I\u0307'], ['__proto__', 'literal']]), quantity: 2, movementId: historyId(5, 1), balanceBefore: -7, balanceAfter: -5, reserved: 1, allocated: 2, safety: 1, suspendedBefore: true, suspended: true, available: 0, inventoryVersionBefore: 7, inventoryVersion: 8, openIssuesBefore: { count: 1, kinds: ['count_shortfall'] }, openIssues: { count: 2, kinds: ['count_shortfall'] } },
    { variantId: historyId(0, 2), productId: historyId(2, 2), productName: 'Original second dress', sku: 'HISTORICAL-SKU-2', barcode: '', options: {}, quantity: 5, movementId: historyId(5, 2), balanceBefore: 20, balanceAfter: 25, reserved: 1, allocated: 2, safety: 1, suspendedBefore: false, suspended: false, available: 21, inventoryVersionBefore: 10, inventoryVersion: 11, openIssuesBefore: { count: 0, kinds: [] }, openIssues: { count: 0, kinds: [] } },
  ] } };
}
