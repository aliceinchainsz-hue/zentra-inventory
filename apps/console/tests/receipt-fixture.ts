import { createHash } from 'node:crypto';
import type { ReceiptIntent, ReceiptLookup, ReceiptResult } from '../lib/receipt-contract.ts';
export const actorId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const key = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const fixtureId = (kind: number, index: number) => `${kind}0000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
export function lookupItem(index = 1): ReceiptLookup {
  const balance = index === 1 ? -7 : 20, suspended = index === 1;
  return { variantId: fixtureId(0, index), productId: fixtureId(2, index), productName: `Receipt product ${index}`, productStatus: 'active',
    sku: index === 1 ? ' MiXeD-SKU ' : `SKU-${index}`, barcode: `000AbC-${index}`, options: { ' BEDEN ': '', 'Renk🌺': 'I\u0307', ['__proto__']: 'literal' },
    balance, reserved: 1, allocated: 2, safety: 1, suspended, available: suspended ? 0 : balance - 4, inventoryVersion: 7,
    openIssues: { count: suspended ? 1 : 0, kinds: suspended ? ['count_shortfall'] : [] }, reviewToken: 'a'.repeat(64) };
}
export function fixtureHash(actor: string, intent: ReceiptIntent) {
  // Independent server-contract serialization; guards and display data are excluded.
  return createHash('sha256').update(JSON.stringify([actor.toLowerCase(), 'POST', '/inventory/receipts', {
    lines: intent.lines.map(line => ({ quantity: line.quantity, variantId: line.variantId })), reason: intent.reason,
  }])).digest('hex');
}
export function receiptResult(intent: ReceiptIntent, operationKey = key, actor = actorId, items: ReceiptLookup[] = intent.lines.map((_, index) => lookupItem(index + 1))): ReceiptResult {
  return { receiptId: fixtureId(4, 1), actorId: actor, idempotencyKey: operationKey, intentHash: fixtureHash(actor, intent), intent,
    createdAt: '2026-10-02T12:00:00.000Z', totalQuantity: intent.lines.reduce((sum, line) => sum + line.quantity, 0),
    lines: intent.lines.map((line, index) => {
      const item = items.find(item => item.variantId.toLowerCase() === line.variantId)!;
      const balanceAfter = item.balance + line.quantity;
      const shortage = balanceAfter < item.reserved + item.allocated + item.safety, suspended = item.suspended || shortage;
      return { variantId: line.variantId, productId: item.productId, productName: item.productName, sku: item.sku, barcode: item.barcode, options: item.options,
        quantity: line.quantity, movementId: fixtureId(5, index + 1), balanceBefore: item.balance, balanceAfter,
        reserved: item.reserved, allocated: item.allocated, safety: item.safety, suspendedBefore: item.suspended, suspended,
        available: suspended ? 0 : Math.max(0, balanceAfter - item.reserved - item.allocated - item.safety),
        inventoryVersionBefore: item.inventoryVersion, inventoryVersion: item.inventoryVersion + 1, openIssuesBefore: item.openIssues,
        openIssues: { count: item.openIssues.count + (shortage ? 1 : 0), kinds: [...new Set([...item.openIssues.kinds, ...(shortage ? ['count_shortfall'] : [])])].sort() } };
    }) };
}
