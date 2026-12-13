import {randomUUID} from 'node:crypto';
import {Db,hash,type Tx} from './db.js';
import {normalizeTrendyolPackage,type NormalizedOrderLine,type NormalizedOrderPackage} from './orders.js';
import {lockBalance,movement,issue,type Balance} from './inventory.js';
import {lockCatalogBarcodes} from './catalog-barcode-locks.js';

export type ManagedPrior={held:number;fulfilled:number;quantity:number;status:string;modified:number;barcode:string};
export type ManagedLinePlan={held:number;fulfilled:number;balanceDelta:number;reservedDelta:number;review:string|null;stale:boolean};
const holding=new Set(['Awaiting','Created','Picking','Invoiced']);
const fulfilled=new Set(['Shipped','Delivered','AtCollectionPoint','UnDelivered']);
const cancelled=new Set(['Cancelled','Canceled','UnSupplied','UnPacked']);
/** Orders reserve shared availability first; physical dispatch consumes that hold.
 * Returns never become sellable without the existing physical inspection flow. */
export function planManagedOrderLine(line:NormalizedOrderLine,pkg:NormalizedOrderPackage,prior:ManagedPrior|null,balance:Pick<Balance,'balance'|'reserved'>):ManagedLinePlan{
 const none={held:prior?.held??0,fulfilled:prior?.fulfilled??0,balanceDelta:0,reservedDelta:0,review:null,stale:false};
 if(prior&&pkg.lastModifiedAt!==null&&pkg.lastModifiedAt<prior.modified)return{...none,stale:true};
 if(!line.lineId||!line.barcode||line.quantity===null||pkg.lastModifiedAt===null)return{...none,review:'incomplete_order_line'};
 if(prior&&prior.barcode!==line.barcode)return{...none,review:'order_line_identity_changed'};
 if(prior&&pkg.lastModifiedAt===prior.modified&&(prior.quantity!==line.quantity||prior.status!==line.status))return{...none,review:'conflicting_order_snapshot'};
 if(!prior&&(pkg.createdBy!=='order-creation'||pkg.originPackageIds.length))return{...none,review:'package_lineage_review'};
 if(prior&&(cancelled.has(prior.status)||prior.status==='Returned')&&(holding.has(line.status)||fulfilled.has(line.status)))return{...none,review:'terminal_order_reopened'};
 if(line.status==='Returned'||cancelled.has(line.status)&&none.fulfilled>0)return{...none,held:0,reservedDelta:none.held?-none.held:0,review:'cancellation_or_package_review'};
 if(cancelled.has(line.status))return{...none,held:0,reservedDelta:none.held?-none.held:0};
 if(!holding.has(line.status)&&!fulfilled.has(line.status))return{...none,review:'unrecognized_order_status'};
 if(line.quantity<none.fulfilled)return{...none,review:'confirmed_quantity_decreased'};
 if(holding.has(line.status)){
  if(none.fulfilled>0)return{...none,review:'fulfilled_order_regressed'};
  return{...none,held:line.quantity,reservedDelta:line.quantity-none.held};
 }
 const debit=line.quantity-none.fulfilled;
 if(debit>balance.balance)return{...none,held:Math.max(none.held,debit),reservedDelta:Math.max(none.held,debit)-none.held,review:'trendyol_sale_stock_shortfall'};
 return{...none,held:0,fulfilled:line.quantity,balanceDelta:debit?-debit:0,reservedDelta:none.held?-none.held:0};
}
const object=(value:unknown):Record<string,unknown>=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
export class ManagedOrderService{
 constructor(private readonly db:Db){}
 async ingestProvider(raw:unknown,sellerId:string){
  const input=object(raw),rawLines=Array.isArray(input.lines)?input.lines:[];
  const barcodes=[...new Set(rawLines.flatMap(value=>{const b=object(value).barcode;return typeof b==='string'?[b]:[];}))];
  const owned=barcodes.length?(await this.db.query(`SELECT v.id,v.barcode FROM variants v JOIN managed_products m ON m.product_id=v.product_id WHERE v.barcode=ANY($1::text[]) AND m.seller_id=$2 AND m.company_id=(SELECT id FROM public.inventory_company WHERE singleton=true) AND m.provider_created_at IS NOT NULL`,[barcodes,sellerId])).rows:[];
  if(!owned.length)return{id:'ignored',status:'ignored',duplicate:false};
  const allowed=new Set(owned.map(row=>row.barcode));
  const payload=normalizeTrendyolPackage({...input,lines:rawLines.filter(value=>allowed.has(object(value).barcode))},sellerId);
  const stable={...payload,originPackageIds:[...payload.originPackageIds].sort(),lines:[...payload.lines].sort((a,b)=>String(a.lineId).localeCompare(String(b.lineId)))};
  const source=`managed-trendyol-order:${sellerId}`,eventKey=hash(JSON.stringify(stable));
  const inbox=await this.db.tx(async c=>{await lockCatalogBarcodes(c,payload.lines.flatMap(line=>line.barcode?[line.barcode]:[]));return(await c.query("INSERT INTO managed_order_inbox(id,source,event_key,payload) VALUES($1,$2,$3,$4) ON CONFLICT(source,event_key) DO UPDATE SET event_key=EXCLUDED.event_key RETURNING id,status",[randomUUID(),source,eventKey,JSON.stringify(stable)])).rows[0];});
  if(inbox.status!=='pending')return{id:inbox.id,status:inbox.status,duplicate:true};
  return this.db.tx(async c=>{
   await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`managed-order:${sellerId}:${payload.orderNumber}`]);
   const current=(await c.query('SELECT status FROM managed_order_inbox WHERE id=$1 FOR UPDATE',[inbox.id])).rows[0];
   if(current.status!=='pending')return{id:inbox.id,status:current.status,duplicate:true};
   const orderIdentity=JSON.stringify([sellerId,payload.orderNumber]);
   let order=(await c.query('SELECT * FROM external_orders WHERE seller_id=$1 AND order_number=$2',[sellerId,payload.orderNumber])).rows[0];
   if(!order){const saleId=randomUUID();await c.query("INSERT INTO sales(id,channel,external_id,status) VALUES($1,'trendyol',$2,'pending')",[saleId,orderIdentity]);await c.query('INSERT INTO external_orders(sale_id,seller_id,order_number,last_modified,order_date) VALUES($1,$2,$3,$4,$5)',[saleId,sellerId,payload.orderNumber,payload.lastModifiedAt,payload.orderDate]);order={sale_id:saleId};}
   await c.query('SELECT id FROM sales WHERE id=$1 FOR UPDATE',[order.sale_id]);
   const counts=new Map<string,number>();for(const line of payload.lines)if(line.lineId)counts.set(line.lineId,(counts.get(line.lineId)??0)+1);
   let reviews=0;
   // Stable variant order matches other inventory writers and return inspection.
   const ids=new Map(owned.map(row=>[row.barcode,String(row.id)]));const sorted=[...payload.lines].sort((a,b)=>String(ids.get(a.barcode)).localeCompare(String(ids.get(b.barcode))));
   for(const line of sorted){
    const variant=(await c.query(`SELECT v.id,m.admitted_at,m.company_id,m.seller_id FROM variants v JOIN managed_products m ON m.product_id=v.product_id WHERE v.barcode=$1 AND m.seller_id=$2 AND m.company_id=(SELECT id FROM public.inventory_company WHERE singleton=true) AND m.provider_created_at IS NOT NULL`,[line.barcode,sellerId])).rows[0];
    if(!variant)continue;
    const b=await lockBalance(c,variant.id),priorRow=line.lineId?(await c.query('SELECT * FROM managed_order_lines WHERE seller_id=$1 AND order_number=$2 AND line_id=$3 FOR UPDATE',[sellerId,payload.orderNumber,line.lineId])).rows[0]:null;
    const prior:ManagedPrior|null=priorRow?{held:priorRow.held_quantity,fulfilled:priorRow.fulfilled_quantity,quantity:priorRow.observed_quantity,status:priorRow.status,modified:Number(priorRow.last_modified),barcode:priorRow.barcode}:null;
    let plan=planManagedOrderLine(line,payload,prior,b);
    if(line.status==='Returned'&&priorRow&&prior?.fulfilled){const external=(await c.query('SELECT needs_review,awaiting_quantity FROM external_order_lines WHERE id=$1',[priorRow.external_line_id])).rows[0];const inspected=Number((await c.query('SELECT coalesce(sum(quantity),0)::int AS n FROM inventory_return_inspections WHERE external_line_id=$1 AND parent_inspection_id IS NULL',[priorRow.external_line_id])).rows[0].n);if(external&&!external.needs_review&&external.awaiting_quantity===0&&inspected===prior.fulfilled)plan={held:0,fulfilled:prior.fulfilled,balanceDelta:0,reservedDelta:0,review:null,stale:plan.stale};}
    if(plan.stale)continue;
    if(payload.orderDate===null||payload.orderDate<new Date(variant.admitted_at).getTime())plan={held:prior?.held??0,fulfilled:prior?.fulfilled??0,balanceDelta:0,reservedDelta:0,review:'opening_balance_review',stale:false};
    if(line.lineId&&(counts.get(line.lineId)??0)>1)plan={held:prior?.held??0,fulfilled:prior?.fulfilled??0,balanceDelta:0,reservedDelta:0,review:'duplicate_package_line',stale:false};
    const reference=hash(JSON.stringify(['managed',sellerId,payload.orderNumber,line.lineId??inbox.id,payload.lastModifiedAt,line.status,line.quantity]));
    if(plan.balanceDelta!==0||plan.reservedDelta!==0)await movement(c,b,plan.balanceDelta?'trendyol_sale':'trendyol_order_hold',plan.balanceDelta,reference,'Yeni ürünün doğrulanmış Trendyol siparişi; ortak stok hareketi.',null,plan.reservedDelta);
    const resultingBalance=b.balance+plan.balanceDelta,resultingReserved=b.reserved+plan.reservedDelta;
    const reason=plan.review??(resultingReserved+b.safety>resultingBalance?'trendyol_sale_stock_shortfall':null);
    if(reason){reviews++;const issueRef=hash(JSON.stringify([sellerId,payload.orderNumber,line.lineId]));await issue(c,variant.id,issueRef,reason,'Yeni ürün siparişi inceleme gerektiriyor; eski katalog işlenmedi, otomatik iade stoğu açılmadı.',false);
     // INV-002: the same open shortfall record the legacy path keeps (balance stays >= 0).
     if(reason==='trendyol_sale_stock_shortfall'){const missing=resultingReserved+b.safety-resultingBalance;if(missing>0)await c.query('UPDATE stock_issues SET shortfall_quantity=$4 WHERE reference=$1 AND kind=$2 AND variant_id=$3',[issueRef,reason,variant.id,missing]);}}
     // Keep the last accepted terminal state. The inbox already preserves the rejected observation.
     // Otherwise the next shipment would use the quarantined Created snapshot as authority to debit.
     if(reason&&priorRow&&prior&&(cancelled.has(prior.status)||prior.status==='Returned')&&plan.review){
      await c.query('UPDATE external_order_lines SET needs_review=true WHERE id=$1',[priorRow.external_line_id]);
      await c.query('UPDATE managed_order_lines SET needs_review=true WHERE seller_id=$1 AND order_number=$2 AND line_id=$3',[sellerId,payload.orderNumber,line.lineId]);
      continue;
     }
     if(!line.lineId||line.quantity===null||payload.lastModifiedAt===null)continue;
    let externalId=priorRow?.external_line_id;
    if(!externalId){
     const priorExternal=(await c.query('SELECT id FROM external_order_lines WHERE sale_id=$1 AND external_line_id=$2 FOR UPDATE',[order.sale_id,line.lineId])).rows[0];
     if(priorExternal){reviews++;await issue(c,variant.id,reference,'order_line_identity_changed','Sipariş satırının eski işleme kaydı var; yeni stok etkisi uygulanmadı.',false);throw new Error('MANAGED_ORDER_LEGACY_LINE_CONFLICT');}
     externalId=randomUUID();
    }
    await c.query(`INSERT INTO external_order_lines(id,sale_id,external_line_id,variant_id,barcode,observed_quantity,applied_quantity,awaiting_quantity,unit_price_cents,status,last_modified,last_package_id,needs_review) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT(sale_id,external_line_id) DO UPDATE SET observed_quantity=EXCLUDED.observed_quantity,applied_quantity=EXCLUDED.applied_quantity,awaiting_quantity=EXCLUDED.awaiting_quantity,status=EXCLUDED.status,last_modified=EXCLUDED.last_modified,last_package_id=EXCLUDED.last_package_id,needs_review=external_order_lines.needs_review OR EXCLUDED.needs_review,updated_at=now()`,[externalId,order.sale_id,line.lineId,variant.id,line.barcode,line.quantity,plan.fulfilled,plan.held,line.unitPriceCents,line.status,payload.lastModifiedAt,payload.packageId,Boolean(reason)]);
    await c.query(`INSERT INTO managed_order_lines(seller_id,order_number,line_id,sale_id,external_line_id,variant_id,barcode,held_quantity,fulfilled_quantity,observed_quantity,status,last_modified,needs_review) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT(seller_id,order_number,line_id) DO UPDATE SET held_quantity=EXCLUDED.held_quantity,fulfilled_quantity=EXCLUDED.fulfilled_quantity,observed_quantity=EXCLUDED.observed_quantity,status=EXCLUDED.status,last_modified=EXCLUDED.last_modified,needs_review=managed_order_lines.needs_review OR EXCLUDED.needs_review`,[sellerId,payload.orderNumber,line.lineId,order.sale_id,externalId,variant.id,line.barcode,plan.held,plan.fulfilled,line.quantity,line.status,payload.lastModifiedAt,Boolean(reason)]);
   }
   await c.query("UPDATE sales SET status=CASE WHEN $2 THEN 'needs_review' WHEN status='needs_review' THEN status ELSE 'confirmed' END,updated_at=now() WHERE id=$1",[order.sale_id,reviews>0]);
   const status=reviews?'quarantined':'processed';await c.query('UPDATE managed_order_inbox SET status=$2,error=$3 WHERE id=$1',[inbox.id,status,reviews?'Yeni ürün siparişi stok incelemesi gerektiriyor.':null]);
   return{id:inbox.id,status,duplicate:false};
  });
 }
}
