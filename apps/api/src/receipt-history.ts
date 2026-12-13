import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { Db, canonicalUuid } from './db.js';
import type { Actor } from './auth.js';
import { RECEIPT_HISTORY_MAX_BYTES, receiptHistoryId, receiptHistoryProjection, type ReceiptHistoryItem, type ReceiptHistoryRecord } from './receipt-history-input.js';

const incomplete = () => new ConflictException('Mal kabulünün özgün kaydı bütünüyle doğrulanamadı. Güncel stoktan geçmiş kayıt oluşturulmadı; yöneticinizle kaydı inceleyin.');

@Injectable()
export class ReceiptHistoryService {
  constructor(@Inject(Db) private readonly db: Db) {}

  async history(rawId: unknown, actor: Actor): Promise<{ item: ReceiptHistoryItem }> {
    if (!['admin', 'operator'].includes(actor.role)) throw new ForbiddenException('Bu kayıt için aktif kullanıcı yetkisi gerekli.');
    const id = receiptHistoryId.parse(rawId), actorId = canonicalUuid(z.string().uuid().parse(actor.id));
    return this.db.tx(async c => {
      await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const current = (await c.query('SELECT active,role FROM users WHERE id=$1', [actorId])).rows[0];
      if (!current?.active || !['admin', 'operator'].includes(current.role)) throw new ForbiddenException('Bu kayıt için aktif kullanıcı yetkisi gerekli.');
      // Original receipt responses are durable in the existing mutation journal.
      // This unindexed JSON lookup scans stored receipt records at current scale;
      // it does not claim large-catalog efficiency or require a schema migration.
      // Refuse over-budget persisted JSON before transferring it into Node. The
      // projected UTF-8 {item} envelope is checked independently in the helper.
      const records = (await c.query("SELECT scope,key,CASE WHEN octet_length(response::text)<=$2 THEN response ELSE NULL END AS response FROM idempotency_records WHERE scope LIKE 'goods-receipt:%' AND response->>'receiptId'=$1 LIMIT 2", [id, RECEIPT_HISTORY_MAX_BYTES])).rows as ReceiptHistoryRecord[];
      const ledger = (await c.query("SELECT id,variant_id,kind,delta,reserved_delta,allocated_delta,balance_after,reference,CASE WHEN octet_length(reason)<=2000 THEN reason ELSE NULL END AS reason,actor_id FROM inventory_movements WHERE kind='receipt_in' AND reference=$1 ORDER BY variant_id,id LIMIT 31", [id])).rows;
      if (!records.length && !ledger.length) throw new NotFoundException('Mal kabulü kaydı bulunamadı.');
      if (records.length !== 1) throw incomplete();
      const item = receiptHistoryProjection(records[0]!, id, ledger);
      if (!item) throw incomplete();
      return { item };
    });
  }
}
