import { Inject, Injectable, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Db, canonicalUuid, idempotent, audit, type Tx } from './db.js';
import { available, movement, issue, type Balance } from './inventory.js';
import type { Actor } from './auth.js';
import { requireCapability } from './permissions.js';
import {
  POSTGRES_INTEGER_MAX, receiptInputSchema, receiptLookupSchema, receiptOperationKey,
  sortedReceiptLines, receiptIntent, receiptIntentSignature, receiptIssueSummary, receiptReviewToken,
  type ReceiptLookupItem, type ReceiptOpenIssue, type ReceiptLineResult, type ReceiptResult, type ReceiptAttemptResult,
} from './goods-receipt-input.js';

type ReceiptRow = Balance & { sku: string; barcode: string; options: Record<string, string>; product_name: string; product_status: string };
const receiptProjection = `SELECT b.*,v.sku,v.barcode,v.options,v.product_id,p.name AS product_name,p.status AS product_status
  FROM inventory_balances b JOIN variants v ON v.id=b.variant_id JOIN products p ON p.id=v.product_id`;
const scope = (actorId: string) => `goods-receipt:${canonicalUuid(actorId)}`;
const changedReview = () => new ConflictException({ code: 'RECEIPT_REVIEW_CHANGED', message: 'Stok veya ürün inceleme bilgileri değişti. Aynı mal kabulünü güncel bilgilerle yeniden inceleyin.' });

async function currentActor(c: Tx, actor: Actor, admin: boolean, lock = false) {
  const current = (await c.query(`SELECT active,role FROM users WHERE id=$1${lock ? ' FOR SHARE' : ''}`, [canonicalUuid(z.string().uuid().parse(actor.id))])).rows[0];
  if (!current?.active || !['admin', 'operator'].includes(current.role) || (admin && current.role !== 'admin')) throw new ForbiddenException(admin ? 'Bu işlem için aktif yönetici yetkisi gerekli.' : 'Aktif kullanıcı yetkisi gerekli.');
}
async function openIssues(c: Tx, id: string): Promise<ReceiptOpenIssue[]> {
  return (await c.query('SELECT id,kind,reference,detail FROM stock_issues WHERE variant_id=$1 AND resolved_at IS NULL ORDER BY id', [id])).rows as ReceiptOpenIssue[];
}
function lookupItem(row: ReceiptRow, issues: ReceiptOpenIssue[]): ReceiptLookupItem {
  const item: Omit<ReceiptLookupItem, 'reviewToken'> = {
    variantId: row.variant_id, productId: row.product_id, productName: row.product_name, productStatus: row.product_status,
    sku: row.sku, barcode: row.barcode, options: row.options,
    balance: row.balance, reserved: row.reserved, allocated: row.allocated, safety: row.safety,
    suspended: row.suspended, available: available(row), inventoryVersion: row.version,
    openIssues: receiptIssueSummary(issues),
  };
  return { ...item, reviewToken: receiptReviewToken(item, issues) };
}

@Injectable()
export class GoodsReceiptsService {
  constructor(@Inject(Db) private readonly db: Db) {}

  async lookup(raw: unknown, actor: Actor): Promise<{ item: ReceiptLookupItem }> {
    if (!['admin', 'operator'].includes(actor.role)) throw new ForbiddenException();
    const input = receiptLookupSchema.parse(raw);
    return this.db.tx(async c => {
      await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await currentActor(c, actor, false);
      const column = input.kind === 'id' ? 'v.id' : input.kind === 'sku' ? 'v.sku' : 'v.barcode';
      const row = (await c.query(`${receiptProjection} WHERE ${column}=$1`, [input.value])).rows[0] as ReceiptRow | undefined;
      // Parameterized equality plus JS equality preserves exact Unicode/case even
      // if the database happens to use a nondeterministic text collation.
      if (!row || (input.kind !== 'id' && row[input.kind] !== input.value)) throw new NotFoundException('Tam eşleşen varyant bulunamadı.');
      return { item: lookupItem(row, await openIssues(c, row.variant_id)) };
    });
  }

  async receive(raw: unknown, actor: Actor, rawKey: string | undefined): Promise<ReceiptResult> {
    const input = receiptInputSchema.parse(raw), key = receiptOperationKey(rawKey);
    const actorId = canonicalUuid(z.string().uuid().parse(actor.id)), intent = receiptIntent(input);
    return this.db.tx(async c => {
      // Access changes lock this user FOR UPDATE; retaining FOR SHARE makes the
      // active-admin recheck authoritative through this receipt's commit.
      await requireCapability(c,actor,'stock.adjust',{lock:true});
      return idempotent(c, scope(actorId), key, intent, async () => {
        const lines = sortedReceiptLines(input), ids = lines.map(line => line.variantId);
        // Match checkout's deterministic variant order and balance/metadata locks.
        const rows = (await c.query(`${receiptProjection} WHERE b.variant_id=ANY($1::uuid[])
          ORDER BY v.id FOR UPDATE OF b FOR SHARE OF p,v`, [ids])).rows as ReceiptRow[];
        if (rows.length !== lines.length) throw new NotFoundException('Mal kabulündeki bir varyant bulunamadı.');
        const reviewed = new Map<string, ReceiptLookupItem>();
        // Validate the complete receipt before appending even its first movement.
        for (const [index, line] of lines.entries()) {
          const row = rows[index]!;
          if (row.variant_id !== line.variantId) throw changedReview();
          const item = lookupItem(row, await openIssues(c, line.variantId));
          if (row.version !== line.inventoryVersion || item.reviewToken !== line.reviewToken) throw changedReview();
          const versionIncrements = 1 + Number(!row.suspended && row.balance + line.quantity < row.reserved + row.allocated + row.safety);
          if (row.balance + line.quantity > POSTGRES_INTEGER_MAX || row.version > POSTGRES_INTEGER_MAX - versionIncrements) throw new ConflictException({ code: 'RECEIPT_LIMIT_EXCEEDED', message: 'Mal kabulü desteklenen stok veya sürüm sınırını aşıyor. Aynı işlemi göndermeden önce stok kaydını inceleyin.' });
          reviewed.set(line.variantId, item);
        }
        const receiptId = randomUUID(), createdAt = new Date().toISOString();
        for (const [index, line] of lines.entries()) {
          const row = rows[index]!;
          await movement(c, row, 'receipt_in', line.quantity, receiptId, input.reason, actorId);
          if (row.balance + line.quantity < row.reserved + row.allocated + row.safety) await issue(c, line.variantId, receiptId, 'count_shortfall', 'Mal kabulü sonrası ayrılmış kapasite bakiyeyi aşıyor.');
        }
        // Retrieve the ledger IDs independently of the atomic website outbox using
        // the established per-variant/kind/reference unique ledger identity.
        const movements = (await c.query("SELECT id,variant_id FROM inventory_movements WHERE variant_id=ANY($1::uuid[]) AND kind='receipt_in' AND reference=$2 ORDER BY variant_id", [ids, receiptId])).rows;
        const movementIds = new Map(movements.map(row => [row.variant_id as string, row.id as string]));
        const committedRows = (await c.query(`${receiptProjection} WHERE b.variant_id=ANY($1::uuid[]) ORDER BY v.id`, [ids])).rows as ReceiptRow[];
        const committedById = new Map(committedRows.map(row => [row.variant_id, row]));
        const resultLines: ReceiptLineResult[] = [];
        for (const [index, line] of lines.entries()) {
          const row = rows[index]!, before = reviewed.get(line.variantId)!;
          const suspended = row.suspended || row.balance + line.quantity < row.reserved + row.allocated + row.safety;
          const committed = committedById.get(line.variantId), expectedVersion = row.version + 1 + Number(!row.suspended && suspended);
          if (!committed || committed.version !== expectedVersion || committed.balance !== row.balance + line.quantity || committed.reserved !== row.reserved || committed.allocated !== row.allocated || committed.safety !== row.safety || committed.suspended !== suspended) throw new Error('Receipt stock transition could not be verified.');
          const movementId = movementIds.get(line.variantId);
          if (!movementId) throw new Error('Receipt ledger evidence is incomplete.');
          resultLines.push({
            variantId: line.variantId, productId: row.product_id, productName: row.product_name,
            sku: row.sku, barcode: row.barcode, options: row.options, quantity: line.quantity, movementId,
            balanceBefore: row.balance, balanceAfter: committed.balance,
            reserved: committed.reserved, allocated: committed.allocated, safety: committed.safety,
            suspendedBefore: row.suspended, suspended: committed.suspended, available: available(committed),
            inventoryVersionBefore: row.version, inventoryVersion: committed.version,
            openIssuesBefore: before.openIssues, openIssues: receiptIssueSummary(await openIssues(c, line.variantId)),
          });
        }
        const result: ReceiptResult = { receiptId, actorId, idempotencyKey: key, intentHash: receiptIntentSignature(actorId, intent), intent, createdAt, totalQuantity: lines.reduce((total, line) => total + line.quantity, 0), lines: resultLines };
        await audit(c, actorId, 'stock.receipt', receiptId, { reason: input.reason, totalQuantity: result.totalQuantity, lines: resultLines });
        return result;
      });
    });
  }

  async attempt(actor: Actor, rawKey: string | undefined): Promise<ReceiptAttemptResult> {
    const key = receiptOperationKey(rawKey), actorId = canonicalUuid(z.string().uuid().parse(actor.id));
    return this.db.tx(async c => {
      // READ COMMITTED observes an in-flight receipt's committed row after waiting
      // on its same advisory lock. A missing row is still explicitly unconfirmed:
      // another request might not yet have reached that lock.
      await c.query('SET TRANSACTION READ ONLY');
      await requireCapability(c,actor,'stock.adjust');
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`${scope(actorId)}:${key}`]);
      await requireCapability(c,actor,'stock.adjust');
      const old = (await c.query('SELECT response FROM idempotency_records WHERE scope=$1 AND key=$2', [scope(actorId), key])).rows[0];
      return old ? { state: 'committed', actorId, idempotencyKey: key, result: old.response as ReceiptResult } : { state: 'unconfirmed', actorId, idempotencyKey: key };
    });
  }
}
