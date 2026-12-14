import {testDatabasePort} from './integration-test-port.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import pg from 'pg';
import {BadRequestException,ConflictException,ForbiddenException} from '@nestjs/common';
import {Db,hash} from '../src/db.js';
import {settings} from '../src/config.js';
import type {Actor} from '../src/auth.js';
import {InventoryOperationsService} from '../src/inventory-operations.js';
import {SuppliersService} from '../src/suppliers.js';
import {defaultDetails,csvDocument,IMPORT_COLUMNS,parseCsv} from '../src/inventory-operations-input.js';
import {issue,lockBalance,movement} from '../src/inventory.js';

const enabled=process.env.ZENTRA_INTEGRATION_TEST==='true';
async function isolated(run:(db:Db,ops:InventoryOperationsService)=>Promise<void>){
 assert.match(new URL(settings.databaseUrl).pathname,/^\/zentra_test_[0-9]+$/);
 const schema='zn_ops_test_'+randomUUID().replaceAll('-',''),admin=new pg.Pool({connectionString:settings.databaseUrl});let db:Db|undefined,created=false;
 try{
  const actual=(await admin.query('SELECT current_database() AS name,host(inet_server_addr()) AS host,inet_server_port() AS port')).rows[0];assert.match(actual.name,/^zentra_test_[0-9]+$/);assert.equal(actual.host,'127.0.0.1');assert.equal(actual.port,testDatabasePort());
  await admin.query('CREATE SCHEMA '+schema);created=true;db=Object.create(Db.prototype) as Db;Object.defineProperty(db,'pool',{value:new pg.Pool({connectionString:settings.databaseUrl,max:10,options:'-c search_path='+schema})});
  const migrations=new URL('../migrations/',import.meta.url);for(const name of (await readdir(migrations)).filter(name=>name.endsWith('.sql')).sort())await db.query(await readFile(new URL(name,migrations),'utf8'));
  await run(db,new InventoryOperationsService(db));
 }finally{try{await db?.onModuleDestroy();}finally{assert.match(schema,/^zn_ops_test_[a-f0-9]{32}$/);try{if(created)await admin.query('DROP SCHEMA '+schema+' CASCADE');}finally{await admin.end();}}}
}
async function user(db:Db,role:Actor['role']='admin',overrides:Record<string,boolean>|null=null):Promise<Actor>{const actor:Actor={id:randomUUID(),email:randomUUID()+'@example.invalid',name:'SYNTHETIC operations',role};await db.query('INSERT INTO users(id,email,name,password_hash,role,capability_overrides) VALUES($1,$2,$3,$4,$5,$6)',[actor.id,actor.email,actor.name,'not-a-login-hash',role,overrides===null?null:JSON.stringify(overrides)]);return actor;}
async function variant(db:Db,balance=10){const id=randomUUID(),product=randomUUID(),sku='SKU-'+randomUUID(),barcode='000'+randomUUID().replaceAll('-','');await db.query('INSERT INTO products(id,name,brand,category,model_code,images,status) VALUES($1,$2,\'ZN\',\'Test\',$3,$4,\'active\')',[product,'SYNTHETIC product',randomUUID(),JSON.stringify(['/images/synthetic.png'])]);await db.query('INSERT INTO variants(id,product_id,sku,barcode,options,price_cents,list_price_cents,trendyol_price_cents,trendyol_list_price_cents,vat_rate,origin) VALUES($1,$2,$3,$4,$5,10000,12000,11000,13000,20,\'TR\')',[id,product,sku,barcode,JSON.stringify({Renk:'Mavi',Beden:'M'})]);await db.query('INSERT INTO inventory_balances(variant_id,balance) VALUES($1,$2)',[id,balance]);await db.query('INSERT INTO inventory_movements(id,variant_id,kind,delta,balance_after,reference,reason) VALUES($1,$2,\'opening\',$3,$3,$4,\'Synthetic opening\')',[randomUUID(),id,balance,product]);await db.query('INSERT INTO channel_listings(variant_id) VALUES($1)',[id]);return {id,product,sku,barcode};}
const lookup=async(ops:InventoryOperationsService,actor:Actor,id:string)=>(await ops.lookup({kind:'id',value:id},actor)).item;
async function sale(db:Db,actor:Actor,variantId:string,quantity:number){const id=randomUUID();await db.query('INSERT INTO sales(id,channel,status,total_cents) VALUES($1,\'website\',\'paid\',$2)',[id,quantity*10000]);await db.query('INSERT INTO sale_lines(id,sale_id,variant_id,quantity,unit_price_cents,applied_quantity) VALUES($1,$2,$3,$4,10000,$4)',[randomUUID(),id,variantId,quantity]);await db.tx(async c=>{const b=await lockBalance(c,variantId);await movement(c,b,'website_sale',-quantity,id,'Synthetic sale',actor.id);});return id;}
async function counts(db:Db){const result:Record<string,unknown>={};for(const table of ['products','variants','inventory_balances','inventory_movements','inventory_variant_details','inventory_return_inspections','inventory_pick_events','sync_jobs','system_state','audit_logs','idempotency_records'])result[table]=(await db.query(`SELECT coalesce(json_agg(t ORDER BY row_to_json(t)::text),'[]') AS rows FROM ${table} t`)).rows[0].rows;return result;}
const metadataBody=(version=0)=>({...defaultDetails,version,location:'Ana depo',shelf:'A-03',unitsPerPackage:6,packagesPerCarton:4,criticalQuantity:5,reason:'Raf ve paket kontrolü'});

test('metadata retains stock, uses fresh per-action permission and recovers the same exact receipt once',{skip:!enabled},async()=>isolated(async(db,ops)=>{
 const admin=await user(db),operator=await user(db,'operator'),target=await variant(db),key=randomUUID(),input=metadataBody();
 await assert.rejects(()=>ops.updateDetails(target.id,input,{...operator,role:'admin'},randomUUID()),ForbiddenException);
 const result=await ops.updateDetails(target.id,input,admin,key);assert.equal(result.operation,'metadata');assert.equal(result.stockChanged,false);assert.deepEqual(await ops.updateDetails(target.id,input,admin,key),result);const item=await lookup(ops,admin,target.id);assert.equal(item.details.version,1);assert.equal(item.balance,10);assert.equal(item.details.unitsPerPackage,6);assert.equal(item.profit.website.state,'incomplete');
 const attempt=await ops.attempt('metadata',target.id,key,admin);assert.equal(attempt.state,'committed');assert.deepEqual(attempt.state==='committed'?attempt.result:null,result);assert.equal((await db.query("SELECT count(*)::int AS n FROM audit_logs WHERE action='inventory.details'")).rows[0].n,1);
 await db.query('UPDATE users SET capability_overrides=$2 WHERE id=$1',[operator.id,JSON.stringify({'stock.adjust':true})]);await ops.updateDetails(target.id,{...input,version:1,unitsPerPackage:3},operator,randomUUID());
 await db.query('UPDATE users SET capability_overrides=$2 WHERE id=$1',[admin.id,JSON.stringify({'stock.adjust':false})]);await assert.rejects(()=>ops.updateDetails(target.id,{...input,version:2},admin,randomUUID()),ForbiddenException);
 await assert.rejects(()=>ops.lookup({kind:'barcode',value:target.barcode.toUpperCase()},operator));
}));
test('one atomic stocktake preserves ledger truth, quarantines commitments shortage and deduplicates simultaneous retries',{skip:!enabled},async()=>isolated(async(db,ops)=>{
 const admin=await user(db),first=await variant(db,50),second=await variant(db,10);await db.query('UPDATE inventory_balances SET reserved=30 WHERE variant_id=$1',[first.id]);await ops.updateDetails(first.id,metadataBody(),admin,randomUUID());
 const input={kind:'stocktake',reason:'A ve B raf fiziksel sayımı',lines:[{variantId:first.id,quantity:2,unit:'package',inventoryVersion:1,variantVersion:1,metadataVersion:1},{variantId:second.id,quantity:5,unit:'piece',inventoryVersion:1,variantVersion:1,metadataVersion:0}]};
 const before=await counts(db);await assert.rejects(()=>ops.stock({...input,lines:[input.lines[0],{...input.lines[1],inventoryVersion:2}]},admin,randomUUID()),ConflictException);assert.deepEqual(await counts(db),before);
 const key=randomUUID(),[a,b]=await Promise.all([ops.stock(input,admin,key),ops.stock(input,admin,key)]);assert.deepEqual(a,b);assert.equal((await lookup(ops,admin,first.id)).balance,12);assert.equal((await lookup(ops,admin,second.id)).balance,5);assert.equal((await lookup(ops,admin,first.id)).suspended,true);assert.equal((await db.query("SELECT count(*)::int AS n FROM inventory_movements WHERE kind='stocktake'")).rows[0].n,2);
 const lines=a.lines as {variantId:string;inventoryVersion:number}[];assert.equal(lines.find(line=>line.variantId===first.id)!.inventoryVersion,3);assert.equal(lines.find(line=>line.variantId===second.id)!.inventoryVersion,2);for(const line of lines)assert.equal(line.inventoryVersion,(await lookup(ops,admin,line.variantId)).inventoryVersion);
 assert.deepEqual((await db.query("SELECT detail FROM audit_logs WHERE action='inventory.stocktake' AND entity_id=$1",[a.reference])).rows[0].detail.lines,a.lines);
 assert.equal((await db.query('SELECT (balance-(SELECT sum(delta) FROM inventory_movements WHERE variant_id=b.variant_id))::int AS difference FROM inventory_balances b WHERE variant_id=$1',[first.id])).rows[0].difference,0);
 await assert.rejects(()=>ops.stock({...input,reason:'Farklı anahtar gövdesi'},admin,key),ConflictException);
 await db.tx(async c=>{const current=await lockBalance(c,first.id);await movement(c,current,'adjustment',1,randomUUID(),'Later independent movement',admin.id);});const beforeReplay=await counts(db);assert.deepEqual(await ops.stock(input,admin,key),a);assert.deepEqual(await counts(db),beforeReplay);
}));
test('stock batch preflights the two-step suspension version boundary and preserves actual maximum-version receipts',{skip:!enabled},async()=>isolated(async(db,ops)=>{
 const actor=await user(db),ordinary=await variant(db,10),limited=await variant(db,10);await db.query('UPDATE inventory_balances SET reserved=20,version=2147483646 WHERE variant_id=$1',[limited.id]);
 const input={kind:'stocktake',reason:'Bounded physical count review',lines:[{variantId:ordinary.id,quantity:8,unit:'piece',inventoryVersion:1,variantVersion:1,metadataVersion:0},{variantId:limited.id,quantity:5,unit:'piece',inventoryVersion:2147483646,variantVersion:1,metadataVersion:0}]},before=await counts(db);await assert.rejects(()=>ops.stock(input,actor,randomUUID()),ConflictException);assert.deepEqual(await counts(db),before);
 await db.query('UPDATE inventory_balances SET suspended=true WHERE variant_id=$1',[limited.id]);const result=await ops.stock({...input,lines:[input.lines[1]]},actor,randomUUID()),lines=result.lines as {inventoryVersion:number}[];assert.equal(lines[0].inventoryVersion,2147483647);assert.equal((await lookup(ops,actor,limited.id)).inventoryVersion,2147483647);
}));
test('a waited-on package conversion edit is observed after balance locking rather than used from a stale join',{skip:!enabled},async()=>isolated(async(db,ops)=>{
 const actor=await user(db),target=await variant(db);await ops.updateDetails(target.id,metadataBody(),actor,randomUUID());
 const blocker=await db.connect();await blocker.query('BEGIN');await blocker.query('SELECT variant_id FROM inventory_balances WHERE variant_id=$1 FOR UPDATE',[target.id]);await blocker.query('UPDATE inventory_variant_details SET units_per_package=12,version=2 WHERE variant_id=$1',[target.id]);
 const pending=ops.stock({kind:'receipt_in',reason:'Eski dönüşüm ile istek',lines:[{variantId:target.id,quantity:1,unit:'package',inventoryVersion:1,variantVersion:1,metadataVersion:1}]},actor,randomUUID());
 await new Promise(resolve=>setTimeout(resolve,30));await blocker.query('COMMIT');blocker.release();await assert.rejects(()=>pending,ConflictException);assert.equal((await lookup(ops,actor,target.id)).balance,10);assert.equal((await lookup(ops,actor,target.id)).details.unitsPerPackage,12);
}));
test('different simultaneous intents for one reviewed stock version cannot both append movements',{skip:!enabled},async()=>isolated(async(db,ops)=>{
 const actor=await user(db),target=await variant(db,20),body={kind:'loss',reason:'Sayımda tespit edilen eksik',lines:[{variantId:target.id,quantity:2,unit:'piece',inventoryVersion:1,variantVersion:1,metadataVersion:0}]};const outcomes=await Promise.allSettled([ops.stock(body,actor,randomUUID()),ops.stock(body,actor,randomUUID())]);assert.equal(outcomes.filter(v=>v.status==='fulfilled').length,1);assert.equal(outcomes.filter(v=>v.status==='rejected').length,1);assert.equal((await lookup(ops,actor,target.id)).balance,18);
}));
async function manualSaleBody(ops:InventoryOperationsService,actor:Actor,variantId:string,quantity:number){const item=await lookup(ops,actor,variantId);return {source:'whatsapp',reason:'WhatsApp görüşmesinde satış doğrulandı',lines:[{variantId,quantity,inventoryVersion:item.inventoryVersion,variantVersion:item.variantVersion,unitPriceCents:item.unitPriceCents,reviewToken:item.saleReviewToken}]};}
test('manual WhatsApp sale writes one exact debit, confirmed non-payment record and transactional reconciliation outbox once',{skip:!enabled},async()=>isolated(async(db,ops)=>{
 const actor=await user(db),target=await variant(db,10);await db.query('UPDATE inventory_balances SET reserved=1,allocated=3,safety=1 WHERE variant_id=$1',[target.id]);const body=await manualSaleBody(ops,actor,target.id,2),key=randomUUID(),[first,retry]=await Promise.all([ops.manualSale(body,actor,key),ops.manualSale(body,actor,key)]);assert.deepEqual(first,retry);assert.equal(first.paymentRecorded,false);assert.equal(first.totalCents,20000);assert.equal((await lookup(ops,actor,target.id)).balance,8);assert.equal((await lookup(ops,actor,target.id)).allocated,3);assert.equal((await lookup(ops,actor,target.id)).reserved,1);
 const stored=(await db.query('SELECT channel,status,total_cents,manual_source,token_hash FROM sales WHERE id=$1',[first.saleId])).rows[0];assert.deepEqual(stored,{channel:'website',status:'confirmed',total_cents:20000,manual_source:'whatsapp',token_hash:null});assert.equal((await db.query("SELECT count(*)::int AS n FROM inventory_movements WHERE kind='manual_sale'")).rows[0].n,1);assert.equal((await db.query("SELECT count(*)::int AS n FROM sync_jobs WHERE kind='stock_reconcile' AND payload->>'saleId'=$1",[first.saleId])).rows[0].n,1);
 const attempt=await ops.attempt('manual-sale','batch',key,actor);assert.equal(attempt.state,'committed');assert.deepEqual(attempt.state==='committed'?attempt.result:null,first);
 const picking=await ops.orderPicking(first.saleId,actor);assert.equal(picking.allowed,true);assert.equal(picking.lines[0].quantity,2);
}));
test('manual sale refuses committed capacity, stale reviewed identity/price and fresh permission revocation',{skip:!enabled},async()=>isolated(async(db,ops)=>{
 const actor=await user(db),target=await variant(db,5);await db.query('UPDATE inventory_balances SET allocated=3,reserved=1 WHERE variant_id=$1',[target.id]);await assert.rejects(()=>manualSaleBody(ops,actor,target.id,2).then(body=>ops.manualSale(body,actor,randomUUID())),ConflictException);const body=await manualSaleBody(ops,actor,target.id,1);
 await db.query('UPDATE variants SET price_cents=11000,list_price_cents=12000,version=version+1 WHERE id=$1',[target.id]);await assert.rejects(()=>ops.manualSale(body,actor,randomUUID()),ConflictException);assert.equal((await lookup(ops,actor,target.id)).balance,5);
 const fresh=await manualSaleBody(ops,actor,target.id,1);await db.query('UPDATE users SET capability_overrides=$2 WHERE id=$1',[actor.id,JSON.stringify({'stock.adjust':false})]);await assert.rejects(()=>ops.manualSale(fresh,actor,randomUUID()),ForbiddenException);assert.equal((await db.query('SELECT count(*)::int AS n FROM sales')).rows[0].n,0);
}));
test('two manual sales for the last available unit cannot both commit; outbox failure rolls the complete sale back',{skip:!enabled},async()=>isolated(async(db,ops)=>{
 const actor=await user(db),target=await variant(db,1),body=await manualSaleBody(ops,actor,target.id,1),results=await Promise.allSettled([ops.manualSale(body,actor,randomUUID()),ops.manualSale(body,actor,randomUUID())]);assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(results.filter(r=>r.status==='rejected').length,1);assert.equal((await lookup(ops,actor,target.id)).balance,0);
 const other=await variant(db,5),next=await manualSaleBody(ops,actor,other.id,1),before=await counts(db),salesBefore=(await db.query('SELECT count(*)::int AS n FROM sales')).rows[0].n;
 await db.query("CREATE FUNCTION reject_manual_outbox() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.kind='stock_reconcile' THEN RAISE EXCEPTION 'Synthetic outbox failure'; END IF; RETURN NEW; END $$");await db.query('CREATE TRIGGER manual_outbox_failure BEFORE INSERT ON sync_jobs FOR EACH ROW EXECUTE FUNCTION reject_manual_outbox()');
 await assert.rejects(()=>ops.manualSale(next,actor,randomUUID()));assert.deepEqual(await counts(db),before);assert.equal((await db.query('SELECT count(*)::int AS n FROM sales')).rows[0].n,salesBefore);
}));
test('physical returns are capped by actual debits; quarantine and repeated release never credit stock twice',{skip:!enabled},async()=>isolated(async(db,ops)=>{
 const actor=await user(db),target=await variant(db,10),saleId=await sale(db,actor,target.id,3),base={saleId,variantId:target.id,externalLineId:null,physicalReceived:true,inspected:true,reason:'Fiziksel iade kontrol edildi'};
 await assert.rejects(()=>ops.inspectReturn({...base,quantity:1,disposition:'restock',inspected:false},actor,randomUUID()));
 const initial=await ops.inspectReturn({...base,quantity:2,disposition:'quarantine'},actor,randomUUID());assert.equal((await lookup(ops,actor,target.id)).balance,7);assert.equal(initial.stockChanged,false);
 const release={quantity:1,physicalReceived:true,inspected:true,reason:'Karantina yeniden kontrol edildi'},key=randomUUID(),released=await ops.releaseReturn(initial.inspectionId,release,actor,key);assert.deepEqual(await ops.releaseReturn(initial.inspectionId,release,actor,key),released);assert.equal((await lookup(ops,actor,target.id)).balance,8);
 await assert.rejects(()=>ops.releaseReturn(initial.inspectionId,{...release,quantity:2},actor,randomUUID()),ConflictException);await assert.rejects(()=>ops.inspectReturn({...base,quantity:2,disposition:'restock'},actor,randomUUID()),ConflictException);
 await ops.inspectReturn({...base,quantity:1,disposition:'restock'},actor,randomUUID());await ops.releaseReturn(initial.inspectionId,release,actor,randomUUID());assert.equal((await lookup(ops,actor,target.id)).balance,10);await assert.rejects(()=>db.query('UPDATE inventory_return_inspections SET quantity=999 WHERE id=$1',[initial.inspectionId]));
}));
test('only fully inspected canonical cancellation review is reconciled; other issue classes stay quarantined',{skip:!enabled},async()=>isolated(async(db,ops)=>{
 const actor=await user(db),target=await variant(db,8),saleId=randomUUID(),externalId=randomUUID(),lineId=randomUUID(),seller='SYNTHETIC-RETURN',orderNumber='RETURN-001',externalLine='line-1';
 await db.query('INSERT INTO sales(id,channel,status) VALUES($1,\'trendyol\',\'needs_review\')',[saleId]);await db.query('INSERT INTO external_orders(sale_id,seller_id,order_number) VALUES($1,$2,$3)',[saleId,seller,orderNumber]);await db.query('INSERT INTO external_order_lines(id,sale_id,external_line_id,variant_id,barcode,observed_quantity,applied_quantity,status,last_package_id,needs_review) VALUES($1,$2,$3,$4,$5,2,2,\'Returned\',$6,true)',[lineId,saleId,externalLine,target.id,target.barcode,externalId]);
 const reference=hash(JSON.stringify([seller,orderNumber,externalLine]));await db.tx(c=>issue(c,target.id,reference,'cancellation_or_package_review','Synthetic returned line'));
 const base={saleId,variantId:target.id,externalLineId:lineId,quantity:1,disposition:'quarantine',physicalReceived:true,inspected:true,reason:'Fiziksel iade sayımı yapıldı'};
 const partial=await ops.inspectReturn(base,actor,randomUUID());assert.equal(partial.lineReviewResolved,false);assert.equal((await db.query('SELECT needs_review FROM external_order_lines WHERE id=$1',[lineId])).rows[0].needs_review,true);
 const complete=await ops.inspectReturn(base,actor,randomUUID());assert.equal(complete.lineReviewResolved,true);assert.equal(complete.remainingReview,true);assert.equal((await db.query('SELECT needs_review FROM external_order_lines WHERE id=$1',[lineId])).rows[0].needs_review,false);assert.equal((await lookup(ops,actor,target.id)).balance,8);
 await db.tx(c=>issue(c,target.id,reference,'package_lineage_review','Unrelated lineage ambiguity'));assert.equal((await lookup(ops,actor,target.id)).suspended,true);assert.equal((await db.query("SELECT count(*)::int AS n FROM stock_issues WHERE kind='package_lineage_review' AND resolved_at IS NULL")).rows[0].n,1);
}));
test('photo/color/size picking checks exact barcodes and current remaining counts without another stock debit',{skip:!enabled},async()=>isolated(async(db,ops)=>{
 const actor=await user(db),target=await variant(db,10),saleId=await sale(db,actor,target.id,3),before=await lookup(ops,actor,target.id),state=await ops.orderPicking(saleId,actor);assert.deepEqual(state.lines[0].images,['/images/synthetic.png']);assert.deepEqual(state.lines[0].options,{Renk:'Mavi',Beden:'M'});
 const input={barcode:target.barcode,quantity:2,reviewToken:state.lines[0].reviewToken},key=randomUUID(),first=await ops.scan(saleId,input,actor,key);assert.equal(first.stockChanged,false);assert.deepEqual(await ops.scan(saleId,input,actor,key),first);await assert.rejects(()=>ops.scan(saleId,{...input,quantity:1},actor,randomUUID()),ConflictException);
 const current=await ops.orderPicking(saleId,actor);await assert.rejects(()=>ops.scan(saleId,{barcode:target.barcode,quantity:2,reviewToken:current.lines[0].reviewToken},actor,randomUUID()),ConflictException);await ops.scan(saleId,{barcode:target.barcode,quantity:1,reviewToken:current.lines[0].reviewToken},actor,randomUUID());assert.equal((await ops.orderPicking(saleId,actor)).ready,true);assert.equal((await lookup(ops,actor,target.id)).balance,before.balance);
 await db.query('INSERT INTO sale_operations(sale_id,shipping_state,carrier,tracking_number,shipped_date,version,updated_by) VALUES($1,\'shipped\',\'Manual\',\'SYNTHETIC\',\'2026-10-25\',1,$2)',[saleId,actor.id]);assert.equal((await ops.orderPicking(saleId,actor)).allowed,false);await assert.rejects(()=>ops.scan(saleId,input,actor,randomUUID()),ConflictException);
}));
const importCsv=(prefix:string)=>csvDocument(IMPORT_COLUMNS,[
 [prefix+'-MODEL','Synthetic import A','ZN','Elbise',prefix+'-SKU-A',prefix+'-0001','Mavi','M','100.00','120.00','110.00','130.00','0','20','TR','',''],
 [prefix+'-MODEL','Synthetic import A','ZN','Elbise',prefix+'-SKU-B',prefix+'-0002','Mavi','L','100.00','120.00','110.00','130.00','0','20','TR','',''],
 [prefix+'-MODEL-B','Synthetic import B','ZN','Elbise',prefix+'-SKU-C',prefix+'-0003','Siyah','M','150.00','170.00','160.00','180.00','0','20','TR','',''],
]);
test('CSV preview reports all conflicts; reviewed import is atomic, Inventory-only and recovers the original IDs',{skip:!enabled},async()=>isolated(async(db,ops)=>{
 const actor=await user(db),csv=importCsv('IMPORT-'+randomUUID().slice(0,8)),preview=await ops.previewImport({csv},actor);assert.equal(preview.valid,true,JSON.stringify(preview.errors));assert.equal(preview.productCount,2);assert.equal(preview.rowCount,3);const key=randomUUID(),body={csv,reviewToken:preview.reviewToken},result=await ops.import(body,actor,key);assert.equal(result.externalPublication,false);assert.deepEqual(await ops.import(body,actor,key),result);assert.equal((await db.query('SELECT count(*)::int AS n FROM products')).rows[0].n,2);assert.equal((await db.query('SELECT count(*)::int AS n FROM sync_jobs')).rows[0].n,0);
 const again=await ops.previewImport({csv},actor);assert.equal(again.valid,false);assert.ok(again.errors.some(e=>e.column==='barcode'));assert.ok(again.errors.some(e=>e.column==='modelCode'));
}));
test('CSV import rejects stale review and rolls back every earlier model if a later insert fails',{skip:!enabled},async()=>isolated(async(db,ops)=>{
 const actor=await user(db),csv=importCsv('ROLLBACK-'+randomUUID().slice(0,8)),preview=await ops.previewImport({csv},actor),before=await counts(db);
 await assert.rejects(()=>ops.import({csv,reviewToken:'f'.repeat(64)},actor,randomUUID()),ConflictException);assert.deepEqual(await counts(db),before);
 await db.query("CREATE FUNCTION reject_second_import() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.name='Synthetic import B' THEN RAISE EXCEPTION 'Synthetic injected insert failure'; END IF; RETURN NEW; END $$");await db.query('CREATE TRIGGER import_failure BEFORE INSERT ON products FOR EACH ROW EXECUTE FUNCTION reject_second_import()');
 await assert.rejects(()=>ops.import({csv,reviewToken:preview.reviewToken},actor,randomUUID()));assert.deepEqual(await counts(db),before);
}));
test('CSV preview exposes repeated model options and canonical whitespace identity conflicts before any write',{skip:!enabled},async()=>isolated(async(db,ops)=>{
 const actor=await user(db),existing=await variant(db),model=(await db.query('SELECT model_code FROM products WHERE id=$1',[existing.product])).rows[0].model_code;
 const row=['FRESH-MODEL','Synthetic import','ZN','Elbise','NEW-SKU','NEW-BARCODE','Mavi','M','100.00','','','','0','20','TR','',''];
 const duplicateOptions=await ops.previewImport({csv:csvDocument(IMPORT_COLUMNS,[row,[...row.slice(0,4),'OTHER-SKU','OTHER-BARCODE',...row.slice(6)]])},actor);assert.equal(duplicateOptions.valid,false);assert.ok(duplicateOptions.errors.some(error=>error.row===3&&error.column==='options'));
 const duplicateSku=await ops.previewImport({csv:csvDocument(IMPORT_COLUMNS,[[...row.slice(0,4),' '+existing.sku+' ',...row.slice(5)]])},actor);assert.equal(duplicateSku.valid,false);assert.ok(duplicateSku.errors.some(error=>error.row===2&&error.column==='sku'));
 const duplicateModel=await ops.previewImport({csv:csvDocument(IMPORT_COLUMNS,[[' '+model+' ',...row.slice(1)]])},actor);assert.equal(duplicateModel.valid,false);assert.ok(duplicateModel.errors.some(error=>error.row===2&&error.column==='modelCode'));assert.equal((await db.query('SELECT count(*)::int AS n FROM products')).rows[0].n,1);
}));
test('export distinguishes selected and all, keeps known data and escapes formulas in CSV error downloads',{skip:!enabled},async()=>isolated(async(db,ops)=>{
 const actor=await user(db),first=await variant(db),second=await variant(db);await db.query('UPDATE products SET name=$2 WHERE id=$1',[first.product,'=SUM(1,2)']);
 const selected=await ops.exportCsv({mode:'selected',ids:[first.id]},actor),all=await ops.exportCsv({mode:'all'},actor);assert.equal(selected.rows,1);assert.equal(all.rows,2);assert.ok(selected.csv.includes('"\'=SUM(1,2)"'));assert.ok(selected.csv.includes(first.barcode));assert.ok(!selected.csv.includes(second.barcode));
 await assert.rejects(()=>ops.exportCsv({mode:'selected',ids:[]},actor));const errors=ops.exportErrors({errors:[{row:2,column:'sku',message:'=HYPERLINK("https://example.invalid")'}]});assert.ok(errors.csv.includes('"\'=HYPERLINK'));
 assert.ok(parseCsv(ops.template().csv).errors.length===0);
}));

test('reorder suggestions are read-only, use recent sales outflow and round up to whole packages',{skip:!enabled},async()=>isolated(async(db,ops)=>{
 const admin=await user(db),target=await variant(db,10),idle=await variant(db,50);
 await ops.updateDetails(target.id,{...metadataBody(),supplier:'Synthetic Supplier',unitCostCents:250},admin,randomUUID());
 await sale(db,admin,target.id,6);
 await db.query("INSERT INTO inventory_movements(id,variant_id,kind,delta,balance_after,reference,reason,actor_id,created_at) VALUES($1,$2,'website_sale',-1,4,$3,'Synthetic old sale',$4,now()-interval '90 days')",[randomUUID(),target.id,randomUUID(),admin.id]);
 const before=await counts(db);
 const plan=await ops.reorder({coverDays:'30',lookbackDays:'30'},admin);
 assert.deepEqual(await counts(db),before,'reorder suggestions write nothing');
 const group=plan.suppliers.find(s=>s.supplier==='Synthetic Supplier');assert.ok(group);
 const line=group.lines.find(l=>l.variantId===target.id);assert.ok(line);
 assert.equal(line.soldUnits,6,'only sales inside the lookback window count');
 assert.equal(line.available,4);assert.equal(line.targetQuantity,5+6);assert.equal(line.shortfall,7);assert.equal(line.suggestedQuantity,12);assert.equal(line.packages,2);assert.equal(line.estimatedCostCents,3000);
 assert.equal(plan.suppliers.some(s=>s.lines.some(l=>l.variantId===idle.id)),false,'well stocked variants are not suggested');
 await assert.rejects(()=>ops.reorder({coverDays:'0'},admin));await assert.rejects(()=>ops.reorder({unknown:'1'},admin));
}));

test('stock valuation is read-only and values physical stock at the stored unit cost',{skip:!enabled},async()=>isolated(async(db,ops)=>{
 const admin=await user(db),costed=await variant(db,8),uncosted=await variant(db,3);
 await ops.updateDetails(costed.id,{...metadataBody(),supplier:'Synthetic Supplier',unitCostCents:125},admin,randomUUID());
 const before=await counts(db);
 const result=await ops.valuation(admin);
 assert.deepEqual(await counts(db),before,'valuation writes nothing');
 const line=result.lines.find(l=>l.variantId===costed.id);assert.ok(line);assert.equal(line.valueCents,1000);assert.equal(line.balance,8);
 const missing=result.lines.find(l=>l.variantId===uncosted.id);assert.ok(missing);assert.equal(missing.valueCents,null);
 assert.equal(result.totals.valueCents,1000);assert.equal(result.totals.uncostedUnits,3);assert.equal(result.totals.units,11);
 assert.equal(result.suppliers.find(s=>s.supplier==='Synthetic Supplier')?.valueCents,1000);
 assert.equal(result.truncated,false);
}));

test('supplier master data: create links matching text, picker and text both link, rename propagates, in-use cannot be deleted',{skip:!enabled},async()=>isolated(async(db,ops)=>{
 const suppliers=new SuppliersService(db),admin=await user(db),a=await variant(db,8),b=await variant(db,2),c3=await variant(db,5);
 await ops.updateDetails(a.id,{...metadataBody(),supplier:'Delta Fabrics',unitCostCents:100},admin,randomUUID());
 assert.equal((await lookup(ops,admin,a.id)).details.supplierId,null,'no supplier record yet');
 const created=(await suppliers.create({name:'Delta Fabrics',note:'Synthetic supplier'},admin)).supplier;
 assert.equal(created.variants,1,'existing text is linked on create');assert.equal(created.version,1);
 assert.equal((await lookup(ops,admin,a.id)).details.supplierId,created.id);
 await assert.rejects(()=>suppliers.create({name:' delta FABRICS '},admin),ConflictException);
 await assert.rejects(()=>suppliers.create({name:''},admin));
 await assert.rejects(()=>suppliers.create({name:'Bad\tname'},admin));
 await assert.rejects(()=>suppliers.create({name:'X',extra:1},admin));
 const viaPicker=(await ops.updateDetails(b.id,{...metadataBody(),supplier:'',supplierId:created.id,unitCostCents:50},admin,randomUUID())).item as {details:{supplier:string;supplierId:string|null}};
 assert.equal(viaPicker.details.supplier,'Delta Fabrics');assert.equal(viaPicker.details.supplierId,created.id);
 await assert.rejects(()=>ops.updateDetails(c3.id,{...metadataBody(),supplier:'Another name',supplierId:created.id},admin,randomUUID()),BadRequestException);
 await assert.rejects(()=>ops.updateDetails(c3.id,{...metadataBody(),supplier:'',supplierId:randomUUID()},admin,randomUUID()),BadRequestException);
 await ops.updateDetails(c3.id,{...metadataBody(),supplier:'  DELTA fabrics '},admin,randomUUID());
 assert.equal((await lookup(ops,admin,c3.id)).details.supplierId,created.id,'plain text still links (compatibility)');
 const valuation=await ops.valuation(admin),group=valuation.suppliers.find(g=>g.supplierId===created.id);
 assert.ok(group);assert.equal(group.supplier,'Delta Fabrics');assert.equal(group.variants,3);assert.equal(group.valueCents,900);assert.equal(group.uncostedUnits,5);
 assert.equal(valuation.suppliers.filter(g=>g.supplier?.toLowerCase()==='delta fabrics').length,1,'one group despite different spellings');
 const renamed=await suppliers.update(created.id,{version:1,name:'Delta Textiles'},admin);
 assert.equal(renamed.renamedVariants,3);assert.equal(renamed.supplier.version,2);assert.equal(renamed.supplier.variants,3);
 const after=await lookup(ops,admin,a.id);assert.equal(after.details.supplier,'Delta Textiles');assert.equal(after.details.supplierId,created.id);assert.equal(after.details.version,2);
 await assert.rejects(()=>suppliers.update(created.id,{version:1,note:'stale'},admin),ConflictException);
 const exported=await ops.exportCsv({mode:'selected',ids:[a.id]},admin);assert.match(exported.csv,/Delta Textiles/);
 await assert.rejects(()=>suppliers.remove(created.id,{version:2},admin),ConflictException);
 await suppliers.update(created.id,{version:2,active:false},admin);
 assert.equal((await suppliers.list({},admin)).suppliers.some(s=>s.id===created.id),false);
 assert.equal((await suppliers.list({includeInactive:'true'},admin)).suppliers.find(s=>s.id===created.id)?.active,false);
 const other=await variant(db,1);
 await assert.rejects(()=>ops.updateDetails(other.id,{...metadataBody(),supplier:'',supplierId:created.id},admin,randomUUID()),BadRequestException,'inactive supplier cannot be newly assigned');
 const unused=(await suppliers.create({name:'Unused Supplier'},admin)).supplier;
 assert.deepEqual(await suppliers.remove(unused.id,{version:1},admin),{deleted:true,id:unused.id});
 assert.equal((await db.query("SELECT count(*)::int AS n FROM audit_logs WHERE action LIKE 'inventory.supplier.%'")).rows[0].n,5);
 const viewer=await user(db,'operator',{'catalog.edit':false});
 await assert.rejects(()=>suppliers.create({name:'Not allowed'},viewer),ForbiddenException);
 assert.ok(Array.isArray((await suppliers.list({},viewer)).suppliers));
}));
