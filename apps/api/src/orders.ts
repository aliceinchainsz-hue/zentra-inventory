import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Db, hash, canonicalUuid } from './db.js';
import { lockCatalogBarcodes } from './catalog-barcode-locks.js';
import { issue, lockBalance, movement, openShortfall, recordShortfall, type Balance } from './inventory.js';

const textId = z.string().min(1).max(200);
const millis = z.number().int().nonnegative().max(8640000000000000).nullable();
const normalizedLine = z.object({
  lineId: textId.nullable(), barcode: textId.nullable(), quantity: z.number().int().positive().max(1000000).nullable(),
  status: z.string().max(80), unitPriceCents: z.number().int().nonnegative().max(2000000000).nullable(),
}).strict();
const normalizedPackage = z.object({
  sellerId: textId, orderNumber: textId, packageId: textId, status: z.string().max(80),
  lastModifiedAt: millis, orderDate: millis, createdBy: z.string().max(80).nullable(),
  originPackageIds: z.array(textId).max(200), lines: z.array(normalizedLine).max(1000),
}).strict();
export type NormalizedOrderLine = z.infer<typeof normalizedLine>;
export type NormalizedOrderPackage = z.infer<typeof normalizedPackage>;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function identifier(value: unknown): string | null {
  if (typeof value === 'string' && value.length > 0 && value.length <= 200) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  return null;
}
function timestamp(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000 ? value : null;
}
function statusText(value: unknown): string {
  return typeof value === 'string' && value.length <= 80 ? value : 'Unknown';
}

/** Only inventory facts are retained. Customer, address, contact and tax fields never leave this boundary. */
export function normalizeTrendyolPackage(raw: unknown, expectedSellerId: string): NormalizedOrderPackage {
  const input = record(raw);
  const seller = identifier(input.supplierId ?? input.sellerId);
  if (seller !== null && seller !== expectedSellerId) throw new Error('Sipariş satıcı kimliği bağlı hesapla uyuşmuyor.');
  const packageStatus = statusText(input.shipmentPackageStatus ?? input.status);
  const lines = Array.isArray(input.lines) ? input.lines.map(value => {
    const line = record(value);
    const lineSeller = identifier(line.sellerId);
    if (lineSeller !== null && lineSeller !== expectedSellerId) throw new Error('Sipariş satırının satıcı kimliği bağlı hesapla uyuşmuyor.');
    const quantity = typeof line.quantity === 'number' && Number.isSafeInteger(line.quantity) && line.quantity > 0 && line.quantity <= 1000000 ? line.quantity : null;
    const cents = typeof line.lineUnitPrice === 'number' && Number.isFinite(line.lineUnitPrice) ? Math.round(line.lineUnitPrice * 100) : null;
    return {
      lineId: identifier(line.lineId), barcode: identifier(line.barcode), quantity,
      status: statusText(line.orderLineItemStatusName ?? packageStatus),
      unitPriceCents: cents !== null && Number.isSafeInteger(cents) && cents >= 0 && cents <= 2000000000 ? cents : null,
    };
  }) : [];
  return normalizedPackage.parse({
    sellerId: expectedSellerId, orderNumber: identifier(input.orderNumber),
    packageId: identifier(input.shipmentPackageId ?? input.id), status: packageStatus,
    lastModifiedAt: timestamp(input.lastModifiedDate), orderDate: timestamp(input.orderDate),
    createdBy: typeof input.createdBy === 'string' && input.createdBy.length <= 80 ? input.createdBy : null,
    originPackageIds: Array.isArray(input.originPackageIds) ? input.originPackageIds.map(identifier).filter((value): value is string => value !== null) : [],
    lines,
  });
}

const confirmedStatuses = new Set(['Created', 'Picking', 'Invoiced', 'Shipped', 'Delivered', 'AtCollectionPoint', 'UnDelivered']);
const ambiguousStatuses = new Set(['Cancelled', 'Canceled', 'Returned', 'UnSupplied', 'UnPacked']);
export interface PriorOrderLine {
  appliedQuantity: number; observedQuantity: number | null; lastModifiedAt: number | null;
  status: string; barcode: string | null; awaitingQuantity: number;
}
export interface LinePlan { delta: number; awaiting: number; stale: boolean; review: string | null }

/** A package is an observation, not another sale. Only a verified increase in a canonical line has a debit. */
export function planOrderLine(line: NormalizedOrderLine, pkg: NormalizedOrderPackage, prior: PriorOrderLine | null): LinePlan {
  const unchanged = { delta: 0, awaiting: prior?.awaitingQuantity ?? 0, stale: false, review: null };
  if (prior && prior.lastModifiedAt !== null && pkg.lastModifiedAt !== null && pkg.lastModifiedAt < prior.lastModifiedAt) return { ...unchanged, stale: true };
  if (!line.lineId || !line.barcode || line.quantity === null) return { ...unchanged, review: 'incomplete_order_line' };
  if (prior?.barcode && prior.barcode !== line.barcode) return { ...unchanged, review: 'order_line_identity_changed' };
  if (pkg.lastModifiedAt === null || prior && prior.lastModifiedAt === null) return { ...unchanged, review: 'order_timestamp_missing' };
  if (prior && pkg.lastModifiedAt === prior.lastModifiedAt && (line.quantity !== prior.observedQuantity || line.status !== prior.status)) return { ...unchanged, review: 'conflicting_order_snapshot' };
  if (line.status === 'Awaiting') return { ...unchanged, awaiting: prior?.appliedQuantity ? 0 : line.quantity };
  if (ambiguousStatuses.has(line.status)) return { ...unchanged, review: 'cancellation_or_package_review' };
  if (!confirmedStatuses.has(line.status)) return { ...unchanged, review: 'unrecognized_order_status' };
  const delta = Math.max(0, line.quantity - (prior?.appliedQuantity ?? 0));
  const derivedPackage = pkg.createdBy !== 'order-creation' || pkg.originPackageIds.length > 0;
  if (derivedPackage && delta > 0) return { ...unchanged, review: 'package_lineage_review' };
  if (prior && line.quantity < prior.appliedQuantity) return { ...unchanged, awaiting: 0, review: 'confirmed_quantity_decreased' };
  return { delta, awaiting: 0, stale: false, review: null };
}

function stablePackage(input: NormalizedOrderPackage): NormalizedOrderPackage {
  return { ...input, originPackageIds: [...input.originPackageIds].sort(), lines: [...input.lines].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) };
}
const reviewDetail = 'Dış siparişin stok etkisi otomatik kesinleştirilemedi. Paket ailesi ve mevcut satış hareketi birlikte incelenmeli; otomatik stok artışı yapılmadı.';

@Injectable()
export class OrderService {
  constructor(@Inject(Db) private readonly db: Db) {}

  async ingestProvider(raw: unknown, sellerId: string) { return this.ingest(normalizeTrendyolPackage(raw, sellerId)); }

  /** Service-only entrypoint: no public unauthenticated route may invoke order ingestion. */
  async ingest(raw: NormalizedOrderPackage) {
    const payload = stablePackage(normalizedPackage.parse(raw));
    const eventKey = hash(JSON.stringify(payload));
    const source = `trendyol-order:${payload.sellerId}`;
    const inbox = await this.db.tx(async c => {
      // Persisted intake precedes processing. An identity correction and this
      // exact retained barcode footprint must not pass each other unnoticed.
      await lockCatalogBarcodes(c, payload.lines.map(line => line.barcode).filter((value): value is string => value !== null));
      const result = await c.query('INSERT INTO integration_inbox(id,source,event_key,payload) VALUES($1,$2,$3,$4) ON CONFLICT(source,event_key) DO UPDATE SET event_key=EXCLUDED.event_key RETURNING id,status', [randomUUID(), source, eventKey, JSON.stringify(payload)]);
      return result.rows[0];
    });
    if (inbox.status !== 'pending') return { id: inbox.id, status: inbox.status, duplicate: true };
    try { return await this.process(inbox.id, payload); }
    catch (error) {
      await this.db.query("UPDATE integration_inbox SET error='Sipariş işlenemedi; kalıcı kayıt yeniden denenmeyi bekliyor.' WHERE id=$1 AND status='pending'", [inbox.id]);
      throw error;
    }
  }

  private async process(inboxId: string, pkg: NormalizedOrderPackage) {
    return this.db.tx(async c => {
      const orderIdentity = JSON.stringify([pkg.sellerId, pkg.orderNumber]);
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`trendyol-order:${orderIdentity}`]);
      const inbox = (await c.query('SELECT status FROM integration_inbox WHERE id=$1 FOR UPDATE', [inboxId])).rows[0];
      if (inbox.status !== 'pending') return { id: inboxId, status: inbox.status, duplicate: true };
      let order = (await c.query('SELECT * FROM external_orders WHERE seller_id=$1 AND order_number=$2', [pkg.sellerId, pkg.orderNumber])).rows[0];
      if (!order) {
        const saleId = randomUUID();
        await c.query("INSERT INTO sales(id,channel,external_id,status) VALUES($1,'trendyol',$2,'pending')", [saleId, orderIdentity]);
        await c.query('INSERT INTO external_orders(sale_id,seller_id,order_number,last_modified,order_date) VALUES($1,$2,$3,$4,$5)', [saleId, pkg.sellerId, pkg.orderNumber, pkg.lastModifiedAt, pkg.orderDate]);
        order = { sale_id: saleId };
      }
      const saleId: string = order.sale_id;
      // Returns and manual inspection take the sale before balances. Match that
      // lock order so an incoming package cannot deadlock with physical intake.
      await c.query('SELECT id FROM sales WHERE id=$1 FOR UPDATE', [saleId]);
      const existingPackage = (await c.query('SELECT * FROM external_packages WHERE seller_id=$1 AND package_id=$2', [pkg.sellerId, pkg.packageId])).rows[0];
      if (existingPackage && existingPackage.sale_id !== saleId) {
        await issue(c, null, inboxId, 'package_order_identity_changed', reviewDetail);
        await c.query("UPDATE sales SET status='needs_review',updated_at=now() WHERE id=$1", [saleId]);
        await c.query("UPDATE integration_inbox SET status='quarantined',error='Paket başka ana siparişle eşleşiyor.' WHERE id=$1", [inboxId]);
        return { id: inboxId, status: 'quarantined', duplicate: false };
      }
      if (!existingPackage || pkg.lastModifiedAt !== null && (existingPackage.last_modified === null || pkg.lastModifiedAt >= Number(existingPackage.last_modified))) {
        await c.query('INSERT INTO external_packages(seller_id,package_id,sale_id,status,created_by,origin_package_ids,last_modified,line_ids) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(seller_id,package_id) DO UPDATE SET status=EXCLUDED.status,created_by=EXCLUDED.created_by,origin_package_ids=EXCLUDED.origin_package_ids,last_modified=EXCLUDED.last_modified,line_ids=EXCLUDED.line_ids,updated_at=now()', [pkg.sellerId, pkg.packageId, saleId, pkg.status, pkg.createdBy, JSON.stringify(pkg.originPackageIds), pkg.lastModifiedAt, JSON.stringify(pkg.lines.map(line => line.lineId))]);
      }
      const previousLines = (await c.query('SELECT * FROM external_order_lines WHERE sale_id=$1', [saleId])).rows;
      const priorMap = new Map(previousLines.map(row => [row.external_line_id, row]));
      const barcodes = [...new Set(pkg.lines.map(line => line.barcode).filter((value): value is string => value !== null))];
      const variants = barcodes.length ? (await c.query('SELECT id,barcode FROM variants WHERE barcode=ANY($1::text[])', [barcodes])).rows : [];
      const byBarcode = new Map(variants.map(row => [row.barcode as string, row.id as string]));
      const variantIds = [...new Set([...variants.map(row => row.id as string), ...previousLines.map(row => row.variant_id as string | null).filter((value): value is string => value !== null)])].sort();
      const balances = new Map<string, Balance>();
      for (const id of variantIds) balances.set(id, await lockBalance(c, id));
      const cutoffRow = (await c.query("SELECT value FROM system_state WHERE key=$1", [`trendyol_order_cutover:${pkg.sellerId}`])).rows[0];
      const cutoff = typeof cutoffRow?.value === 'number' ? cutoffRow.value : null;
      const baselineAmbiguous = cutoff !== null && (pkg.orderDate === null || pkg.orderDate < cutoff);
      const counts = new Map<string, number>();
      for (const line of pkg.lines) if (line.lineId) counts.set(line.lineId, (counts.get(line.lineId) ?? 0) + 1);
      let reviews = 0;
      if (!pkg.lines.length) { reviews++; await issue(c, null, inboxId, 'empty_order_package', reviewDetail); }

      for (const [index, line] of pkg.lines.entries()) {
        const previous = line.lineId ? priorMap.get(line.lineId) : undefined;
        const reference = hash(JSON.stringify([pkg.sellerId, pkg.orderNumber, line.lineId ?? `missing:${inboxId}:${index}`]));
        const previousVariantId = previous?.variant_id as string | null | undefined;
        const variantId = previousVariantId ?? (line.barcode ? byBarcode.get(line.barcode) : undefined) ?? null;
        const prior: PriorOrderLine | null = previous ? {
          appliedQuantity: previous.applied_quantity, observedQuantity: previous.observed_quantity,
          lastModifiedAt: previous.last_modified === null ? null : Number(previous.last_modified),
          status: previous.status, barcode: previous.barcode, awaitingQuantity: previous.awaiting_quantity,
        } : null;
        const plan = planOrderLine(line, pkg, prior);
        if (plan.stale) continue;
        let reason = plan.review;
        if (!variantId) reason = 'unknown_order_barcode';
        if (line.lineId && (counts.get(line.lineId) ?? 0) > 1) reason = 'duplicate_package_line';
        if (baselineAmbiguous && plan.delta > 0) reason = 'opening_balance_review';
        if (reason) { reviews++; await issue(c, variantId, reference, reason, reviewDetail); }
        if (!line.lineId) continue;
        const delta = reason ? 0 : plan.delta;
        const applied = (prior?.appliedQuantity ?? 0) + delta;
        const awaiting = reason ? prior?.awaitingQuantity ?? 0 : plan.awaiting;
        if (variantId && delta > 0) {
          const balance = balances.get(variantId)!;
          // INV-002: debit only what physically exists; the rest becomes an open shortfall.
          const debit = Math.min(delta, Math.max(0, balance.balance)), shortfall = delta - debit;
          const allocationConsumed = Math.min(balance.allocated, delta);
          await movement(c, balance, 'trendyol_sale', -debit, `${reference}:${applied}`, 'Doğrulanmış Trendyol satış satırı; paket tekrarları ayrı satış değildir.', null, 0, -allocationConsumed);
          balance.balance -= debit; balance.allocated -= allocationConsumed; balance.version++;
          if (shortfall > 0) {
            reviews++;
            const open = await openShortfall(c, variantId, reference, 'trendyol_sale_stock_shortfall');
            await recordShortfall(c, variantId, reference, 'trendyol_sale_stock_shortfall', open + shortfall, `Dış satış kaydedildi; fiziksel stok ${shortfall} adet yetersiz. Bakiye eksiye düşürülmedi, eksik miktar açık stok açığı olarak incelemede.`);
          } else if (allocationConsumed < delta || balance.balance < balance.reserved + balance.allocated + balance.safety) {
            reviews++; await issue(c, variantId, reference, 'trendyol_sale_stock_shortfall', 'Dış satış kaydedildi; tahsis veya stok yetersiz. Varyantın yeni satışları durduruldu.');
          }
        }
        await c.query('INSERT INTO external_order_lines(id,sale_id,external_line_id,variant_id,barcode,observed_quantity,applied_quantity,awaiting_quantity,unit_price_cents,status,last_modified,last_package_id,needs_review) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT(sale_id,external_line_id) DO UPDATE SET variant_id=EXCLUDED.variant_id,barcode=EXCLUDED.barcode,observed_quantity=EXCLUDED.observed_quantity,applied_quantity=EXCLUDED.applied_quantity,awaiting_quantity=EXCLUDED.awaiting_quantity,unit_price_cents=EXCLUDED.unit_price_cents,status=EXCLUDED.status,last_modified=EXCLUDED.last_modified,last_package_id=EXCLUDED.last_package_id,needs_review=external_order_lines.needs_review OR EXCLUDED.needs_review,updated_at=now()', [previous?.id ?? randomUUID(), saleId, line.lineId, variantId, previous?.barcode ?? line.barcode, line.quantity, applied, awaiting, line.unitPriceCents ?? previous?.unit_price_cents ?? null, line.status, pkg.lastModifiedAt, pkg.packageId, !!reason]);
      }
      for (const [variantId, balance] of balances) {
        const waiting = Number((await c.query('SELECT coalesce(sum(awaiting_quantity),0) AS n FROM external_order_lines WHERE variant_id=$1', [variantId])).rows[0].n);
        if (waiting > balance.allocated) { reviews++; await issue(c, variantId, `${inboxId}:${variantId}`, 'trendyol_awaiting_exceeds_allocation', 'Ödeme kontrolündeki Trendyol adetleri ayrılmış kapasiteyi aşıyor. Web rezervasyonu tekrar düşülmedi; varyant incelemeye alındı.'); }
      }
      const appliedTotal = Number((await c.query('SELECT coalesce(sum(applied_quantity),0) AS n FROM external_order_lines WHERE sale_id=$1', [saleId])).rows[0].n);
      await c.query("UPDATE sales SET status=CASE WHEN status='needs_review' OR $2 THEN 'needs_review' WHEN $3>0 THEN 'confirmed' ELSE 'pending' END,updated_at=now() WHERE id=$1", [saleId, reviews > 0, appliedTotal]);
      await c.query('UPDATE external_orders SET last_modified=CASE WHEN last_modified IS NULL THEN $2::bigint WHEN $2::bigint IS NULL THEN last_modified ELSE greatest(last_modified,$2::bigint) END WHERE sale_id=$1', [saleId, pkg.lastModifiedAt]);
      const status = reviews ? 'quarantined' : 'processed';
      await c.query('UPDATE integration_inbox SET status=$2,error=$3 WHERE id=$1', [inboxId, status, reviews ? reviewDetail : null]);
      return { id: inboxId, status, duplicate: false };
    });
  }

  async list() {
    const result = await this.db.query('SELECT s.*,e.seller_id,e.order_number FROM sales s LEFT JOIN external_orders e ON e.sale_id=s.id ORDER BY s.created_at DESC LIMIT 200');
    return { items: result.rows.map(row => ({ id: row.id, channel: row.channel, manualSource: row.manual_source ?? null, externalId: row.external_id, orderNumber: row.order_number ?? null, sellerId: row.seller_id ?? null, status: row.status, totalCents: row.channel === 'website' ? row.total_cents : null, expiresAt: row.expires_at, createdAt: row.created_at, updatedAt: row.updated_at })) };
  }

  async detail(rawId: string) {
    const id = canonicalUuid(z.string().uuid().parse(rawId));
    return this.db.tx(async c => {
      // Read one coherent persisted state without acquiring sales or stock write locks.
      await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const sale = (await c.query('SELECT s.*,e.seller_id,e.order_number FROM sales s LEFT JOIN external_orders e ON e.sale_id=s.id WHERE s.id=$1', [id])).rows[0];
      if (!sale) throw new NotFoundException('Satış kaydı bulunamadı.');
      const storedLines = (await c.query('SELECT l.*,v.sku,v.barcode,v.options,p.name AS product_name FROM sale_lines l JOIN variants v ON v.id=l.variant_id JOIN products p ON p.id=v.product_id WHERE l.sale_id=$1 ORDER BY v.sku,l.id', [id])).rows;
      const externalLines = sale.channel === 'trendyol' ? (await c.query('SELECT l.*,v.sku,v.options,p.name AS product_name FROM external_order_lines l LEFT JOIN variants v ON v.id=l.variant_id LEFT JOIN products p ON p.id=v.product_id WHERE l.sale_id=$1 ORDER BY l.external_line_id,l.id', [id])).rows : [];
      const reservations = (await c.query('SELECT variant_id,quantity,status,expires_at FROM inventory_reservations WHERE sale_id=$1 ORDER BY variant_id', [id])).rows;
      const reservationByVariant = new Map(reservations.map(r => [r.variant_id, { quantity: r.quantity, status: r.status, expiresAt: r.expires_at }]));
      const lines = externalLines.length ? externalLines.map(line => ({
        id: line.id, variantId: line.variant_id, externalLineId: line.external_line_id, productName: line.product_name ?? null,
        sku: line.sku ?? null, barcode: line.barcode, options: line.options ?? {}, quantity: line.observed_quantity,
        unitPriceCents: line.unit_price_cents, appliedQuantity: line.applied_quantity, awaitingQuantity: line.awaiting_quantity,
        reservation: reservationByVariant.get(line.variant_id) ?? null,
      })) : storedLines.map(line => ({
        id: line.id, variantId: line.variant_id, externalLineId: line.external_line_id, productName: line.product_name,
        sku: line.sku, barcode: line.barcode, options: line.options, quantity: line.quantity,
        unitPriceCents: line.unit_price_cents, appliedQuantity: line.applied_quantity, awaitingQuantity: 0,
        reservation: reservationByVariant.get(line.variant_id) ?? null,
      }));
      // Provider debits use the canonical order-line hash plus its applied quantity.
      const externalReferences = sale.seller_id && sale.order_number ? externalLines.map(line => `${hash(JSON.stringify([sale.seller_id, sale.order_number, line.external_line_id]))}:%`) : [];
      const movements = (await c.query("SELECT m.*,v.sku,p.name AS product_name FROM inventory_movements m JOIN variants v ON v.id=m.variant_id JOIN products p ON p.id=v.product_id WHERE (m.reference=$1 AND m.kind IN ('web_reserve','web_release','web_expire','website_sale','manual_sale')) OR (m.kind='trendyol_sale' AND m.reference LIKE ANY($2::text[])) ORDER BY m.created_at,m.id", [id, externalReferences])).rows.map(m => ({
        id: m.id, variantId: m.variant_id, sku: m.sku, productName: m.product_name, kind: m.kind, delta: m.delta,
        reservedDelta: m.reserved_delta, allocatedDelta: m.allocated_delta, balanceAfter: m.balance_after,
        reference: m.reference, reason: m.reason, createdAt: m.created_at,
      }));
      return {
        id: sale.id, channel: sale.channel, manualSource: sale.manual_source ?? null, externalId: sale.external_id, orderNumber: sale.order_number ?? null,
        status: sale.status, totalCents: sale.channel === 'website' ? sale.total_cents : null,
        expiresAt: sale.expires_at, createdAt: sale.created_at, updatedAt: sale.updated_at, lines, movements,
      };
    });
  }

  /** Replays durable pending inbox records after a worker restart; review records stay quarantined. */
  async processPending(limit = 20) {
    const result = await this.db.query("SELECT payload FROM integration_inbox WHERE source LIKE 'trendyol-order:%' AND status='pending' ORDER BY created_at LIMIT $1", [Math.max(1, Math.min(100, Math.floor(limit)))]);
    let processed = 0;
    for (const row of result.rows) { await this.ingest(normalizedPackage.parse(row.payload)); processed++; }
    return { processed };
  }
}
