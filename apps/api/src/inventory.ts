import { Injectable, Inject, NotFoundException, ConflictException, BadRequestException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Db, type Tx, idempotent, audit, enqueue, canonicalUuid } from './db.js';
import type { Actor } from './auth.js';
import { requireCapability } from './permissions.js';
import {assertChannelStockRecovery} from './channel-stock-recovery.js';
import {queueWebsiteProductChange} from './website-publication-events.js';
export type Balance={variant_id:string;balance:number;reserved:number;allocated:number;safety:number;suspended:boolean;version:number;product_id:string};
export const available=(b:Pick<Balance,'balance'|'reserved'|'allocated'|'safety'|'suspended'>)=>b.suspended?0:Math.max(0,b.balance-b.reserved-b.allocated-b.safety);
export async function lockBalance(c:Tx,id:string):Promise<Balance>{const r=await c.query('SELECT b.*,v.product_id FROM inventory_balances b JOIN variants v ON v.id=b.variant_id WHERE b.variant_id=$1 FOR UPDATE OF b',[id]);if(!r.rowCount)throw new NotFoundException('Varyant bulunamadı.');return r.rows[0];}
export async function movement(c:Tx,b:Balance,kind:string,delta:number,reference:string,reason:string,actor:string|null,reservedDelta=0,allocatedDelta=0){
 await c.query('UPDATE inventory_balances SET balance=balance+$2,reserved=reserved+$3,allocated=allocated+$4,version=version+1,updated_at=now() WHERE variant_id=$1',[b.variant_id,delta,reservedDelta,allocatedDelta]);
 await c.query('INSERT INTO inventory_movements(id,variant_id,kind,delta,reserved_delta,allocated_delta,balance_after,reference,reason,actor_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[randomUUID(),b.variant_id,kind,delta,reservedDelta,allocatedDelta,b.balance+delta,reference,reason,actor]);
 await queueWebsiteProductChange(c,[b.product_id],actor,`stock:${kind}:${reference}:${actor??'system'}:${b.variant_id}:${b.version+1}`);
}
/** INV-002: physical balance never goes negative. When a marketplace sale that
 * already happened exceeds physical stock, the missing quantity is kept as an
 * open stock shortfall on the review record (stock_issues.shortfall_quantity). */
export async function recordShortfall(c:Tx,variantId:string,reference:string,kind:string,quantity:number,detail:string){
 if(!Number.isSafeInteger(quantity)||quantity<=0)return;
 await issue(c,variantId,reference,kind,detail);
 await c.query("UPDATE stock_issues SET shortfall_quantity=$4 WHERE reference=$1 AND kind=$2 AND variant_id=$3",[reference,kind,variantId,quantity]);
}
/** Open (unsettled) quantity of one shortfall record. */
export async function openShortfall(c:Tx,variantId:string,reference:string,kind:string):Promise<number>{
 const row=(await c.query('SELECT shortfall_quantity FROM stock_issues WHERE reference=$1 AND kind=$2 AND variant_id=$3 AND resolved_at IS NULL',[reference,kind,variantId])).rows[0];
 return Number(row?.shortfall_quantity??0);
}
/** INV-002: physical stock that arrives later (goods receipt, positive count) first
 * settles the variant's open shortfalls, oldest first, with an auditable ledger
 * movement. Returns the settled quantity. The review itself stays for a person. */
export async function settleShortfalls(c:Tx,variantId:string,reference:string,actor:string|null,onlyIssueId:string|null=null):Promise<number>{
 const b=await lockBalance(c,variantId);
 const open=(await c.query('SELECT id,shortfall_quantity-shortfall_settled AS open FROM stock_issues WHERE variant_id=$1 AND shortfall_quantity IS NOT NULL AND shortfall_quantity>shortfall_settled AND ($2::uuid IS NULL OR id=$2) ORDER BY created_at,id FOR UPDATE',[variantId,onlyIssueId])).rows;
 let settled=0;
 for(const row of open){
  const take=Math.min(Number(row.open),b.balance);if(take<=0)break;
  await movement(c,b,'shortfall_settled',-take,reference+':'+row.id,'Stok açığı sonradan gelen fiziksel stokla kapatıldı.',actor);
  b.balance-=take;b.version++;settled+=take;
  await c.query('UPDATE stock_issues SET shortfall_settled=shortfall_settled+$2 WHERE id=$1',[row.id,take]);
 }
 return settled;
}
export async function listShortfalls(c:{query:(text:string,values?:unknown[])=>Promise<{rows:any[]}>},includeSettled=false){
 return (await c.query("SELECT i.id,i.variant_id,v.sku,v.barcode,p.id AS product_id,p.name AS product_name,i.kind,i.reference,i.shortfall_quantity AS quantity,i.shortfall_settled AS settled,i.shortfall_quantity-i.shortfall_settled AS open,i.detail,i.created_at,i.resolved_at,b.balance FROM stock_issues i JOIN variants v ON v.id=i.variant_id JOIN products p ON p.id=v.product_id JOIN inventory_balances b ON b.variant_id=i.variant_id WHERE i.shortfall_quantity IS NOT NULL AND ($1 OR (i.resolved_at IS NULL OR i.shortfall_quantity>i.shortfall_settled)) ORDER BY i.created_at DESC,i.id LIMIT 500",[includeSettled])).rows.map(r=>({id:r.id,variantId:r.variant_id,productId:r.product_id,sku:r.sku,barcode:r.barcode,productName:r.product_name,kind:r.kind,reference:r.reference,quantity:r.quantity,settled:r.settled,open:r.open,balance:r.balance,detail:r.detail,createdAt:r.created_at,resolvedAt:r.resolved_at}));
}
export async function issue(c:Tx,id:string|null,reference:string,kind:string,detail:string,queueSafety=true){
 if(id)await c.query('SELECT variant_id FROM inventory_balances WHERE variant_id=$1 FOR UPDATE',[id]);
 await c.query("INSERT INTO stock_issues(id,variant_id,reference,kind,detail) VALUES($1,$2,$3,$4,$5) ON CONFLICT(reference,kind,(coalesce(variant_id,'00000000-0000-0000-0000-000000000000'::uuid))) DO UPDATE SET resolved_at=NULL,detail=EXCLUDED.detail",[randomUUID(),id,reference,kind,detail]);
 if(!id)return;
 const balance=(await c.query('UPDATE inventory_balances SET suspended=true,version=version+CASE WHEN suspended THEN 0 ELSE 1 END,updated_at=now() WHERE variant_id=$1 RETURNING version',[id])).rows[0];
 const parent=(await c.query('SELECT product_id FROM variants WHERE id=$1',[id])).rows[0];
 if(balance&&parent)await queueWebsiteProductChange(c,[parent.product_id],null,`stock-issue:${kind}:${reference}:${id}:${balance.version}`);
 if(!balance||!queueSafety)return;
 // The outbox commits with the suspension. It is an explicit zero intent;
 // unknown earlier writes still fence the worker before any provider request.
 const bound=(await c.query("SELECT v.product_id FROM variants v JOIN products p ON p.id=v.product_id JOIN inventory_balances b ON b.variant_id=v.id JOIN channel_listings l ON l.variant_id=v.id WHERE v.id=$1 AND (p.trendyol_desired OR b.allocated>0 OR l.observed_quantity>0 OR l.external_ids<>'{}'::jsonb) AND EXISTS(SELECT 1 FROM public.inventory_integrations WHERE provider='trendyol')",[id])).rows[0];
 if(!bound)return;
 const old=(await c.query("SELECT 1 FROM sync_jobs WHERE channel='trendyol' AND variant_id=$1 AND payload->>'safetyStop'='true' AND (status IN ('pending','retrying','processing','dispatching','polling','verifying','unknown','manual_review','blocked') OR target_version=$2 AND status='safety_stopped') LIMIT 1",[id,balance.version])).rowCount;
 if(!old)await enqueue(c,'stock_reconcile',bound.product_id,id,balance.version,{safetyStop:true,source:'stock_issue',issueKind:kind});
}
@Injectable()
export class InventoryService {
 constructor(@Inject(Db)private readonly db:Db){}
  async adjust(id:string,raw:unknown,actor:Actor,key:string|undefined){id=canonicalUuid(id);const i=z.object({delta:z.number().int().min(-1000000).max(1000000).refine(x=>x!==0),reason:z.string().trim().min(5).max(500)}).strict().parse(raw);
   return this.db.tx(async c=>{await requireCapability(c,actor,'stock.adjust',{lock:true});return idempotent(c,`adjust:${canonicalUuid(actor.id)}:${id}`,key,i,async()=>{const b=await lockBalance(c,id);await movement(c,b,'adjustment',i.delta,key!,i.reason,actor.id);if(b.balance+i.delta<b.reserved+b.allocated+b.safety)await issue(c,id,key!,'count_shortfall','Düzeltme sonrası ayrılmış kapasite bakiyeyi aşıyor.');await audit(c,actor.id,'stock.adjust',id,{before:b.balance,delta:i.delta,reason:i.reason});return {ok:true,balance:b.balance+i.delta};});});
 }
  async allocate(id:string,raw:unknown,actor:Actor,key:string|undefined){id=canonicalUuid(id);const i=z.object({quantity:z.number().int().min(0).max(20000),reason:z.string().trim().min(5).max(500)}).strict().parse(raw);
   return this.db.tx(async c=>{await requireCapability(c,actor,'stock.adjust',{lock:true});return idempotent(c,`allocate:${canonicalUuid(actor.id)}:${id}`,key,i,async()=>{const b=await lockBalance(c,id);const delta=i.quantity-b.allocated;if(!delta)return {ok:true,state:'unchanged'};
   if(delta>0){if(available(b)<delta)throw new ConflictException('Tahsis için yeterli kullanılabilir stok yok.');await movement(c,b,'allocation_hold',0,key!,i.reason,actor.id,0,delta);await enqueue(c,'allocation_increase',b.product_id,id,b.version+1,{quantity:i.quantity,previous:b.allocated});}
   else{await enqueue(c,'allocation_reduce',b.product_id,id,b.version,{quantity:i.quantity,previous:b.allocated});}
   await audit(c,actor.id,'stock.allocate',id,{from:b.allocated,target:i.quantity,reason:i.reason});return {ok:true,state:delta>0?'held_pending_channel':'reconciliation_required',allocated:delta>0?i.quantity:b.allocated};
  });});
 }
  async movements(id?:string){const r=await this.db.query('SELECT m.*,v.sku,p.name AS product_name FROM inventory_movements m JOIN variants v ON v.id=m.variant_id JOIN products p ON p.id=v.product_id WHERE ($1::uuid IS NULL OR m.variant_id=$1) ORDER BY m.created_at DESC LIMIT 300',[id?canonicalUuid(id):null]);return {items:r.rows.map(r=>({id:r.id,variantId:r.variant_id,sku:r.sku,productName:r.product_name,kind:r.kind,delta:r.delta,reservedDelta:r.reserved_delta,allocatedDelta:r.allocated_delta,balanceAfter:r.balance_after,reference:r.reference,reason:r.reason,createdAt:r.created_at}))};}
  async safety(id:string,raw:unknown,actor:Actor,key:string|undefined){
   id=canonicalUuid(id);
   const i=z.object({quantity:z.number().int().min(0).max(1000000),reason:z.string().trim().min(5).max(500)}).strict().parse(raw);
   return this.db.tx(async c=>{await requireCapability(c,actor,'stock.adjust',{lock:true});return idempotent(c,`safety:${canonicalUuid(actor.id)}:${id}`,key,i,async()=>{
    const b=await lockBalance(c,id);
    // Lowering an existing buffer can repair a shortage; an increase cannot consume commitments.
    if(i.quantity>b.safety&&i.quantity>b.balance-b.reserved-b.allocated)throw new ConflictException('Güvenlik payı artışı mevcut rezervasyon veya tahsis kapasitesini aşamaz.');
    await c.query('UPDATE inventory_balances SET safety=$2,version=version+1,updated_at=now() WHERE variant_id=$1',[id,i.quantity]);
    await queueWebsiteProductChange(c,[b.product_id],actor.id,`safety:${actor.id}:${id}:${key}`);
    await audit(c,actor.id,'stock.safety',id,{before:b.safety,after:i.quantity,reason:i.reason});return {ok:true,safety:i.quantity};
   });});
  }
 async issues(){return {items:(await this.db.query('SELECT * FROM stock_issues WHERE resolved_at IS NULL ORDER BY created_at DESC LIMIT 200')).rows};}
  async shortfalls(includeSettled=false){return listShortfalls(this.db,includeSettled);}
  async settleShortfall(id:string,actor:Actor){id=canonicalUuid(id);return this.db.tx(async c=>{
   await requireCapability(c,actor,'stock.adjust',{lock:true});
   const found=(await c.query('SELECT variant_id FROM stock_issues WHERE id=$1 AND shortfall_quantity IS NOT NULL',[id])).rows[0];if(!found)throw new NotFoundException('Stok açığı bulunamadı.');
   const settled=await settleShortfalls(c,found.variant_id,'manual-settle:'+canonicalUuid(actor.id)+':'+Date.now(),actor.id,id);
   if(settled)await audit(c,actor.id,'stock.shortfall.settle',id,{settled});
   const row=(await c.query('SELECT shortfall_quantity-shortfall_settled AS open FROM stock_issues WHERE id=$1',[id])).rows[0];
   return {ok:true,settled,open:Number(row.open)};
  });}
  async resolveIssue(id:string,raw:unknown,actor:Actor){id=canonicalUuid(id);const i=z.object({reason:z.string().trim().min(10).max(500),writeOff:z.boolean().optional()}).strict().parse(raw);return this.db.tx(async c=>{
  await requireCapability(c,actor,'stock.adjust',{lock:true});
  const found=(await c.query('SELECT * FROM stock_issues WHERE id=$1',[id])).rows[0];if(!found)throw new NotFoundException();
  // Payment holds sale before balances; use the same order for paid-shortfall reconciliation.
  if(found.kind==='paid_stock_shortfall')await c.query("SELECT id FROM sales WHERE id::text=$1 AND channel='website' FOR UPDATE",[found.reference]);
  // Match the balance-before-issue lock order used by stock adjustments and order ingestion.
  const b=found.variant_id?await lockBalance(c,found.variant_id):null;
  const r=(await c.query('SELECT * FROM stock_issues WHERE id=$1 FOR UPDATE',[id])).rows[0];
  if(r.resolved_at)return {ok:true};
  // INV-002: an open shortfall is settled by later stock, or explicitly written off.
  if(r.shortfall_quantity!==null&&r.shortfall_quantity>r.shortfall_settled){
   if(!i.writeOff)throw new ConflictException({code:'SHORTFALL_OPEN',message:'Açık stok açığı var. Önce mal kabulüyle kapatın veya açığı gerekçeyle silin (writeOff).'});
   await audit(c,actor.id,'stock.shortfall.write_off',id,{variantId:r.variant_id,quantity:r.shortfall_quantity-r.shortfall_settled,reason:i.reason});
   await c.query('UPDATE stock_issues SET shortfall_settled=shortfall_quantity WHERE id=$1',[id]);
  }
  if(!b||!['count_shortfall','paid_stock_shortfall','channel_stock_conflict'].includes(r.kind))throw new ConflictException('Bu sorun kanal veya sipariş uzlaştırması gerektiriyor; genel sorun kapatma işlemiyle çözülemez.');
  const channelProof=r.kind==='channel_stock_conflict'?await assertChannelStockRecovery(c,r.variant_id):null;
  if(b.balance-b.reserved-b.allocated-b.safety<0)throw new ConflictException('Kapasite açığı düzeltilmeden sorun kapatılamaz.');
  const external=(await c.query('SELECT coalesce(sum(awaiting_quantity),0) AS awaiting,coalesce(bool_or(needs_review),false) AS review FROM external_order_lines WHERE variant_id=$1',[r.variant_id])).rows[0];
  if(external.review||Number(external.awaiting)>b.allocated)throw new ConflictException('Dış sipariş belirsizliği veya bekleyen sipariş tahsis açığı giderilmeden sorun kapatılamaz.');
  await c.query('UPDATE stock_issues SET resolved_at=now() WHERE id=$1',[id]);const resumed=(await c.query('UPDATE inventory_balances SET suspended=EXISTS(SELECT 1 FROM stock_issues WHERE variant_id=$1 AND resolved_at IS NULL),version=version+1,updated_at=now() WHERE variant_id=$1 RETURNING suspended,version,allocated',[r.variant_id])).rows[0];
  await queueWebsiteProductChange(c,[b.product_id],actor.id,`stock-issue-resolve:${id}:${resumed.version}`);
  if(!resumed.suspended&&resumed.allocated>0&&(await c.query("SELECT 1 FROM products WHERE id=$1 AND trendyol_desired=true AND status<>'archived' AND EXISTS(SELECT 1 FROM public.inventory_integrations WHERE provider='trendyol')",[b.product_id])).rowCount)await enqueue(c,'stock_reconcile',b.product_id,r.variant_id,resumed.version,{source:'stock_issue_resolution',issueId:id});
  if(r.kind==='paid_stock_shortfall'){
   const completed=await c.query("UPDATE sales SET status='paid',updated_at=now() WHERE id::text=$1 AND channel='website' AND status='needs_review' AND NOT EXISTS(SELECT 1 FROM stock_issues WHERE reference=$1 AND resolved_at IS NULL) RETURNING id",[r.reference]);
   if(completed.rowCount)await audit(c,actor.id,'sale.stock_review.resolve',r.reference,{issueId:id,reason:i.reason});
  }
  await audit(c,actor.id,'stock.issue.resolve',id,{...i,...(channelProof?{channelProof}: {})});return {ok:true};});}
}
