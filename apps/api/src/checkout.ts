import { Injectable, Inject, BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Db, hash, idempotent, canonicalUuid } from './db.js';
import { available, lockBalance, movement, issue, openShortfall, recordShortfall, type Balance } from './inventory.js';
import { settings } from './config.js';
import { equalSecret } from './auth.js';
import { readCheckoutSnapshot } from './checkout-read-adapter.js';
const basketSchema=z.object({items:z.array(z.object({variantId:z.string().uuid().transform(canonicalUuid),quantity:z.number().int().min(1).max(99)}).strict()).min(1).max(30)}).strict();
function saleDto(r:Record<string,unknown>){return {id:r.id,status:r.status,totalCents:r.total_cents,expiresAt:r.expires_at,paymentMode:'test'};}
@Injectable()
export class CheckoutService {
 constructor(@Inject(Db)private readonly db:Db){}
 async create(raw:unknown,key:string|undefined){
  if(settings.closedPreview)throw new ServiceUnavailableException('Kapalı önizlemede satış ve rezervasyon oluşturulamaz.');
  if(settings.production||settings.paymentMode!=='test')throw new ServiceUnavailableException('Canlı ödeme sağlayıcısı henüz bağlı değil.');
  const i=basketSchema.parse(raw);const merged=new Map<string,number>();for(const x of i.items)merged.set(x.variantId,(merged.get(x.variantId)??0)+x.quantity);if([...merged.values()].some(x=>x>99))throw new BadRequestException('Varyant başına en fazla 99 adet.');
  const items=[...merged].sort(([a],[b])=>a.localeCompare(b)).map(([variantId,quantity])=>({variantId,quantity}));
  return this.db.tx(c=>idempotent(c,'checkout',key,items,async()=>{
   if((await c.query("SELECT value FROM system_state WHERE key='recovery_mode'")).rows[0]?.value)throw new ServiceUnavailableException('Kurtarma sırasında yeni satış kapalı.');
   const rows=(await c.query('SELECT b.*,v.product_id,v.price_cents,p.website_published,p.status AS product_status FROM inventory_balances b JOIN variants v ON v.id=b.variant_id JOIN products p ON p.id=v.product_id WHERE b.variant_id=ANY($1::uuid[]) ORDER BY v.id FOR UPDATE OF b FOR SHARE OF p,v',[items.map(x=>x.variantId)])).rows;
   if(rows.length!==items.length)throw new BadRequestException('Sepette bulunamayan ürün var.');
   let total=0;for(const item of items){const b=rows.find(x=>x.variant_id===item.variantId)!;if(!b.website_published||b.product_status!=='active'||available(b)<item.quantity)throw new ConflictException('Seçilen varyant için yeterli kullanılabilir stok yok.');total+=b.price_cents*item.quantity;}
   if(!Number.isSafeInteger(total)||total>2000000000)throw new BadRequestException('Sepet tutarı desteklenen sınırı aşıyor.');
   const id=randomUUID(),token=randomBytes(32).toString('hex'),expiresAt=new Date(Date.now()+15*60*1000);
   await c.query("INSERT INTO sales(id,channel,token_hash,status,total_cents,expires_at) VALUES($1,'website',$2,'pending',$3,$4)",[id,hash(token),total,expiresAt]);
   for(const item of items){const b=rows.find(x=>x.variant_id===item.variantId)!;await c.query('INSERT INTO sale_lines(id,sale_id,variant_id,quantity,unit_price_cents) VALUES($1,$2,$3,$4,$5)',[randomUUID(),id,item.variantId,item.quantity,b.price_cents]);await c.query("INSERT INTO inventory_reservations(id,sale_id,variant_id,quantity,status,expires_at) VALUES($1,$2,$3,$4,'active',$5)",[randomUUID(),id,item.variantId,item.quantity,expiresAt]);await movement(c,b,'web_reserve',0,id,'Web test ödemesi için geçici rezervasyon',null,item.quantity);}
   return {id,token,totalCents:total,status:'pending',expiresAt:expiresAt.toISOString(),paymentMode:'test'};
  }));
 }
  async get(rawId:unknown,token:unknown){
   if(settings.closedPreview)throw new ServiceUnavailableException('Kapalı önizlemede checkout kapalı.');
   return readCheckoutSnapshot(this.db,{hash,equalSecret},rawId,token);
  }
  async complete(id:string,raw:unknown,key:string|undefined){
   if(settings.closedPreview)throw new ServiceUnavailableException('Kapalı önizlemede ödeme sonuçlandırılamaz.');
   id=canonicalUuid(id);
  if(settings.production||settings.paymentMode!=='test')throw new ForbiddenException('Test ödeme üretimde kapalı.');
  const i=z.object({token:z.string().length(64),outcome:z.enum(['success','failure'])}).strict().parse(raw);
  return this.db.tx(c=>idempotent(c,`test-payment:${id}`,key,i,async()=>{
   if((await c.query("SELECT value FROM system_state WHERE key='recovery_mode'")).rows[0]?.value)throw new ServiceUnavailableException('Kurtarma sırasında ödeme sonuçlandırma kapalı.');
   const sale=(await c.query("SELECT * FROM sales WHERE id=$1 AND channel='website' FOR UPDATE",[id])).rows[0];
   if(!sale||!equalSecret(hash(i.token),sale.token_hash))throw new NotFoundException('Ödeme kaydı bulunamadı.');
   if(['paid','needs_review'].includes(sale.status)){if(i.outcome!=='success')throw new ConflictException('Tamamlanmış ödeme değiştirilemez.');return saleDto(sale);}
   if(sale.status==='failed'){if(i.outcome!=='failure')throw new ConflictException('Başarısız olarak kesinleşmiş ödeme değiştirilemez.');return saleDto(sale);}
   const lines=(await c.query('SELECT l.*,r.status AS reservation_status FROM sale_lines l JOIN inventory_reservations r ON r.sale_id=l.sale_id AND r.variant_id=l.variant_id WHERE l.sale_id=$1 ORDER BY l.variant_id',[id])).rows;
   // A movement now retains the website revision lock until commit. Acquire
   // every balance first, so a concurrent single-variant writer cannot hold a
   // later balance while waiting for that revision lock.
   await c.query('SELECT variant_id FROM inventory_balances WHERE variant_id=ANY($1::uuid[]) ORDER BY variant_id FOR UPDATE',[[...new Set(lines.map(line=>line.variant_id))].sort()]);
   let review=false;
   for(const line of lines){const b=await lockBalance(c,line.variant_id);const held=line.reservation_status==='active';const q=line.quantity;
    if(i.outcome==='success'){
     const capacity=held?Math.max(0,b.balance-(b.reserved-q)-b.allocated-b.safety):available(b);
     if(b.suspended||capacity<q){review=true;await issue(c,line.variant_id,id,'paid_stock_shortfall','Başarılı test ödemesi sırasında stok açığı. Satış kaydı korundu.');}
     // INV-002: debit only physical stock; a late payment beyond it is an open shortfall.
     const debit=Math.min(q,Math.max(0,b.balance)),missing=q-debit;
     await movement(c,b,'website_sale',-debit,id,held?'Doğrulanmış test ödeme — tahsilat yok':'Geç test ödeme — tahsilat yok',null,held?-q:0);
     if(missing>0){review=true;const open=await openShortfall(c,line.variant_id,id,'paid_stock_shortfall');await recordShortfall(c,line.variant_id,id,'paid_stock_shortfall',open+missing,'Başarılı test ödemesi sırasında fiziksel stok yetersiz; bakiye eksiye düşürülmedi, eksik miktar açık stok açığı olarak incelemede.');}
     await c.query('UPDATE sale_lines SET applied_quantity=quantity WHERE id=$1',[line.id]);
    }else if(held)await movement(c,b,'web_release',0,id,'Test ödeme başarısız; rezervasyon çözüldü',null,-q);
    await c.query('UPDATE inventory_reservations SET status=$2 WHERE sale_id=$1 AND variant_id=$3',[id,i.outcome==='success'?'consumed':'released',line.variant_id]);
   }
   const status=i.outcome==='failure'?'failed':review?'needs_review':'paid';await c.query('UPDATE sales SET status=$2,updated_at=now() WHERE id=$1',[id,status]);return {...saleDto(sale),status};
  }));
 }
 async expireTestReservations(){
  if(settings.closedPreview||settings.production||settings.paymentMode!=='test')return 0;
  return this.db.tx(async c=>{if((await c.query("SELECT value FROM system_state WHERE key='recovery_mode'")).rows[0]?.value)return 0;const sales=(await c.query("SELECT * FROM sales WHERE channel='website' AND status='pending' AND expires_at<now() ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED")).rows;
   // Prelock the full selected expiry batch, including reservations belonging
   // to later sales, before its first movement/outbox event is written.
   const reservations=(await c.query("SELECT variant_id FROM inventory_reservations WHERE sale_id=ANY($1::uuid[]) AND status='active' ORDER BY variant_id",[sales.map(sale=>sale.id)])).rows;
   await c.query('SELECT variant_id FROM inventory_balances WHERE variant_id=ANY($1::uuid[]) ORDER BY variant_id FOR UPDATE',[[...new Set(reservations.map(reservation=>reservation.variant_id))].sort()]);
   for(const sale of sales){const rs=(await c.query("SELECT * FROM inventory_reservations WHERE sale_id=$1 AND status='active' ORDER BY variant_id",[sale.id])).rows;for(const r of rs){const b=await lockBalance(c,r.variant_id);await movement(c,b,'web_expire',0,sale.id,'Yerel test rezervasyonunun süresi doldu',null,-r.quantity);await c.query("UPDATE inventory_reservations SET status='released' WHERE id=$1",[r.id]);}await c.query("UPDATE sales SET status='expired',updated_at=now() WHERE id=$1",[sale.id]);}return sales.length;
  });
 }
}
