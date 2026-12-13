import {BadRequestException,ConflictException,ForbiddenException,Inject,Injectable,NotFoundException} from '@nestjs/common';
import {z} from 'zod';
import {Db,audit,canonicalUuid,hash,idempotent,type Tx} from './db.js';
import type {Actor} from './auth.js';
const uuid=z.string().uuid().transform(canonicalUuid),max=2_147_483_647;
const date=z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/).refine(value=>{const parsed=new Date(value+'T00:00:00.000Z');return Number(value.slice(0,4))>0&&Number.isFinite(parsed.getTime())&&parsed.toISOString().slice(0,10)===value;},'Geçerli bir takvim tarihi gerekli.');
const fields=z.object({invoiceNumber:z.string().trim().min(1).max(80).nullable(),invoiceDate:date.nullable(),shippingState:z.enum(['not_prepared','prepared','shipped','delivered']),carrier:z.string().trim().min(1).max(80).nullable(),trackingNumber:z.string().trim().min(1).max(120).nullable(),shippedDate:date.nullable()}).strict();
const valid=(v:z.infer<typeof fields>)=>(v.invoiceNumber===null)===(v.invoiceDate===null)&&(!['shipped','delivered'].includes(v.shippingState)||!!(v.carrier&&v.trackingNumber&&v.shippedDate));
export const saleOperationsInput=fields.extend({version:z.number().int().min(0).max(max-1),reason:z.string().trim().min(3).max(500)}).strict().refine(valid,'Fatura numarası ve tarihi birlikte; gönderilen kargo için firma, takip numarası ve tarih gerekli.');
const snapshot=fields.extend({saleId:uuid,version:z.number().int().min(0).max(max),updatedAt:z.string().datetime().nullable()}).strict().refine(valid);
const names=['invoiceNumber','invoiceDate','shippingState','carrier','trackingNumber','shippedDate'] as const;
type Snapshot=z.infer<typeof snapshot>;
const intentOf=(value:z.infer<typeof fields>,reason:string)=>({...Object.fromEntries(names.map(name=>[name,value[name]])),reason});
const canonical=(value:Record<string,unknown>)=>Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)));
export const saleOperationsHash=(value:Record<string,unknown>)=>hash(JSON.stringify(canonical(value)));
const resultSchema=z.object({ok:z.literal(true),actorId:uuid,saleId:uuid,idempotencyKey:uuid,requestHash:z.string().regex(/^[a-f0-9]{64}$/),reason:z.string().min(3).max(500),changed:z.boolean(),before:snapshot,after:snapshot,providerContacted:z.literal(false),stockChanged:z.literal(false)}).strict().refine(r=>r.saleId===r.before.saleId&&r.saleId===r.after.saleId&&r.after.version===r.before.version+(r.changed?1:0)&&r.changed===names.some(name=>r.before[name]!==r.after[name])&&r.requestHash===saleOperationsHash(intentOf(r.after,r.reason)));
const projection="sale_id,invoice_number,to_char(invoice_date,'YYYY-MM-DD') AS invoice_date,shipping_state,carrier,tracking_number,to_char(shipped_date,'YYYY-MM-DD') AS shipped_date,version,updated_at";
function dto(saleId:string,row?:Record<string,unknown>):Snapshot{return snapshot.parse(row?{saleId,invoiceNumber:row.invoice_number,invoiceDate:row.invoice_date,shippingState:row.shipping_state,carrier:row.carrier,trackingNumber:row.tracking_number,shippedDate:row.shipped_date,version:row.version,updatedAt:new Date(row.updated_at as string).toISOString()}:{saleId,invoiceNumber:null,invoiceDate:null,shippingState:'not_prepared',carrier:null,trackingNumber:null,shippedDate:null,version:0,updatedAt:null});}
function key(value:unknown){const parsed=uuid.safeParse(value);if(!parsed.success)throw new BadRequestException('Geçerli işlem kimliği gerekli.');return parsed.data;}
const scope=(actor:string,sale:string)=>`sale-operations:${actor}:${sale}`;
async function admin(c:Tx,actorId:string,lock=false){const user=(await c.query('SELECT role,active FROM users WHERE id=$1'+(lock?' FOR SHARE':''),[actorId])).rows[0];if(!user?.active||user.role!=='admin')throw new ForbiddenException('Manuel fatura ve kargo kaydı için güncel yönetici yetkisi gerekli.');}
@Injectable()
export class SaleOperationsService{
 constructor(@Inject(Db)private readonly db:Db){}
 async get(rawId:unknown){const saleId=uuid.parse(rawId);return this.db.tx(async c=>{await c.query('SET TRANSACTION READ ONLY');if(!(await c.query('SELECT 1 FROM sales WHERE id=$1',[saleId])).rowCount)throw new NotFoundException('Satış bulunamadı.');return dto(saleId,(await c.query('SELECT '+projection+' FROM sale_operations WHERE sale_id=$1',[saleId])).rows[0]);});}
 async update(rawId:unknown,raw:unknown,actor:Actor,rawKey:unknown){
  const saleId=uuid.parse(rawId),actorId=uuid.parse(actor.id),operationKey=key(rawKey),input=saleOperationsInput.parse(raw),intent=intentOf(input,input.reason),requestHash=saleOperationsHash(intent);
  return this.db.tx(async c=>{
   await admin(c,actorId,true);
   const stored=await idempotent(c,scope(actorId,saleId),operationKey,intent,async()=>{
    if(!(await c.query('SELECT 1 FROM sales WHERE id=$1 FOR UPDATE',[saleId])).rowCount)throw new NotFoundException('Satış bulunamadı.');
    const before=dto(saleId,(await c.query('SELECT '+projection+' FROM sale_operations WHERE sale_id=$1 FOR UPDATE',[saleId])).rows[0]);
    if(before.version!==input.version)throw new ConflictException({code:'SALE_OPERATIONS_CHANGED',message:'Manuel kayıt değişti. Güncel kaydı inceleyip aynı isteği yeniden değerlendirin.'});
    const changed=names.some(name=>before[name]!==input[name]);let after=before;
    if(changed){
     if(before.version>=max)throw new ConflictException('Manuel kayıt sürüm sınırına ulaştı.');
     const row=(await c.query('INSERT INTO sale_operations(sale_id,invoice_number,invoice_date,shipping_state,carrier,tracking_number,shipped_date,version,updated_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(sale_id) DO UPDATE SET invoice_number=EXCLUDED.invoice_number,invoice_date=EXCLUDED.invoice_date,shipping_state=EXCLUDED.shipping_state,carrier=EXCLUDED.carrier,tracking_number=EXCLUDED.tracking_number,shipped_date=EXCLUDED.shipped_date,version=EXCLUDED.version,updated_by=EXCLUDED.updated_by,updated_at=now() RETURNING '+projection,[saleId,input.invoiceNumber,input.invoiceDate,input.shippingState,input.carrier,input.trackingNumber,input.shippedDate,before.version+1,actorId])).rows[0];
     after=dto(saleId,row);await audit(c,actorId,'sales.manual-operations',saleId,{before,after,reason:input.reason});
    }
    return {ok:true as const,actorId,saleId,idempotencyKey:operationKey,requestHash,reason:input.reason,changed,before,after,providerContacted:false as const,stockChanged:false as const};
   });
   const result=resultSchema.safeParse(stored);if(!result.success||result.data.actorId!==actorId||result.data.saleId!==saleId||result.data.idempotencyKey!==operationKey||result.data.requestHash!==requestHash)throw new ConflictException('Manuel işlem makbuzu doğrulanamadı; işlem kimliğini koruyun.');return result.data;
  });
 }
 async attempt(rawId:unknown,actor:Actor,rawKey:unknown){
  const saleId=uuid.parse(rawId),actorId=uuid.parse(actor.id),operationKey=key(rawKey);
  return this.db.tx(async c=>{await c.query('SET TRANSACTION READ ONLY');await admin(c,actorId);await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`${scope(actorId,saleId)}:${operationKey}`]);const row=(await c.query('SELECT request_hash,CASE WHEN octet_length(response::text)<=16384 THEN response ELSE NULL END AS response FROM idempotency_records WHERE scope=$1 AND key=$2',[scope(actorId,saleId),operationKey])).rows[0];
   if(!row)return {state:'unconfirmed' as const,actorId,saleId,idempotencyKey:operationKey};const result=resultSchema.safeParse(row.response);if(!result.success||result.data.actorId!==actorId||result.data.saleId!==saleId||result.data.idempotencyKey!==operationKey||result.data.requestHash!==row.request_hash)throw new ConflictException('Manuel işlem makbuzu doğrulanamadı; işlem kimliğini koruyun.');return {state:'committed' as const,actorId,saleId,idempotencyKey:operationKey,result:result.data};
  });
 }
}
