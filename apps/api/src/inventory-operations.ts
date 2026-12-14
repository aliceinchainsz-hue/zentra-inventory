import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Db, audit, canonicalUuid, enqueue, hash, idempotent, type Tx } from './db.js';
import type { Actor } from './auth.js';
import { available, issue, movement, type Balance } from './inventory.js';
import { requireCapability, type Capability } from './permissions.js';
import { createProductInTransaction, createProductSchema } from './catalog.js';
import {queueWebsiteProductChange} from './website-publication-events.js';
import { lockCatalogBarcodes } from './catalog-barcode-locks.js';
import {managedChannelMode} from './managed-channel-policy.js';
import {managedSku} from './variant-identity.js';
import { planReorder, reorderQuery, type ReorderInput } from './reorder-plan.js';
import { valueStock } from './stock-valuation.js';
import { resolveSupplierChoice } from './suppliers.js';
import { defaultDetails, detailsFields, metadataInput, stockOperationInput, inspectionInput, releaseInspectionInput, pickingInput, manualSaleInput, operationUuid, pieces, profitEstimate, MAX_INTEGER, parseCsv, importMoney, csvDocument, IMPORT_COLUMNS, type CsvError, type DetailsFields } from './inventory-operations-input.js';

type OpsRow=Balance & {sku:string;barcode:string;options:Record<string,string>;product_name:string;product_status:string;product_images:string[];variant_version:number;price_cents:number;list_price_cents:number;trendyol_price_cents:number;trendyol_list_price_cents:number;vat_rate:number;origin:string;metadata_version:number|null;location:string|null;shelf:string|null;critical_quantity:number|null;units_per_package:number|null;packages_per_carton:number|null;supplier:string|null;supplier_id?:string|null;supplier_name?:string|null;purchased_on:string|null;unit_cost_cents:number|null;web_commission_bps:number|null;trendyol_commission_bps:number|null;discount_cents:number|null;shipping_cents:number|null};
const projection=`SELECT b.*,v.product_id,v.sku,v.barcode,v.options,v.version AS variant_version,v.price_cents,v.list_price_cents,v.trendyol_price_cents,v.trendyol_list_price_cents,v.vat_rate,v.origin,p.name AS product_name,p.status AS product_status,p.images AS product_images,
 d.version AS metadata_version,d.location,d.shelf,d.critical_quantity,d.units_per_package,d.packages_per_carton,d.supplier,d.supplier_id,s.name AS supplier_name,to_char(d.purchased_on,'YYYY-MM-DD') AS purchased_on,d.unit_cost_cents,d.web_commission_bps,d.trendyol_commission_bps,d.discount_cents,d.shipping_cents
 FROM inventory_balances b JOIN variants v ON v.id=b.variant_id JOIN products p ON p.id=v.product_id LEFT JOIN inventory_variant_details d ON d.variant_id=v.id LEFT JOIN inventory_suppliers s ON s.id=d.supplier_id`;
const metadata=(r:OpsRow):DetailsFields=>({...defaultDetails,location:r.location??'',shelf:r.shelf??'',criticalQuantity:r.critical_quantity??0,unitsPerPackage:r.units_per_package??1,packagesPerCarton:r.packages_per_carton??1,supplier:r.supplier??'',purchasedOn:r.purchased_on,unitCostCents:r.unit_cost_cents,webCommissionBps:r.web_commission_bps,trendyolCommissionBps:r.trendyol_commission_bps,discountCents:r.discount_cents,shippingCents:r.shipping_cents});
const saleReview=(r:OpsRow)=>signature({variantId:r.variant_id,productId:r.product_id,productName:r.product_name,productStatus:r.product_status,sku:r.sku,barcode:r.barcode,options:r.options,unitPriceCents:r.price_cents,variantVersion:r.variant_version,inventoryVersion:r.version,balance:r.balance,reserved:r.reserved,allocated:r.allocated,safety:r.safety,suspended:r.suspended,available:available(r)});
const dto=(r:OpsRow)=>{const details=metadata(r);return {variantId:r.variant_id,productId:r.product_id,productName:r.product_name,productStatus:r.product_status,images:r.product_images,sku:r.sku,barcode:r.barcode,options:r.options,balance:r.balance,reserved:r.reserved,allocated:r.allocated,safety:r.safety,suspended:r.suspended,available:available(r),inventoryVersion:r.version,variantVersion:r.variant_version,unitPriceCents:r.price_cents,saleReviewToken:saleReview(r),details:{...details,version:r.metadata_version??0,supplierId:r.supplier_id??null,supplierName:r.supplier_name??null},critical:available(r)<=details.criticalQuantity,profit:{website:profitEstimate(r.price_cents,details,'website'),trendyol:profitEstimate(r.trendyol_price_cents,details,'trendyol')}};};
const changed=()=>new ConflictException({code:'INVENTORY_OPERATION_CHANGED',message:'Stok, dönüşüm veya inceleme bilgisi değişti. Güncel kaydı inceleyip yeni bir işlem hazırlayın.'});
function canonical(value:unknown):unknown{return Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,canonical(v)])):value;}
const signature=(value:unknown)=>hash(JSON.stringify(canonical(value)));
const scope=(operation:string,actor:string,target:string)=>`inventory-operations:${operation}:${actor}:${target}`;
const operationNames=z.enum(['metadata','movement','inspection','release','picking','import','manual-sale']);
const receiptSchema=z.object({ok:z.literal(true),operation:operationNames,target:z.string().min(1),actorId:operationUuid,idempotencyKey:operationUuid,requestHash:z.string().regex(/^[a-f0-9]{64}$/),providerContacted:z.literal(false)}).passthrough();
async function activeActor(c:Tx,actor:Actor,lock=false){const row=(await c.query('SELECT role,active FROM users WHERE id=$1'+(lock?' FOR SHARE':''),[operationUuid.parse(actor.id)])).rows[0];if(!row?.active||!['admin','operator'].includes(row.role))throw new ForbiddenException('Aktif kullanıcı hesabı gerekli.');}
async function lockedRows(c:Tx,ids:string[]):Promise<OpsRow[]>{
 const sorted=[...ids].sort();const locked=await c.query('SELECT variant_id FROM inventory_balances WHERE variant_id=ANY($1::uuid[]) ORDER BY variant_id FOR UPDATE',[sorted]);
 if(locked.rows.length!==sorted.length)throw new NotFoundException('İşlemdeki bir varyant bulunamadı.');
 // Read metadata after obtaining balance locks. Every metadata writer takes the
 // same locks; a waited-on conversion edit cannot leave a stale join snapshot.
 return (await c.query(projection+' WHERE b.variant_id=ANY($1::uuid[]) ORDER BY b.variant_id',[sorted])).rows as OpsRow[];
}
type ImportedProduct=z.infer<typeof createProductSchema>;
type ImportPlan={products:ImportedProduct[];errors:CsvError[];rows:number;reviewToken:string};

@Injectable()
export class InventoryOperationsService {
 constructor(@Inject(Db)private readonly db:Db){}
 private async run(operation:z.infer<typeof operationNames>,target:string,input:unknown,actor:Actor,rawKey:unknown,capability:Capability|null,execute:(c:Tx)=>Promise<Record<string,unknown>>){
  const actorId=operationUuid.parse(actor.id),key=operationUuid.parse(rawKey),requestHash=signature(input);
  return this.db.tx(async c=>{
   if(capability)await requireCapability(c,actor,capability,{lock:true});else await activeActor(c,actor,true);
   const result=await idempotent(c,scope(operation,actorId,target),key,input,async()=>({ok:true,operation,target,actorId,idempotencyKey:key,requestHash,providerContacted:false,...await execute(c)}));
   const parsed=receiptSchema.safeParse(result);if(!parsed.success||parsed.data.operation!==operation||parsed.data.target!==target||parsed.data.actorId!==actorId||parsed.data.idempotencyKey!==key||parsed.data.requestHash!==requestHash)throw new ConflictException('İşlem makbuzu doğrulanamadı. Aynı işlem kimliğini koruyun.');return parsed.data;
  });
 }
 async attempt(rawOperation:unknown,rawTarget:unknown,rawKey:unknown,actor:Actor){
  const operation=operationNames.parse(rawOperation),target=rawTarget==='batch'?'batch':operationUuid.parse(rawTarget),key=operationUuid.parse(rawKey),actorId=operationUuid.parse(actor.id);
  return this.db.tx(async c=>{await c.query('SET TRANSACTION READ ONLY');await activeActor(c,actor);await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`${scope(operation,actorId,target)}:${key}`]);
   const row=(await c.query('SELECT request_hash,CASE WHEN octet_length(response::text)<=1048576 THEN response ELSE NULL END AS response FROM idempotency_records WHERE scope=$1 AND key=$2',[scope(operation,actorId,target),key])).rows[0];
   if(!row)return {state:'unconfirmed' as const,operation,target,actorId,idempotencyKey:key};const result=receiptSchema.safeParse(row.response);
   if(!result.success||result.data.operation!==operation||result.data.target!==target||result.data.actorId!==actorId||result.data.idempotencyKey!==key||result.data.requestHash!==row.request_hash)throw new ConflictException('İşlem makbuzu doğrulanamadı.');return {state:'committed' as const,operation,target,actorId,idempotencyKey:key,result:result.data};
  });
 }
 async lookup(raw:unknown,actor:Actor){const input=z.object({kind:z.enum(['id','barcode','sku']),value:z.string().min(1).max(100)}).strict().parse(raw);if(input.kind==='id')operationUuid.parse(input.value);
  return this.db.tx(async c=>{await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');await activeActor(c,actor);const column=input.kind==='id'?'b.variant_id':input.kind==='barcode'?'v.barcode':'v.sku';const row=(await c.query(projection+` WHERE ${column}=$1`,[input.kind==='id'?canonicalUuid(input.value):input.value])).rows[0] as OpsRow|undefined;
   if(!row||input.kind!=='id'&&row[input.kind]!==input.value)throw new NotFoundException('Tam eşleşen varyant bulunamadı.');return {item:dto(row)};
  });
 }
 /** Read-only purchase suggestions: critical quantity plus expected demand over coverDays, from sales outflow in the last lookbackDays. */
 async reorder(query:unknown,actor:Actor){const q=reorderQuery.parse(query??{});return this.db.tx(async c=>{await c.query('SET TRANSACTION READ ONLY');await activeActor(c,actor);
  const rows=(await c.query(`SELECT x.*,coalesce(s.sold,0)::bigint AS sold_units FROM (${projection}) x LEFT JOIN (SELECT variant_id,sum(-delta) AS sold FROM inventory_movements WHERE delta<0 AND (kind IN ('website_sale','manual_sale') OR kind LIKE 'order%' OR kind LIKE 'trendyol%') AND created_at>=now()-make_interval(days=>$1) GROUP BY variant_id) s ON s.variant_id=x.variant_id ORDER BY x.sku LIMIT 5001`,[q.lookbackDays])).rows as (OpsRow&{sold_units:string})[];
  const items:ReorderInput[]=rows.slice(0,5000).map(r=>({variantId:r.variant_id,productId:r.product_id,productName:r.product_name,sku:r.sku,supplier:r.supplier,supplierId:r.supplier_id??null,supplierName:r.supplier_name??null,available:available(r),criticalQuantity:r.critical_quantity??0,unitsPerPackage:r.units_per_package??1,unitCostCents:r.unit_cost_cents,soldUnits:Number(r.sold_units)}));
  return {...planReorder(items,q),truncated:rows.length>5000};});}
 /** Read-only stock valuation: physical balance x unit cost from variant details (no cost -> listed as uncosted). */
 async valuation(actor:Actor){return this.db.tx(async c=>{await c.query('SET TRANSACTION READ ONLY');await activeActor(c,actor);
  const rows=(await c.query(projection+' WHERE b.balance>0 ORDER BY v.sku LIMIT 20001')).rows as OpsRow[];
  const result=valueStock(rows.slice(0,20000).map(r=>({variantId:r.variant_id,productId:r.product_id,productName:r.product_name,sku:r.sku,supplier:r.supplier,supplierId:r.supplier_id??null,supplierName:r.supplier_name??null,balance:r.balance,unitCostCents:r.unit_cost_cents,priceCents:r.price_cents})));
  return {...result,lines:result.lines.slice(0,500),linesTruncated:result.lines.length>500,truncated:rows.length>20000};});}
 async critical(actor:Actor){return this.db.tx(async c=>{await c.query('SET TRANSACTION READ ONLY');await activeActor(c,actor);const rows=(await c.query(projection+` WHERE (CASE WHEN b.suspended THEN 0 ELSE greatest(0,b.balance-b.reserved-b.allocated-b.safety) END)<=coalesce(d.critical_quantity,0) ORDER BY v.sku LIMIT 501`)).rows as OpsRow[];return {items:rows.slice(0,500).map(dto),truncated:rows.length>500};});}
 async updateDetails(rawId:unknown,raw:unknown,actor:Actor,key:unknown){
  const id=operationUuid.parse(rawId),input=metadataInput.parse(raw);
  return this.run('metadata',id,raw,actor,key,'catalog.edit',async c=>{const row=(await lockedRows(c,[id]))[0],before=metadata(row);if((row.metadata_version??0)!==input.version)throw changed();
   if(['unitCostCents','webCommissionBps','trendyolCommissionBps','discountCents','shippingCents'].some(name=>before[name as keyof DetailsFields]!==input[name as keyof DetailsFields]))await requireCapability(c,actor,'price.edit',{lock:true});
   if(['criticalQuantity','unitsPerPackage','packagesPerCarton'].some(name=>before[name as keyof DetailsFields]!==input[name as keyof DetailsFields]))await requireCapability(c,actor,'stock.adjust',{lock:true});
   const fields=detailsFields.parse(Object.fromEntries(Object.keys(defaultDetails).map(name=>[name,input[name as keyof DetailsFields]]))),version=input.version+1;
   if(input.supplierId)fields.supplier=await resolveSupplierChoice(c,input.supplierId,fields.supplier,row.supplier_id??null);
   await c.query(`INSERT INTO inventory_variant_details(variant_id,location,shelf,critical_quantity,units_per_package,packages_per_carton,supplier,purchased_on,unit_cost_cents,web_commission_bps,trendyol_commission_bps,discount_cents,shipping_cents,version,updated_by)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT(variant_id) DO UPDATE SET location=EXCLUDED.location,shelf=EXCLUDED.shelf,critical_quantity=EXCLUDED.critical_quantity,units_per_package=EXCLUDED.units_per_package,packages_per_carton=EXCLUDED.packages_per_carton,supplier=EXCLUDED.supplier,purchased_on=EXCLUDED.purchased_on,unit_cost_cents=EXCLUDED.unit_cost_cents,web_commission_bps=EXCLUDED.web_commission_bps,trendyol_commission_bps=EXCLUDED.trendyol_commission_bps,discount_cents=EXCLUDED.discount_cents,shipping_cents=EXCLUDED.shipping_cents,version=EXCLUDED.version,updated_by=EXCLUDED.updated_by,updated_at=now()`,[id,fields.location,fields.shelf,fields.criticalQuantity,fields.unitsPerPackage,fields.packagesPerCarton,fields.supplier,fields.purchasedOn,fields.unitCostCents,fields.webCommissionBps,fields.trendyolCommissionBps,fields.discountCents,fields.shippingCents,version,actor.id]);
   const link=(await c.query('SELECT d.supplier_id,s.name AS supplier_name FROM inventory_variant_details d LEFT JOIN inventory_suppliers s ON s.id=d.supplier_id WHERE d.variant_id=$1',[id])).rows[0]??{supplier_id:null,supplier_name:null};
   await audit(c,actor.id,'inventory.details',id,{before,after:{...fields,supplierId:link.supplier_id},reason:input.reason,versionBefore:input.version,version});return {stockChanged:false,item:dto({...row,location:fields.location,shelf:fields.shelf,critical_quantity:fields.criticalQuantity,units_per_package:fields.unitsPerPackage,packages_per_carton:fields.packagesPerCarton,supplier:fields.supplier,purchased_on:fields.purchasedOn,unit_cost_cents:fields.unitCostCents,web_commission_bps:fields.webCommissionBps,trendyol_commission_bps:fields.trendyolCommissionBps,discount_cents:fields.discountCents,shipping_cents:fields.shippingCents,metadata_version:version,supplier_id:link.supplier_id,supplier_name:link.supplier_name})};
  });
 }
 async stock(raw:unknown,actor:Actor,key:unknown){const input=stockOperationInput.parse(raw);
  return this.run('movement','batch',raw,actor,key,'stock.adjust',async c=>{
   const rows=await lockedRows(c,input.lines.map(line=>line.variantId)),byId=new Map(rows.map(row=>[row.variant_id,row])),reference=randomUUID();
   const plans=input.lines.map(line=>{const row=byId.get(line.variantId)!;if(row.version!==line.inventoryVersion||row.variant_version!==line.variantVersion||(row.metadata_version??0)!==line.metadataVersion)throw changed();let quantity:number;try{quantity=pieces(line.quantity,line.unit,metadata(row));}catch{throw new BadRequestException('Paket/koli dönüşümü desteklenen adet sınırını aşıyor.');}
    const delta=input.kind==='stocktake'?quantity-row.balance:input.kind==='receipt_in'?quantity:-quantity;
    if(input.kind!=='stocktake'&&input.kind!=='receipt_in'&&quantity>Math.max(0,row.balance))throw new ConflictException('Çıkış adedi kayıtlı fiziksel stoktan fazla. Önce fiziksel sayımı inceleyin.');
    const versionIncrements=delta!==0?1+Number(!row.suspended&&row.balance+delta<row.reserved+row.allocated+row.safety):0;
    if(row.balance+delta>MAX_INTEGER||row.balance+delta<0||row.version>=MAX_INTEGER||row.version>MAX_INTEGER-versionIncrements)throw new ConflictException('Hareket desteklenen stok veya sürüm sınırını aşıyor.');return {row,line,quantity,delta,versionIncrements};
   });
   const result=[],ordered=[...plans].sort((a,b)=>a.row.variant_id.localeCompare(b.row.variant_id));
   for(const plan of ordered){const {row,delta}=plan;
    if(delta!==0){await movement(c,row,input.kind,delta,reference,input.reason,actor.id);if(row.balance+delta<row.reserved+row.allocated+row.safety)await issue(c,row.variant_id,reference,'count_shortfall','Fiziksel hareket sonrası ayrılmış kapasite bakiyeyi aşıyor.');}
   }
   const committedRows=(await c.query('SELECT b.*,v.product_id FROM inventory_balances b JOIN variants v ON v.id=b.variant_id WHERE b.variant_id=ANY($1::uuid[]) ORDER BY b.variant_id',[ordered.map(plan=>plan.row.variant_id)])).rows as Balance[];
   const committedById=new Map(committedRows.map(row=>[row.variant_id,row]));
   for(const plan of ordered){const {row,line,quantity,delta,versionIncrements}=plan,committed=committedById.get(row.variant_id),suspended=row.suspended||(delta!==0&&row.balance+delta<row.reserved+row.allocated+row.safety);
    if(!committed||committed.version!==row.version+versionIncrements||committed.balance!==row.balance+delta||committed.reserved!==row.reserved||committed.allocated!==row.allocated||committed.safety!==row.safety||committed.suspended!==suspended)throw new ConflictException('Stok hareketinin son durumu doğrulanamadı.');
    result.push({variantId:row.variant_id,sku:row.sku,enteredQuantity:line.quantity,enteredUnit:line.unit,quantity,delta,balanceBefore:row.balance,balanceAfter:committed.balance,inventoryVersion:committed.version,suspended:committed.suspended});
   }
   await audit(c,actor.id,'inventory.'+input.kind,reference,{reason:input.reason,lines:result});return {stockChanged:plans.some(plan=>plan.delta!==0),reference,kind:input.kind,lines:result};
  });
 }
 async manualSale(raw:unknown,actor:Actor,key:unknown){const input=manualSaleInput.parse(raw);
  return this.run('manual-sale','batch',raw,actor,key,'stock.adjust',async c=>{
   // Match product -> variant -> balance order used by price edits and channel
   // dispatch. Retain both identity and price until the debit commits.
   const ids=input.lines.map(line=>line.variantId).sort(),seeds=(await c.query('SELECT id,product_id FROM variants WHERE id=ANY($1::uuid[])',[ids])).rows;
   if(seeds.length!==ids.length)throw new NotFoundException('Satıştaki bir varyant bulunamadı.');
   await c.query('SELECT id FROM products WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE',[[...new Set(seeds.map(row=>row.product_id))].sort()]);
   await c.query('SELECT id FROM variants WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE',[ids]);await lockedRows(c,ids);
   const fresh=(await c.query(projection+' WHERE b.variant_id=ANY($1::uuid[]) ORDER BY b.variant_id',[ids])).rows as OpsRow[];const current=new Map(fresh.map(row=>[row.variant_id,row]));let totalCents=0;
   const lines=input.lines.map(line=>{const row=current.get(line.variantId)!;if(row.version!==line.inventoryVersion||row.variant_version!==line.variantVersion||row.price_cents!==line.unitPriceCents||saleReview(row)!==line.reviewToken)throw changed();
    if(row.product_status==='archived')throw new ConflictException('Arşivlenmiş ürün için yeni satış kaydı açılamaz.');if(row.suspended||available(row)<line.quantity)throw new ConflictException('Satış için yeterli satılabilir stok yok. Rezervasyon, güvenlik payı ve Trendyol tahsisi satışa eklenemez.');
    const subtotal=row.price_cents*line.quantity;totalCents+=subtotal;if(!Number.isSafeInteger(subtotal)||!Number.isSafeInteger(totalCents)||totalCents>MAX_INTEGER)throw new ConflictException('Satış tutarı desteklenen işlem sınırını aşıyor.');
    return {row,quantity:line.quantity,unitPriceCents:row.price_cents,subtotalCents:subtotal};
   });
   const saleId=randomUUID();await c.query('INSERT INTO sales(id,channel,status,total_cents,manual_source) VALUES($1,\'website\',\'confirmed\',$2,\'whatsapp\')',[saleId,totalCents]);
   const result=[];
   for(const {row,quantity,unitPriceCents,subtotalCents} of [...lines].sort((a,b)=>a.row.variant_id.localeCompare(b.row.variant_id))){
    await c.query('INSERT INTO sale_lines(id,sale_id,variant_id,quantity,unit_price_cents,applied_quantity,external_line_id) VALUES($1,$2,$3,$4,$5,$4,$6)',[randomUUID(),saleId,row.variant_id,quantity,unitPriceCents,'manual:'+row.variant_id]);
    await movement(c,row,'manual_sale',-quantity,saleId,input.reason,actor.id);
    // Transactional outbox: a worker cannot observe this job before the sale,
    // ledger and debit commit together. No provider request occurs here.
    const jobId=await enqueue(c,'stock_reconcile',row.product_id,row.variant_id,row.version+1,{source:'manual_sale',saleId});
    result.push({variantId:row.variant_id,productName:row.product_name,sku:row.sku,barcode:row.barcode,options:row.options,quantity,unitPriceCents,subtotalCents,balanceBefore:row.balance,balanceAfter:row.balance-quantity,inventoryVersion:row.version+1,reconciliationJobId:jobId});
   }
   await audit(c,actor.id,'inventory.manual-sale',saleId,{source:'whatsapp',reason:input.reason,totalCents,currency:'TRY',lines:result,paymentRecorded:false,providerContacted:false});
   return {stockChanged:true,saleId,source:'whatsapp',status:'confirmed',paymentRecorded:false,totalCents,currency:'TRY',lines:result};
  });
 }
 private async reconcileReturn(c:Tx,sale:Record<string,unknown>,line:Record<string,unknown>|null,variantId:string,actor:Actor){
  if(!line)return {lineReviewResolved:false,remainingReview:sale.status==='needs_review'};
  const inspected=Number((await c.query('SELECT coalesce(sum(quantity),0)::int AS n FROM inventory_return_inspections WHERE external_line_id=$1 AND parent_inspection_id IS NULL',[line.id])).rows[0].n);
  const external=(await c.query('SELECT seller_id,order_number FROM external_orders WHERE sale_id=$1',[sale.id])).rows[0];
  if(!external)return {lineReviewResolved:false,remainingReview:true};
  const reference=hash(JSON.stringify([external.seller_id,external.order_number,line.external_line_id]));
  const issues=(await c.query('SELECT id,kind FROM stock_issues WHERE variant_id=$1 AND reference=$2 AND resolved_at IS NULL FOR UPDATE',[variantId,reference])).rows;
  const complete=inspected===line.applied_quantity&&line.awaiting_quantity===0&&['Returned','Cancelled','Canceled','UnSupplied'].includes(String(line.status));
  if(!complete||!issues.length||issues.some(row=>row.kind!=='cancellation_or_package_review'))return {lineReviewResolved:false,remainingReview:!!line.needs_review||issues.length>0};
  await c.query('UPDATE stock_issues SET resolved_at=now() WHERE id=ANY($1::uuid[])',[issues.map(row=>row.id)]);
  await c.query('UPDATE external_order_lines SET needs_review=false WHERE id=$1',[line.id]);
  const before=(await c.query('SELECT b.*,v.product_id FROM inventory_balances b JOIN variants v ON v.id=b.variant_id WHERE b.variant_id=$1 FOR UPDATE OF b',[variantId])).rows[0];
  const suspended=before.balance<before.reserved+before.allocated+before.safety||(await c.query('SELECT 1 FROM stock_issues WHERE variant_id=$1 AND resolved_at IS NULL LIMIT 1',[variantId])).rowCount!==0;
  if(before.suspended!==suspended){
   const after=(await c.query('UPDATE inventory_balances SET suspended=$2,version=version+1,updated_at=now() WHERE variant_id=$1 RETURNING version',[variantId,suspended])).rows[0];
   await queueWebsiteProductChange(c,[before.product_id],actor.id,`return-review:${line.id}:${after.version}`);
   if(!suspended&&before.allocated>0&&(await c.query("SELECT 1 FROM products WHERE id=$1 AND trendyol_desired=true AND status<>'archived' AND EXISTS(SELECT 1 FROM public.inventory_integrations WHERE provider='trendyol')",[before.product_id])).rowCount)await enqueue(c,'stock_reconcile',before.product_id,variantId,after.version,{source:'return_review_resolution',lineId:line.id});
  }
  await audit(c,actor.id,'inventory.return-review.resolve',String(line.id),{saleId:sale.id,inspectedQuantity:inspected,issues:issues.map(row=>row.id),providerContacted:false});
  return {lineReviewResolved:true,remainingReview:sale.status==='needs_review'};
 }
 async inspectReturn(raw:unknown,actor:Actor,key:unknown){const input=inspectionInput.parse(raw);
  return this.run('inspection',input.saleId,raw,actor,key,'stock.adjust',async c=>{
   const sale=(await c.query('SELECT * FROM sales WHERE id=$1 FOR UPDATE',[input.saleId])).rows[0];if(!sale)throw new NotFoundException('Satış bulunamadı.');const row=(await lockedRows(c,[input.variantId]))[0];
   let externalLine:Record<string,unknown>|null=null,applied=0;
   if(sale.channel==='trendyol'){
    if(!input.externalLineId)throw new BadRequestException('Trendyol iadesinde incelenen sipariş satırını seçin.');externalLine=(await c.query('SELECT * FROM external_order_lines WHERE id=$1 AND sale_id=$2 AND variant_id=$3 FOR UPDATE',[input.externalLineId,input.saleId,input.variantId])).rows[0]??null;
    if(!externalLine)throw new NotFoundException('Sipariş satırı bu varyantla eşleşmiyor.');applied=Number(externalLine.applied_quantity);
   }else{if(input.externalLineId)throw new BadRequestException('Web iadesinde dış sipariş satırı kullanılamaz.');applied=Number((await c.query('SELECT coalesce(sum(applied_quantity),0)::int AS n FROM sale_lines WHERE sale_id=$1 AND variant_id=$2',[input.saleId,input.variantId])).rows[0].n);}
   const prior=Number((await c.query('SELECT coalesce(sum(quantity),0)::int AS n FROM inventory_return_inspections WHERE sale_id=$1 AND variant_id=$2 AND external_line_id IS NOT DISTINCT FROM $3::uuid AND parent_inspection_id IS NULL',[input.saleId,input.variantId,input.externalLineId])).rows[0].n);
   if(input.quantity>applied-prior)throw new ConflictException('İnceleme adedi, stoktan gerçekten düşülmüş ve daha önce incelenmemiş satış adedini aşıyor.');
   const id=randomUUID();if(input.disposition==='restock'&&(row.balance+input.quantity>MAX_INTEGER||row.version>=MAX_INTEGER))throw new ConflictException('İade desteklenen stok veya sürüm sınırını aşıyor.');
   await c.query('INSERT INTO inventory_return_inspections(id,sale_id,variant_id,external_line_id,quantity,disposition,reason,actor_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[id,input.saleId,input.variantId,input.externalLineId,input.quantity,input.disposition,input.reason,actor.id]);
   if(input.disposition==='restock')await movement(c,row,'return_inspected',input.quantity,id,input.reason,actor.id);
   const review=await this.reconcileReturn(c,sale,externalLine,input.variantId,actor);
   await audit(c,actor.id,'inventory.return.inspect',id,{...input,balanceBefore:row.balance,balanceAfter:row.balance+(input.disposition==='restock'?input.quantity:0),...review});
   return {stockChanged:input.disposition==='restock',inspectionId:id,quantity:input.quantity,disposition:input.disposition,balanceAfter:row.balance+(input.disposition==='restock'?input.quantity:0),...review};
  });
 }
 async releaseReturn(rawId:unknown,raw:unknown,actor:Actor,key:unknown){const id=operationUuid.parse(rawId),input=releaseInspectionInput.parse(raw);
  return this.run('release',id,raw,actor,key,'stock.adjust',async c=>{
   const found=(await c.query('SELECT * FROM inventory_return_inspections WHERE id=$1',[id])).rows[0];if(!found)throw new NotFoundException('İade incelemesi bulunamadı.');
   await c.query('SELECT id FROM sales WHERE id=$1 FOR UPDATE',[found.sale_id]);const row=(await lockedRows(c,[found.variant_id]))[0];
   const parent=(await c.query('SELECT * FROM inventory_return_inspections WHERE id=$1 FOR UPDATE',[id])).rows[0];if(parent.disposition!=='quarantine'||parent.parent_inspection_id)throw new ConflictException('Yalnız karantinadaki ilk inceleme kaydı yeniden kontrol edilebilir.');
   const released=Number((await c.query('SELECT coalesce(sum(quantity),0)::int AS n FROM inventory_return_inspections WHERE parent_inspection_id=$1',[id])).rows[0].n);
   if(input.quantity>parent.quantity-released)throw new ConflictException('Serbest bırakılacak adet karantinada kalan adetten fazla.');if(row.balance+input.quantity>MAX_INTEGER||row.version>=MAX_INTEGER)throw new ConflictException('Stok veya sürüm sınırı aşılıyor.');
   const inspectionId=randomUUID();await c.query('INSERT INTO inventory_return_inspections(id,sale_id,variant_id,external_line_id,parent_inspection_id,quantity,disposition,reason,actor_id) VALUES($1,$2,$3,$4,$5,$6,\'restock\',$7,$8)',[inspectionId,parent.sale_id,parent.variant_id,parent.external_line_id,id,input.quantity,input.reason,actor.id]);
   await movement(c,row,'return_inspected',input.quantity,inspectionId,input.reason,actor.id);await audit(c,actor.id,'inventory.return.release',inspectionId,{parentInspectionId:id,quantity:input.quantity,reason:input.reason,balanceBefore:row.balance,balanceAfter:row.balance+input.quantity});
   return {stockChanged:true,inspectionId,parentInspectionId:id,quantity:input.quantity,balanceAfter:row.balance+input.quantity,quarantineRemaining:parent.quantity-released-input.quantity};
  });
 }
 private async pickingState(c:Tx,saleId:string,lock=false){
  const sale=(await c.query('SELECT s.id,s.channel,s.status,s.updated_at,coalesce(o.shipping_state,\'not_prepared\') AS shipping_state,coalesce(o.version,0) AS shipping_version FROM sales s LEFT JOIN sale_operations o ON o.sale_id=s.id WHERE s.id=$1'+(lock?' FOR UPDATE OF s':''),[saleId])).rows[0];if(!sale)throw new NotFoundException('Satış bulunamadı.');
  const table=sale.channel==='trendyol'?'external_order_lines':'sale_lines';
  const rows=(await c.query(`SELECT v.id AS variant_id,v.sku,v.barcode,v.options,p.name AS product_name,p.images,sum(l.applied_quantity)::int AS applied_quantity FROM ${table} l JOIN variants v ON v.id=l.variant_id JOIN products p ON p.id=v.product_id WHERE l.sale_id=$1 GROUP BY v.id,p.id ORDER BY v.id`,[saleId])).rows;
  const returns=(await c.query('SELECT variant_id,sum(quantity)::int AS n FROM inventory_return_inspections WHERE sale_id=$1 AND parent_inspection_id IS NULL GROUP BY variant_id',[saleId])).rows;
  const picks=(await c.query('SELECT variant_id,sum(quantity)::int AS n FROM inventory_pick_events WHERE sale_id=$1 GROUP BY variant_id',[saleId])).rows;
  const allowed=['paid','confirmed'].includes(sale.status)&&!['shipped','delivered'].includes(sale.shipping_state);
  const lines=rows.map(row=>{const inspected=returns.find(v=>v.variant_id===row.variant_id)?.n??0,picked=picks.find(v=>v.variant_id===row.variant_id)?.n??0,quantity=Math.max(0,row.applied_quantity-inspected);const base={saleId,variantId:row.variant_id,sku:row.sku,barcode:row.barcode,options:row.options,productName:row.product_name,images:row.images,quantity,picked,remaining:Math.max(0,quantity-picked),overpicked:picked>quantity};return {...base,reviewToken:signature({sale,variantId:row.variant_id,barcode:row.barcode,quantity,picked})};});
  return {saleId,channel:sale.channel,status:sale.status,shippingState:sale.shipping_state,allowed,lines,ready:allowed&&lines.length>0&&lines.every(row=>row.remaining===0&&!row.overpicked)};
 }
 async orderPicking(rawId:unknown,actor:Actor){const id=operationUuid.parse(rawId);return this.db.tx(async c=>{await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');await activeActor(c,actor);const state=await this.pickingState(c,id);const inspections=(await c.query('SELECT i.id,i.variant_id AS "variantId",i.external_line_id AS "externalLineId",i.parent_inspection_id AS "parentInspectionId",i.quantity,i.disposition,i.reason,i.created_at AS "createdAt",i.quantity-coalesce((SELECT sum(child.quantity) FROM inventory_return_inspections child WHERE child.parent_inspection_id=i.id),0)::int AS "quarantineRemaining" FROM inventory_return_inspections i WHERE i.sale_id=$1 ORDER BY i.created_at,i.id',[id])).rows;
   const table=state.channel==='trendyol'?'external_order_lines':'sale_lines';
   const returnable=(await c.query(`SELECT ${state.channel==='trendyol'?'l.id':'v.id'} AS id,${state.channel==='trendyol'?'l.id':'NULL::uuid'} AS "externalLineId",v.id AS "variantId",v.sku,v.barcode,v.options,p.name AS "productName",${state.channel==='trendyol'?'l.applied_quantity':'sum(l.applied_quantity)::int'} AS "appliedQuantity" FROM ${table} l JOIN variants v ON v.id=l.variant_id JOIN products p ON p.id=v.product_id WHERE l.sale_id=$1 ${state.channel==='trendyol'?'':'GROUP BY v.id,p.id'} ORDER BY v.sku`,[id])).rows;
   const returnableLines=returnable.map(line=>{const inspected=inspections.filter(i=>i.variantId===line.variantId&&!i.parentInspectionId&&(state.channel!=='trendyol'||i.externalLineId===line.externalLineId)).reduce((sum,i)=>sum+i.quantity,0);return {...line,inspectedQuantity:inspected,remaining:Math.max(0,line.appliedQuantity-inspected)};});return {...state,inspections,returnableLines};});}
 async scan(rawId:unknown,raw:unknown,actor:Actor,key:unknown){const id=operationUuid.parse(rawId),input=pickingInput.parse(raw);
  return this.run('picking',id,raw,actor,key,null,async c=>{const state=await this.pickingState(c,id,true);if(!state.allowed)throw new ConflictException('Yalnız doğrulanmış, incelemesiz ve henüz gönderilmemiş sipariş hazırlanabilir.');const line=state.lines.find(line=>line.barcode===input.barcode);if(!line)throw new NotFoundException('Okutulan barkod bu siparişte yok.');if(line.reviewToken!==input.reviewToken)throw changed();if(input.quantity>line.remaining)throw new ConflictException('Okutulan adet siparişte kalan adedi aşıyor.');const eventId=randomUUID();await c.query('INSERT INTO inventory_pick_events(id,sale_id,variant_id,quantity,barcode,actor_id) VALUES($1,$2,$3,$4,$5,$6)',[eventId,id,line.variantId,input.quantity,input.barcode,actor.id]);await audit(c,actor.id,'inventory.order.pick',eventId,{saleId:id,variantId:line.variantId,quantity:input.quantity,stockChanged:false});return {stockChanged:false,eventId,...await this.pickingState(c,id)};});
 }
 private async importPlan(c:Tx,csv:string):Promise<ImportPlan>{
  const parsed=parseCsv(csv),managed=managedChannelMode(),errors=parsed.errors.filter(error=>!managed||error.row!==1||!['sku','barcode'].includes(error.column)),grouped=new Map<string,Array<{row:number;value:Record<string,string>}>>();
  parsed.rows.forEach((value,index)=>{const model=value.modelCode?.trim()??'';grouped.set(model,[...(grouped.get(model)??[]),{row:index+2,value}]);});
  const products:ImportedProduct[]=[],seenSkus=new Set<string>(),seenBarcodes=new Set<string>();
  if(grouped.size>100){errors.push({row:0,column:'modelCode',message:'Tek içe aktarım en fazla 100 model içerebilir.'});return {products:[],errors,rows:parsed.rows.length,reviewToken:signature({csvHash:hash(csv),errors})};}
  for(const [model,rows] of grouped){const first=rows[0].value,variants:Record<string,unknown>[]=[],variantRows:number[]=[],optionRows=new Map<string,number>();
   for(const entry of rows){const v=managed?{...entry.value,sku:managedSku(model,{color:entry.value.color??'',size:entry.value.size??''}),barcode:'ZI-AUTO'}:entry.value;for(const field of ['name','brand','category','description','images'])if((v[field]??'')!==(first[field]??''))errors.push({row:entry.row,column:field,message:'Aynı modelin ortak ürün bilgileri aynı olmalı.'});
    for(const [field,seen] of [['sku',seenSkus],['barcode',seenBarcodes]] as const){if(managed&&field==='barcode')continue;const value=field==='sku'?(v[field]??'').trim():(v[field]??'');if(seen.has(value))errors.push({row:entry.row,column:field,message:'Dosyada tekrarlanan kimlik.'});seen.add(value);}
    const optionKey=JSON.stringify([(v.color??'').trim(),(v.size??'').trim()]);if(optionRows.has(optionKey))errors.push({row:entry.row,column:'options',message:`Aynı model, renk ve beden daha önce ${optionRows.get(optionKey)}. satırda bulunuyor.`});else optionRows.set(optionKey,entry.row);
    try{const stock=v.stock?.trim()??'';if(!/^\d+$/.test(stock))throw new Error('Stok sıfır veya pozitif tam sayı olmalı.');const vat=(v.vatRate??'20').trim()||'20';if(!['0','1','10','20'].includes(vat))throw new Error('KDV 0, 1, 10 veya 20 olmalı.');
     const price=importMoney(v.webPrice??''),list=importMoney(v.webListPrice??'',false),trendyol=importMoney(v.trendyolPrice??'',false),trendyolList=importMoney(v.trendyolListPrice??'',false);
     if(managed&&(trendyol!==undefined&&trendyol!==price||trendyolList!==undefined&&trendyolList!==(list??price)))throw new Error('Yeni ürünlerde web ve Trendyol ortak fiyat kullanır; aynı fiyatı girin veya Trendyol alanını boş bırakın.');
     variants.push({sku:v.sku??'',barcode:v.barcode??'',options:{...(v.color?.trim()?{Renk:v.color.trim()}:{}),...(v.size?.trim()?{Beden:v.size.trim()}:{})},priceCents:price,...(list===undefined?{}:{listPriceCents:list}),...(trendyol===undefined?{}:{trendyolPriceCents:trendyol}),...(trendyolList===undefined?{}:{trendyolListPriceCents:trendyolList}),initialStock:Number(stock),vatRate:Number(vat),origin:(v.origin??'TR').trim()||'TR'});variantRows.push(entry.row);
    }catch(error){errors.push({row:entry.row,column:'variant',message:error instanceof Error?error.message:'Varyant satırı geçersiz.'});}
   }
   const product=createProductSchema.safeParse({name:first.name??'',description:first.description??'',brand:first.brand??'',category:first.category??'',modelCode:model,images:(first.images??'').split('|').map(x=>x.trim()).filter(Boolean),variants,publication:{website:false,trendyol:false}});
   if(!product.success){for(const problem of product.error.issues.slice(0,15)){const index=problem.path[0]==='variants'&&typeof problem.path[1]==='number'?problem.path[1]:null;errors.push({row:index===null?rows[0].row:variantRows[index]??rows[0].row,column:problem.path.join('.'),message:problem.message});}}else products.push(product.data);
  }
  const conflicts=(await c.query('SELECT \'sku\' AS kind,sku AS identity FROM variants WHERE sku=ANY($1::text[]) UNION ALL SELECT \'barcode\',barcode FROM variants WHERE barcode=ANY($2::text[]) UNION ALL SELECT \'modelCode\',model_code FROM products WHERE model_code=ANY($3::text[]) ORDER BY kind,identity',[[...seenSkus],[...seenBarcodes],[...grouped.keys()]])).rows;
  for(const conflict of conflicts){const indexes=parsed.rows.map((value,index)=>(['modelCode','sku'].includes(conflict.kind)?value[conflict.kind]?.trim():value[conflict.kind])===conflict.identity?index+2:0).filter(Boolean);for(const row of indexes)errors.push({row,column:conflict.kind,message:'Bu kimlik Inventory içinde zaten kullanılıyor. Mevcut kaydı eşleyin veya farklı kimlik kullanın.'});}
  return {products,errors,rows:parsed.rows.length,reviewToken:signature({products,conflicts,errors})};
 }
 async previewImport(raw:unknown,actor:Actor){const input=z.object({csv:z.string().max(2*1024*1024)}).strict().parse(raw);return this.db.tx(async c=>{await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');await requireCapability(c,actor,'catalog.edit');const plan=await this.importPlan(c,input.csv);return {valid:plan.errors.length===0,reviewToken:plan.reviewToken,rowCount:plan.rows,productCount:plan.products.length,errors:plan.errors,products:plan.products.map(p=>({modelCode:p.modelCode,name:p.name,variantCount:p.variants.length,stockUnits:p.variants.reduce((n,v)=>n+v.initialStock,0),publication:{website:false,trendyol:false}})),format:'csv',externalPublication:false};});}
 async import(raw:unknown,actor:Actor,key:unknown){const input=z.object({csv:z.string().max(2*1024*1024),reviewToken:z.string().regex(/^[a-f0-9]{64}$/)}).strict().parse(raw);
  return this.run('import','batch',raw,actor,key,'catalog.edit',async c=>{const parsed=parseCsv(input.csv);await lockCatalogBarcodes(c,parsed.rows.map(row=>row.barcode).filter(Boolean));const plan=await this.importPlan(c,input.csv);if(plan.errors.length)throw new BadRequestException('CSV hataları giderilmeden içe aktarılamaz. Önizlemeyi yeniden açın.');if(plan.reviewToken!==input.reviewToken)throw changed();if(plan.products.some(product=>product.variants.some(variant=>variant.initialStock!==0)))await requireCapability(c,actor,'stock.adjust',{lock:true});await requireCapability(c,actor,'price.edit',{lock:true});
   const created=[];for(const product of plan.products){const result=await createProductInTransaction(c,product,actor);created.push({id:result.id,modelCode:product.modelCode,variants:product.variants.length});}await audit(c,actor.id,'inventory.csv.import',String(key),{products:created,rows:plan.rows,externalPublication:false});return {stockChanged:plan.products.some(product=>product.variants.some(variant=>variant.initialStock!==0)),created,rows:plan.rows,externalPublication:false};
  });
 }
 async exportCsv(raw:unknown,actor:Actor){const input=z.object({mode:z.enum(['all','selected']),ids:z.array(operationUuid).max(500).optional()}).strict().superRefine((v,ctx)=>{if(v.mode==='selected'&&(!v.ids?.length||new Set(v.ids).size!==v.ids.length))ctx.addIssue({code:'custom',path:['ids'],message:'Seçili aktarım için benzersiz varyant kimlikleri gerekli.'});if(v.mode==='all'&&v.ids)ctx.addIssue({code:'custom',path:['ids'],message:'Tüm ürünler aktarımında seçim kimlikleri gönderilmez.'});}).parse(raw);
  return this.db.tx(async c=>{await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');await activeActor(c,actor);const rows=(await c.query(projection+(input.mode==='selected'?' WHERE b.variant_id=ANY($1::uuid[])':'')+' ORDER BY p.model_code,v.sku LIMIT 10001',input.mode==='selected'?[input.ids]:[])).rows as OpsRow[];if(rows.length>10000)throw new BadRequestException('10.000 varyanttan fazlasını tek dosyada aktarmayın; seçili gruplar kullanın.');if(input.mode==='selected'&&rows.length!==input.ids!.length)throw new NotFoundException('Seçilen bir varyant bulunamadı.');
   const products=(await c.query('SELECT id,model_code,name,brand,category,description,images FROM products WHERE id=ANY($1::uuid[])',[[...new Set(rows.map(r=>r.product_id))]])).rows;const byId=new Map(products.map(p=>[p.id,p]));
   const csv=csvDocument([...IMPORT_COLUMNS,'location','shelf','criticalQuantity','supplier','purchasedOn','unitCost','webEstimatedProfit','trendyolEstimatedProfit'],rows.map(row=>{const p=byId.get(row.product_id)!,d=metadata(row),web=profitEstimate(row.price_cents,d,'website'),trendyol=profitEstimate(row.trendyol_price_cents,d,'trendyol');return [p.model_code,p.name,p.brand,p.category,row.sku,row.barcode,row.options.Renk??row.options.color??'',row.options.Beden??row.options.size??'',(row.price_cents/100).toFixed(2),(row.list_price_cents/100).toFixed(2),(row.trendyol_price_cents/100).toFixed(2),(row.trendyol_list_price_cents/100).toFixed(2),row.balance,row.vat_rate,row.origin,p.description,(p.images as string[]).join('|'),d.location,d.shelf,d.criticalQuantity,row.supplier_name??d.supplier,d.purchasedOn,d.unitCostCents===null?'':(d.unitCostCents/100).toFixed(2),web.estimateCents===null?'':(web.estimateCents/100).toFixed(2),trendyol.estimateCents===null?'':(trendyol.estimateCents/100).toFixed(2)];}));return {format:'csv',filename:'zentra-inventory.csv',rows:rows.length,csv,mode:input.mode,formulaCellsEscaped:true};
  });
 }
 template(){const managed=managedChannelMode();return {format:'csv',filename:'zentra-import-template.csv',csv:csvDocument(IMPORT_COLUMNS,[['ORNEK-MODEL','Örnek ürün','Örnek Marka','Elbise',managed?'':'ORNEK-MODEL-SIYAH-M',managed?'':'ORNEK001','Siyah','M','100.00','120.00',managed?'100.00':'110.00',managed?'120.00':'130.00','0','20','TR','','']]),exampleOnly:true,...(managed?{automaticBarcodes:true}: {})};}
 exportErrors(raw:unknown){const input=z.object({errors:z.array(z.object({row:z.number().int().nonnegative(),column:z.string().max(200),message:z.string().max(1000)}).strict()).max(10000)}).strict().parse(raw);return {format:'csv',filename:'zentra-import-errors.csv',csv:csvDocument(['row','column','message'],input.errors.map(e=>[e.row,e.column,e.message])),formulaCellsEscaped:true};}
}
