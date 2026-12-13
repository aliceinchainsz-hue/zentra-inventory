import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Db } from '../src/db.js';
import { CatalogService } from '../src/catalog.js';
import { CheckoutService } from '../src/checkout.js';
import { InventoryService, issue, lockBalance } from '../src/inventory.js';
import type { Actor } from '../src/auth.js';
import { settings } from '../src/config.js';
const enabled=process.env.ZENTRA_INTEGRATION_TEST==='true';
const db=new Db(),catalog=new CatalogService(db),stock=new InventoryService(db),checkout=new CheckoutService(db);
const actor:Actor={id:randomUUID(),email:`integration-${randomUUID()}@example.invalid`,name:'Integration test',role:'admin'};
before(async()=>{if(enabled){assert.match(new URL(settings.databaseUrl).pathname,/^\/zentra_test_/,'Tests require isolated test database');await db.query('INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,$3,$4,$5)',[actor.id,actor.email,actor.name,'not-a-login-hash','admin']);}});
after(async()=>db.onModuleDestroy());
async function fixture(quantities:number[]){const suffix=randomUUID().slice(0,8);const p=await catalog.create({name:`TEST · Şehir Elbisesi ${suffix}`,brand:'ZENTRA',category:'Elbise',modelCode:`TEST-${suffix}`,images:['/images/velvet-emerald.jpg'],variants:quantities.map((q,index)=>({sku:`TEST-${suffix}-${index}`,barcode:`000${suffix}${index}`,options:{Beden:String(36+index*2)},priceCents:199990,initialStock:q}))},actor,randomUUID());await catalog.publish(p.id as string,{channel:'website',publish:true},actor,randomUUID());return p as {id:string;variants:Array<{id:string;barcode:string;version:number;balance:number;reserved:number;available:number;allocated:number}>};}
async function balance(id:string){return (await db.query('SELECT * FROM inventory_balances WHERE variant_id=$1',[id])).rows[0];}
test('40 concurrent buyers cannot reserve the same last unit',{skip:!enabled},async()=>{
 const p=await fixture([1]),id=p.variants[0].id;
 const results=await Promise.allSettled(Array.from({length:40},()=>checkout.create({items:[{variantId:id,quantity:1}]},randomUUID())));
 assert.equal(results.filter(x=>x.status==='fulfilled').length,1);assert.equal((await balance(id)).reserved,1);assert.equal((await balance(id)).balance,1);
});
test('multi-line reservation is atomic and prices come from database',{skip:!enabled},async()=>{
 const p=await fixture([5,0]);await assert.rejects(()=>checkout.create({items:p.variants.map(v=>({variantId:v.id,quantity:1}))},randomUUID()));
 assert.equal((await balance(p.variants[0].id)).reserved,0);
 await assert.rejects(()=>checkout.create({items:[{variantId:p.variants[0].id,quantity:1}],priceCents:1},randomUUID()));
});
test('replayed checkout and payment affect stock exactly once',{skip:!enabled},async()=>{
 const p=await fixture([5]),id=p.variants[0].id,checkoutKey=randomUUID(),body={items:[{variantId:id,quantity:2}]};
 const sales=await Promise.all(Array.from({length:8},()=>checkout.create(body,checkoutKey)));assert.equal(new Set(sales.map(x=>x.id)).size,1);assert.equal((await balance(id)).reserved,2);assert.equal(sales[0].totalCents,399980);
 await assert.rejects(()=>checkout.create({items:[{variantId:id,quantity:3}]},checkoutKey));
 const s=sales[0];await Promise.all(Array.from({length:8},()=>checkout.complete(s.id,{token:s.token,outcome:'success'},randomUUID())));
 assert.equal((await balance(id)).balance,3);assert.equal((await balance(id)).reserved,0);
 assert.equal((await db.query("SELECT count(*)::int n FROM inventory_movements WHERE variant_id=$1 AND kind='website_sale'",[id])).rows[0].n,1);
});
test('failure releases reservation; expiry does not lose a later confirmed obligation',{skip:!enabled},async()=>{
 const p=await fixture([1]),id=p.variants[0].id;const s=await checkout.create({items:[{variantId:id,quantity:1}]},randomUUID());
 await checkout.complete(s.id,{token:s.token,outcome:'failure'},randomUUID());assert.equal((await balance(id)).balance,1);assert.equal((await balance(id)).reserved,0);
 const late=await checkout.create({items:[{variantId:id,quantity:1}]},randomUUID());await db.query("UPDATE sales SET expires_at=now()-interval '1 minute' WHERE id=$1",[late.id]);await checkout.expireTestReservations();
 const current=await checkout.create({items:[{variantId:id,quantity:1}]},randomUUID());await checkout.complete(current.id,{token:current.token,outcome:'success'},randomUUID());
 const result=await checkout.complete(late.id,{token:late.token,outcome:'success'},randomUUID());assert.equal(result.status,'needs_review');assert.equal((await balance(id)).balance,0);assert.equal((await balance(id)).suspended,true);
 // INV-002: the late payment beyond physical stock is an open shortfall, not a negative balance.
 assert.equal((await db.query("SELECT shortfall_quantity-shortfall_settled AS open FROM stock_issues WHERE reference=$1 AND kind='paid_stock_shortfall'",[late.id])).rows[0].open,1);
});
test('allocation isolates web capacity; reduction does not release unverified remote stock',{skip:!enabled},async()=>{
 const p=await fixture([20]),id=p.variants[0].id;await stock.allocate(id,{quantity:8,reason:'Trendyol test tahsisi'},actor,randomUUID());assert.equal((await balance(id)).allocated,8);
 await assert.rejects(()=>checkout.create({items:[{variantId:id,quantity:13}]},randomUUID()));
 const decrease=await stock.allocate(id,{quantity:3,reason:'Tahsis azaltma testi'},actor,randomUUID());assert.equal(decrease.state,'reconciliation_required');assert.equal((await balance(id)).allocated,8);
});
test('local archive preserves channel state; explicit web removal blocks new sales and ledger remains immutable',{skip:!enabled},async()=>{
 const p=await fixture([5]);await catalog.archive(p.id,actor,randomUUID());
 const archived=await catalog.get(p.id);assert.equal(archived.inventoryArchived,true);assert.equal(archived.websitePublished,true);assert.equal(archived.status,'active');
 await catalog.publish(p.id,{channel:'website',publish:false},actor,randomUUID());
 await assert.rejects(()=>checkout.create({items:[{variantId:p.variants[0].id,quantity:1}]},randomUUID()));
 await assert.rejects(()=>db.query('UPDATE inventory_movements SET delta=999 WHERE variant_id=$1',[p.variants[0].id]));await assert.rejects(()=>db.query('DELETE FROM inventory_movements WHERE variant_id=$1',[p.variants[0].id]));
});
test('barcode keeps leading zero and stale edits cannot overwrite newer version',{skip:!enabled},async()=>{
 const p=await fixture([2]);assert.match(p.variants[0].barcode,/^000/);const fresh=await catalog.get(p.id);
 await catalog.edit(p.id,{name:'Updated test name',version:fresh.version},actor,randomUUID());await assert.rejects(()=>catalog.edit(p.id,{name:'Stale name',version:fresh.version},actor,randomUUID()));
 await catalog.price(p.variants[0].id,{priceCents:1050,listPriceCents:1200,version:1},actor,randomUUID());await assert.rejects(()=>catalog.price(p.variants[0].id,{priceCents:900,listPriceCents:1200,version:1},actor,randomUUID()));
});
test('a recurring issue reopens the same record and suspends sales again',{skip:!enabled},async()=>{
 const p=await fixture([5]),id=p.variants[0].id,reference=randomUUID();
 const raise=()=>db.tx(async c=>{await lockBalance(c,id);await issue(c,id,reference,'count_shortfall','Tekrarlayan sayım incelemesi.');});
 await raise();const row=(await db.query('SELECT id FROM stock_issues WHERE reference=$1',[reference])).rows[0];
 await stock.resolveIssue(row.id,{reason:'Sayım doğrulandı ve kapasite yeterli.'},actor);assert.equal((await balance(id)).suspended,false);
 await raise();const rows=(await db.query('SELECT * FROM stock_issues WHERE reference=$1',[reference])).rows;
 assert.equal(rows.length,1);assert.equal(rows[0].id,row.id);assert.equal(rows[0].resolved_at,null);assert.equal((await balance(id)).suspended,true);
});
test('generic issue closure cannot clear unresolved provider lineage',{skip:!enabled},async()=>{
 const p=await fixture([5]),id=p.variants[0].id,reference=randomUUID();
 await db.tx(async c=>{await lockBalance(c,id);await issue(c,id,reference,'package_lineage_review','Paket kimliği belirsiz.');});
 const row=(await db.query('SELECT id FROM stock_issues WHERE reference=$1',[reference])).rows[0];
 await assert.rejects(()=>stock.resolveIssue(row.id,{reason:'Depoda beş adet olduğu sayıldı.'},actor),/uzlaştırması/);
 assert.equal((await balance(id)).suspended,true);assert.equal((await db.query('SELECT resolved_at FROM stock_issues WHERE id=$1',[row.id])).rows[0].resolved_at,null);
});
test('count closure also requires resolved external facts and enough awaiting allocation',{skip:!enabled},async()=>{
 const p=await fixture([5]),id=p.variants[0].id,reference=randomUUID(),saleId=randomUUID(),lineId=randomUUID();
 await db.tx(async c=>{await lockBalance(c,id);await issue(c,id,reference,'count_shortfall','Yerel sayım kontrolü.');
  await c.query("INSERT INTO sales(id,channel,status) VALUES($1,'trendyol','needs_review')",[saleId]);
  await c.query("INSERT INTO external_order_lines(id,sale_id,external_line_id,variant_id,barcode,observed_quantity,status,last_package_id,needs_review) VALUES($1,$2,$3,$4,$5,1,'Awaiting',$6,true)",[lineId,saleId,randomUUID(),id,p.variants[0].barcode,randomUUID()]);
 });
 const row=(await db.query('SELECT id FROM stock_issues WHERE reference=$1',[reference])).rows[0];
 const close=()=>stock.resolveIssue(row.id,{reason:'Yerel kapasite sayılarak doğrulandı.'},actor);
 await assert.rejects(close,/Dış sipariş/);
 await db.query('UPDATE external_order_lines SET needs_review=false,awaiting_quantity=1 WHERE id=$1',[lineId]);await assert.rejects(close,/Dış sipariş/);
 await db.query('UPDATE external_order_lines SET awaiting_quantity=0 WHERE id=$1',[lineId]);await close();
 assert.equal((await balance(id)).suspended,false);
});

test('a multi-variant late payment has independently resolvable issues and never duplicates a debit',{skip:!enabled},async()=>{
 const p=await fixture([1,1]),items=p.variants.map(v=>({variantId:v.id,quantity:1}));
 const late=await checkout.create({items},randomUUID());
 await db.query("UPDATE sales SET expires_at=now()-interval '1 minute' WHERE id=$1",[late.id]);await checkout.expireTestReservations();
 const current=await checkout.create({items},randomUUID());await checkout.complete(current.id,{token:current.token,outcome:'success'},randomUUID());
 assert.equal((await checkout.complete(late.id,{token:late.token,outcome:'success'},randomUUID())).status,'needs_review');
 await checkout.complete(late.id,{token:late.token,outcome:'success'},randomUUID());
 const issues=(await db.query("SELECT * FROM stock_issues WHERE reference=$1 AND kind='paid_stock_shortfall'",[late.id])).rows;
 assert.equal(issues.length,2);assert.equal(new Set(issues.map(x=>x.variant_id)).size,2);
 for(const v of p.variants){assert.equal((await balance(v.id)).balance,0);assert.equal((await balance(v.id)).suspended,true);}
 for(const x of issues)assert.equal(x.shortfall_quantity,1);
 const [first,second]=issues;
 await stock.adjust(first.variant_id,{delta:1,reason:'İlk varyant sayımla uzlaştırıldı.'},actor,randomUUID());
 await assert.rejects(stock.resolveIssue(first.id,{reason:'Açık stok açığı varken kapatma denemesi.'},actor),/SHORTFALL_OPEN|Açık stok açığı/);
 assert.deepEqual(await stock.settleShortfall(first.id,actor),{ok:true,settled:1,open:0});assert.equal((await balance(first.variant_id)).balance,0);
 await stock.resolveIssue(first.id,{reason:'İlk varyantın satış yükümlülüğü ve sayımı doğrulandı.'},actor);
 assert.equal((await balance(first.variant_id)).suspended,false);assert.equal((await balance(second.variant_id)).suspended,true);
 assert.equal((await checkout.get(late.id,late.token)).status,'needs_review');
 await stock.adjust(second.variant_id,{delta:1,reason:'İkinci varyant sayımla uzlaştırıldı.'},actor,randomUUID());
 await stock.settleShortfall(second.id,actor);
 await stock.resolveIssue(second.id,{reason:'İkinci varyantın satış yükümlülüğü ve sayımı doğrulandı.'},actor);
 assert.equal((await balance(second.variant_id)).suspended,false);
 assert.equal((await checkout.get(late.id,late.token)).status,'paid');
 await checkout.complete(late.id,{token:late.token,outcome:'success'},randomUUID());
 assert.equal((await balance(first.variant_id)).balance,0);assert.equal((await balance(second.variant_id)).balance,0);
});
test('variant-less incidents remain idempotent without swallowing a variant incident',{skip:!enabled},async()=>{
 const p=await fixture([3]),reference=randomUUID();
 await db.tx(async c=>{await issue(c,null,reference,'identity_review','Eşleme gerekli.');await issue(c,null,reference,'identity_review','Yeniden doğrulandı.');await issue(c,p.variants[0].id,reference,'identity_review','Varyant ayrı izlenmeli.');});
 assert.equal((await db.query('SELECT count(*)::int AS n FROM stock_issues WHERE reference=$1',[reference])).rows[0].n,2);
});

test('safety increases preserve a live reservation and rejected changes leave no committed intent',{skip:!enabled},async()=>{
 const p=await fixture([2]),id=p.variants[0].id,sale=await checkout.create({items:[{variantId:id,quantity:1}]},randomUUID());
 const before=await balance(id),key=randomUUID();
 const auditBefore=Number((await db.query("SELECT count(*) AS n FROM audit_logs WHERE entity_id=$1 AND action='stock.safety'",[id])).rows[0].n);
 await assert.rejects(()=>stock.safety(id,{quantity:2,reason:'Reserved stock must stay protected'},actor,key),/rezervasyon veya tahsis/);
 assert.deepEqual(await balance(id),before);
 assert.equal(Number((await db.query("SELECT count(*) AS n FROM audit_logs WHERE entity_id=$1 AND action='stock.safety'",[id])).rows[0].n),auditBefore);
 assert.equal(Number((await db.query('SELECT count(*) AS n FROM idempotency_records WHERE scope=$1 AND key=$2',[`safety:${actor.id}:${id}`,key])).rows[0].n),0);
 assert.equal(Number((await db.query('SELECT count(*) AS n FROM sync_jobs WHERE variant_id=$1',[id])).rows[0].n),0);
 await stock.safety(id,{quantity:1,reason:'Use exactly the remaining capacity'},actor,randomUUID());
 assert.equal((await checkout.complete(sale.id,{token:sale.token,outcome:'success'},randomUUID())).status,'paid');
 const after=await balance(id);assert.equal(after.balance,1);assert.equal(after.reserved,0);assert.equal(after.safety,1);assert.equal(after.suspended,false);
 await stock.safety(id,{quantity:0,reason:'Remove optional safety buffer'},actor,randomUUID());assert.equal((await balance(id)).safety,0);
});

test('safety cannot consume channel allocation and reductions can repair an existing shortage without closing issues',{skip:!enabled},async()=>{
 const p=await fixture([5]),id=p.variants[0].id;
 await stock.allocate(id,{quantity:3,reason:'Protect allocated channel capacity'},actor,randomUUID());
 const sale=await checkout.create({items:[{variantId:id,quantity:1}]},randomUUID());
 const before=await balance(id);await assert.rejects(()=>stock.safety(id,{quantity:2,reason:'This would consume committed stock'},actor,randomUUID()));assert.deepEqual(await balance(id),before);
 await stock.safety(id,{quantity:1,reason:'Keep the single uncommitted unit'},actor,randomUUID());
 assert.equal((await checkout.complete(sale.id,{token:sale.token,outcome:'success'},randomUUID())).status,'paid');
 const other=await fixture([10]),otherId=other.variants[0].id;
 await stock.safety(otherId,{quantity:5,reason:'Initial optional safety buffer'},actor,randomUUID());
 await stock.adjust(otherId,{delta:-8,reason:'Physical count reveals fewer units'},actor,randomUUID());
 await stock.safety(otherId,{quantity:4,reason:'Reduce buffer despite remaining gap'},actor,randomUUID());assert.equal((await balance(otherId)).safety,4);
 await stock.safety(otherId,{quantity:0,reason:'Remove buffer to repair capacity'},actor,randomUUID());
 assert.equal((await balance(otherId)).suspended,true);
 assert.equal(Number((await db.query('SELECT count(*) AS n FROM stock_issues WHERE variant_id=$1 AND resolved_at IS NULL',[otherId])).rows[0].n),1);
});

test('concurrent safety increase and checkout cannot claim the same capacity',{skip:!enabled},async()=>{
 for(let n=0;n<6;n++){
  const p=await fixture([2]),id=p.variants[0].id;
  const results=await Promise.allSettled([stock.safety(id,{quantity:2,reason:'Claim both units as safety buffer'},actor,randomUUID()),checkout.create({items:[{variantId:id,quantity:1}]},randomUUID())] as const);
  assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
  const b=await balance(id);assert.equal(b.balance,2);assert.ok(b.reserved+b.allocated+b.safety<=b.balance);assert.equal(b.suspended,false);
  const reservation=results[1];if(reservation.status==='fulfilled')assert.equal((await checkout.complete(reservation.value.id,{token:reservation.value.token,outcome:'success'},randomUUID())).status,'paid');
 }
});

test('case-equivalent UUID basket rows merge before limits and replay the same reservation',{skip:!enabled},async()=>{
 const p=await fixture([120]),id=p.variants[0].id,key=randomUUID().toUpperCase();
 const first=await checkout.create({items:[{variantId:id.toUpperCase(),quantity:2},{variantId:id,quantity:3}]},key);
 const replay=await checkout.create({items:[{variantId:id,quantity:5}]},key);assert.equal(replay.id,first.id);assert.equal((await balance(id)).reserved,5);
 assert.equal(Number((await db.query('SELECT count(*) AS n FROM inventory_reservations WHERE sale_id=$1',[first.id])).rows[0].n),1);
 assert.equal(Number((await db.query('SELECT count(*) AS n FROM sale_lines WHERE sale_id=$1',[first.id])).rows[0].n),1);
 const before=await balance(id);await assert.rejects(()=>checkout.create({items:[{variantId:id.toUpperCase(),quantity:60},{variantId:id,quantity:40}]},randomUUID()),/99/);assert.deepEqual(await balance(id),before);
 assert.equal((await checkout.complete(first.id.toUpperCase(),{token:first.token,outcome:'failure'},randomUUID())).status,'failed');
});

test('case-equivalent service IDs replay earlier safety and publication without replacing newer state',{skip:!enabled},async()=>{
 const p=await fixture([10]),id=p.variants[0].id,key=randomUUID(),body={quantity:2,reason:'Original safety setting'};
 await stock.safety(id,body,actor,key);await stock.safety(id,{quantity:3,reason:'Newer safety setting'},actor,randomUUID());
 assert.equal((await stock.safety(id.toUpperCase(),body,{...actor,id:actor.id.toUpperCase()},key)).safety,2);
 assert.equal((await balance(id)).safety,3);
 assert.equal(Number((await db.query("SELECT count(*) AS n FROM audit_logs WHERE entity_id=$1 AND action='stock.safety'",[id])).rows[0].n),2);
 const publishKey=randomUUID(),publishBody={channel:'website',publish:true};
 await catalog.publish(p.id,publishBody,actor,publishKey);await catalog.publish(p.id,{channel:'website',publish:false},actor,randomUUID());
 await catalog.publish(p.id.toUpperCase(),publishBody,{...actor,id:actor.id.toUpperCase()},publishKey);assert.equal((await catalog.get(p.id)).websitePublished,false);
 const archiveKey=randomUUID();await catalog.archive(p.id,actor,archiveKey);const archived=await catalog.get(p.id);
 await catalog.archive(p.id.toUpperCase(),{...actor,id:actor.id.toUpperCase()},archiveKey);assert.equal((await catalog.get(p.id)).version,archived.version);
});

test('case-equivalent adjustment and allocation service scopes do not repeat ledger effects',{skip:!enabled},async()=>{
 const p=await fixture([10]),id=p.variants[0].id,adjustKey=randomUUID(),adjustBody={delta:2,reason:'One physical stock increase'};
 await stock.adjust(id,adjustBody,actor,adjustKey);await stock.adjust(id.toUpperCase(),adjustBody,actor,adjustKey);assert.equal((await balance(id)).balance,12);
 assert.equal(Number((await db.query("SELECT count(*) AS n FROM inventory_movements WHERE variant_id=$1 AND kind='adjustment'",[id])).rows[0].n),1);
 const allocateKey=randomUUID(),allocateBody={quantity:4,reason:'Original channel allocation'};
 await stock.allocate(id,allocateBody,actor,allocateKey);await stock.allocate(id,{quantity:5,reason:'Newer channel allocation'},actor,randomUUID());
 await stock.allocate(id.toUpperCase(),allocateBody,actor,allocateKey);assert.equal((await balance(id)).allocated,5);
 assert.equal(Number((await db.query('SELECT count(*) AS n FROM idempotency_records WHERE scope=$1',[`allocate:${actor.id}:${id}`])).rows[0].n),2);
});
