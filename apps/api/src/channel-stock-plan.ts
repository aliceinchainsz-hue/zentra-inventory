import { z } from 'zod';
import { asObject, TrendyolError } from './channels/index.js';
import type { ProviderPage } from './channels/index.js';

export const stockSnapshotSchema = z.object({ heldAllocation: z.number().int().min(0).max(20000), targetAllocation: z.number().int().min(0).max(20000), awaiting: z.number().int().min(0).max(1000000000), balanceVersion: z.number().int().positive(), zeroSafety: z.boolean().optional() }).strict();
export function remoteStock(page: ProviderPage, barcode: string): number {
  const matches = page.content.flatMap(content => Array.isArray(content.variants) ? content.variants : []).map(asObject).filter(v => v.barcode === barcode);
  if (matches.length !== 1 || !Number.isSafeInteger(matches[0]!.quantity) || Number(matches[0]!.quantity) < 0 || Number(matches[0]!.quantity) > 20000) throw new TrendyolError('INVALID_RESPONSE', 'Kanal stok okuması tek bir doğrulanmış varyant içermelidir.');
  return Number(matches[0]!.quantity);
}
export function intendedChannelStock(snapshot: z.infer<typeof stockSnapshotSchema>): number {
  const value = stockSnapshotSchema.parse(snapshot);
  if (value.zeroSafety) { if (value.targetAllocation !== value.heldAllocation) throw new Error('SAFETY_STOP_MUST_HOLD_ALLOCATION'); return 0; }
  if (value.targetAllocation > value.heldAllocation || value.awaiting > value.targetAllocation) throw new Error('ALLOCATION_COMMITMENT_EXCEEDED');
  return value.targetAllocation - value.awaiting;
}
export function expectedStockAfterSales(sentQuantity: number, consumedAfterDispatch: number): number {
  if (!Number.isSafeInteger(sentQuantity) || sentQuantity < 0 || sentQuantity > 20000 || !Number.isSafeInteger(consumedAfterDispatch) || consumedAfterDispatch < 0) throw new Error('STOCK_RECONCILIATION_INVALID');
  return Math.max(0, sentQuantity - consumedAfterDispatch);
}
