import {BadRequestException,ConflictException,ForbiddenException,Inject,Injectable,NotFoundException} from '@nestjs/common';
import {z} from 'zod';
import {Db,canonicalUuid,type Tx} from './db.js';
import type {Actor} from './auth.js';
import {settings} from './config.js';
import {csvDocument} from './inventory-operations-input.js';
import {encodeInventoryWorkbook} from './inventory-xlsx.js';
import {managedChannelMode} from './managed-channel-policy.js';

export const FAILURE_STATUSES=['FAILED','PARTIAL_FAILED','BLOCKED','UNKNOWN','MANUAL_REVIEW','SAFETY_STOPPED'] as const;
export type FailureStatus=typeof FAILURE_STATUSES[number];
export const FAILURE_DATABASE_STATUSES=['failed','partial_failed','partial','partially_failed','blocked','unknown','manual_review','safety_stopped'];
export const MAX_FAILURE_REPORT_ROWS=10000;
export const failureSelectionSchema=z.discriminatedUnion('mode',[
 z.object({mode:z.literal('selected'),jobIds:z.array(z.string().uuid().transform(canonicalUuid)).min(1).max(300)}).strict().superRefine((value,ctx)=>{if(new Set(value.jobIds).size!==value.jobIds.length)ctx.addIssue({code:'custom',path:['jobIds'],message:'Aynı iş iki kez seçilemez.'});}),
 z.object({mode:z.literal('all-failed')}).strict(),
]);
export const failureExportInput=z.object({selection:failureSelectionSchema,format:z.enum(['csv','xlsx'])}).strict();
export type FailureSelection=z.infer<typeof failureSelectionSchema>;
const statusDetails:Record<FailureStatus,{classification:string;label:string;safeError:string}>={
 FAILED:{classification:'failure_recorded',label:'Hata kaydedildi',safeError:'İş hata durumunda. Güvenli ayrıntı doğrulanamadı; özgün kuyruk kaydını inceleyin.'},
 PARTIAL_FAILED:{classification:'partial_failure_recorded',label:'Kısmi hata kaydedildi',safeError:'İşin bir bölümü başarısız. Bütün ürünlerin başarısız olduğu veya yayında olduğu varsayılmaz.'},
 BLOCKED:{classification:'blocked_not_completed',label:'İşlem engellendi',safeError:'İş ilerlemeye kapalı. Bağlantı, yetki, eşleme ve güvenlik koşulları incelenmeli.'},
 UNKNOWN:{classification:'outcome_unknown',label:'Dış sonuç belirsiz',safeError:'Dış isteğin sonucu kesin değil. Yeni yazma veya kör tekrar yerine sonuç uzlaştırılmalı.'},
 MANUAL_REVIEW:{classification:'human_review_required',label:'İnsan incelemesi gerekli',safeError:'İşin sonucu veya stok etkisi ayrıca incelenmeli; tamamlanmış ya da kesin başarısız sayılmaz.'},
 SAFETY_STOPPED:{classification:'safety_stop',label:'Güvenlik nedeniyle durdu',safeError:'Kanal güvenliği için durduruldu. Asıl hedef tamamlanmış sayılmaz; ayrılan kapasite incelenmeli.'},
};
// Only exact messages written by local source are admitted. A provider may echo
// credentials/customer input in arbitrary text, so raw last_error never leaves SQL.
export const SAFE_FAILURE_ERRORS=[
 'Bu ortamda dış kanal yazmaları kapalı.',
 'Entegrasyon firma/hesap bağı doğrulanamadı; dış çağrı yapılmadı.',
 'Dış yazmanın sonucu belirsiz; kör yeniden deneme kapalı. Ayrılmış stok korunuyor.',
 'İstek sırasında çalışan durdu; dış sonuç belirsiz, manuel uzlaştırma gerekli.',
 'İstek kabul edilmedi; geçici sınır giderildikten sonra kontrollü tekrar gerekli.',
 'Kanal eşlemesi doğrulanamadı; zorunlu alan ve sözlükleri kontrol edin.',
 'Kanal bağlantısı, yetki, eşleme veya dış ürün bilgisi kontrol edilmeli.',
 'Gönderilen işin dış sonucu okunamadı; yeniden yazma yapılmadı.',
 'İş güvenle tamamlanamadı; sistem kayıtları yetkili tarafından incelenmeli.',
 'Varyant stok incelemesinde veya kapasite açığı var; kanala stok açılmadı.',
 'Stok hedefi mevcut tahsis ve bekleyen siparişlerle uyuşmuyor; kapasite korundu.',
 'Toplu işlem sonucunun dört saatlik saklama süresi doldu; dış durum uzlaştırılmalı.',
 'Ürün dış kanalda onaylandı. Satış için tahsis/sipariş uzlaştırması ayrıca gerekli; stok otomatik açılmadı.',
 'Kanal miktarı güvenlik için sıfırlandı. Asıl stok hedefi tamamlanmadı; ayrılmış kapasite ve inceleme kaydı korunuyor.',
] as const;
const safeKinds=new Set(['publish','archive','price','content','allocation_increase','allocation_reduce','stock_reconcile','taxonomy_refresh','catalog_snapshot']);
export function failureStatus(value:unknown):FailureStatus|null{if(typeof value!=='string')return null;const normalized=value.toUpperCase();if(['PARTIAL','PARTIALLY_FAILED'].includes(normalized))return 'PARTIAL_FAILED';return FAILURE_STATUSES.includes(normalized as FailureStatus)?normalized as FailureStatus:null;}
export type FailureRow={
 id:string;channel:string;kind:string;status:FailureStatus;classification:string;statusLabel:string;entireJobFailure:boolean;productId:string|null;modelCode:string;productName:string;variantId:string|null;sku:string;barcode:string;catalogIdentity:'known'|'product-level'|'no-catalog-target'|'inconsistent';safeError:string;errorDetailSource:'known_local_message'|'classified_status_only';attempts:number;createdAt:string;updatedAt:string;finishedAt:string|null;nextAttemptAt:string;
};
const uuid=z.string().uuid().transform(canonicalUuid);
function iso(value:unknown,nullable=false){if(value===null&&nullable)return null;const date=value instanceof Date?value:new Date(typeof value==='string'?value:'');if(!Number.isFinite(date.getTime()))throw new BadRequestException('Kuyruk zaman bilgisi doğrulanamadı.');return date.toISOString();}
function reportText(value:unknown){if(value===null||value===undefined)return '';if(typeof value!=='string'||value.length>2000||/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value))throw new BadRequestException('Bir rapor alanı güvenli metin sınırlarını aşıyor. Kaydı inceleyin.');return value;}
export function projectFailureRow(row:Record<string,unknown>):FailureRow{
 const status=failureStatus(row.status);if(!status)throw new ConflictException('Seçilen bir iş artık sorunlu rapor durumunda değil. Kuyruğu yeniden okuyun.');
 const id=uuid.parse(row.id),productId=row.product_id===null?null:uuid.parse(row.product_id),variantId=row.variant_id===null?null:uuid.parse(row.variant_id);
 const mismatch=row.identity_mismatch===true,details=statusDetails[status],safeError=typeof row.safe_error==='string'&&(SAFE_FAILURE_ERRORS as readonly string[]).includes(row.safe_error)?row.safe_error:details.safeError;
 if(!Number.isInteger(row.attempts)||Number(row.attempts)<0)throw new BadRequestException('İş deneme sayısı doğrulanamadı.');
 return {id,channel:row.channel==='trendyol'||row.channel==='website'?row.channel:'unknown_channel',kind:typeof row.kind==='string'&&(safeKinds.has(row.kind)||row.kind==='managed_product'&&row.managed_origin===true)?row.kind:'unknown_operation',status,classification:details.classification,statusLabel:details.label,entireJobFailure:status==='FAILED',productId,modelCode:reportText(row.model_code),productName:reportText(row.product_name),variantId,sku:mismatch?'':reportText(row.sku),barcode:mismatch?'':reportText(row.barcode),catalogIdentity:mismatch?'inconsistent':variantId?'known':productId?'product-level':'no-catalog-target',safeError,errorDetailSource:safeError===row.safe_error?'known_local_message':'classified_status_only',attempts:Number(row.attempts),createdAt:iso(row.created_at)!,updatedAt:iso(row.updated_at)!,finishedAt:iso(row.finished_at,true),nextAttemptAt:iso(row.next_attempt_at)!};
}
const legacyProjection=`SELECT j.id,j.channel,j.kind,j.status,coalesce(j.product_id,v.product_id) AS product_id,j.variant_id,j.attempts,j.created_at,j.updated_at,j.finished_at,j.next_attempt_at,
 CASE WHEN j.last_error=ANY($2::text[]) THEN j.last_error ELSE NULL END AS safe_error,
 p.model_code,p.name AS product_name,v.sku,v.barcode,
 (j.product_id IS NOT NULL AND v.product_id IS NOT NULL AND j.product_id<>v.product_id) AS identity_mismatch
 FROM sync_jobs j LEFT JOIN variants v ON v.id=j.variant_id LEFT JOIN products p ON p.id=coalesce(j.product_id,v.product_id)`;
function failureSource(){
 if(!managedChannelMode())return {from:'sync_jobs',projection:legacyProjection,managed:false};
 // The API contract remains a read-only queue snapshot. A managed operation is
 // product-level; no dispatch payload, provider result or raw error is exposed.
 const company=uuid.parse(settings.companyId);
 const from=`(SELECT id,channel,kind,status,product_id,variant_id,attempts,created_at,updated_at,finished_at,next_attempt_at,last_error,false AS managed_origin FROM sync_jobs
 UNION ALL SELECT j.id,'trendyol'::text,'managed_product'::text,j.status,j.product_id,NULL::uuid,j.attempts,j.created_at,j.updated_at,
 CASE WHEN j.status IN ('failed','succeeded','superseded','cancelled') THEN j.updated_at ELSE NULL::timestamptz END,j.next_attempt_at,j.last_error,true
 FROM managed_channel_jobs j JOIN managed_products m ON m.product_id=j.product_id
 WHERE m.company_id='${company}'::uuid AND m.company_id=(SELECT id FROM inventory_company WHERE singleton=true))`;
 return {from,projection:legacyProjection.replace('SELECT j.id,','SELECT j.managed_origin,j.id,').replace('FROM sync_jobs j',`FROM ${from} j`),managed:true};
}
async function unambiguousJobIds(c:Tx,source:ReturnType<typeof failureSource>){
 if(source.managed&&(await c.query(`SELECT j.id FROM ${source.from} j GROUP BY j.id HAVING count(*)>1 LIMIT 1`)).rowCount)throw new ConflictException('Kuyruk iş kimliği birden çok kaynağa ait; kayıtlar değiştirilmeden incelenmeli. Rapor kısmen oluşturulmadı.');
}
export const FAILURE_REPORT_COLUMNS=['snapshotUtc','jobId','channel','operation','status','outcomeClassification','entireJobFailure','productId','modelCode','productName','variantId','sku','barcode','catalogIdentity','safeError','errorDetailSource','attempts','createdAtUtc','updatedAtUtc','finishedAtUtc','nextAttemptAtUtc'] as const;
const blankCounts=()=>Object.fromEntries(FAILURE_STATUSES.map(status=>[status,0])) as Record<FailureStatus,number>;
async function activeActor(c:Tx,actor:Actor){const id=uuid.parse(actor.id),row=(await c.query('SELECT id,role,active FROM users WHERE id=$1',[id])).rows[0];if(!row?.active||!['admin','operator'].includes(row.role))throw new ForbiddenException('Bu firma için aktif kullanıcı hesabı gerekli.');return id;}
function count(value:unknown){if(typeof value!=='string'||!/^\d+$/.test(value))throw new BadRequestException('Rapor iş sayısı doğrulanamadı.');const total=BigInt(value);if(total>BigInt(Number.MAX_SAFE_INTEGER))throw new BadRequestException('Rapor iş sayısı desteklenen sınırı aşıyor.');return Number(total);}

@Injectable()
export class SyncFailureReportsService {
 constructor(@Inject(Db)private readonly db:Db){}
 async list(actor:Actor){return this.db.tx(async c=>{
  await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');const actorId=await activeActor(c,actor),source=failureSource();await unambiguousJobIds(c,source);
  const summary=(await c.query(`SELECT count(*)::text AS total,transaction_timestamp() AS snapshot_at FROM ${source.from} j WHERE lower(j.status)=ANY($1::text[])`,[FAILURE_DATABASE_STATUSES])).rows[0],total=count(summary.total),asOf=iso(summary.snapshot_at)!;
  const rows=(await c.query(source.projection+' WHERE lower(j.status)=ANY($1::text[]) ORDER BY j.created_at DESC,j.id LIMIT 300',[FAILURE_DATABASE_STATUSES,SAFE_FAILURE_ERRORS])).rows.map(projectFailureRow);
  return {companyId:settings.companyId.toLowerCase(),actorId,asOf,total,items:rows,hasMore:total>rows.length,selectionLimit:300,reportLimit:MAX_FAILURE_REPORT_ROWS,source:'stored_queue_snapshot',providerContacted:false};
 });}
 async export(raw:unknown,actor:Actor){const input=failureExportInput.parse(raw),selection=input.selection.mode==='selected'?{mode:'selected' as const,jobIds:[...input.selection.jobIds].sort()}:input.selection;
  return this.db.tx(async c=>{
   await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');const actorId=await activeActor(c,actor),selected=selection.mode==='selected',source=failureSource();await unambiguousJobIds(c,source);
   const keys=selected?selection.jobIds:FAILURE_DATABASE_STATUSES,where=selected?'j.id=ANY($1::uuid[])':'lower(j.status)=ANY($1::text[])';
   const summary=(await c.query(`SELECT count(*)::text AS total,count(*) FILTER(WHERE lower(j.status)=ANY($2::text[]))::text AS eligible,transaction_timestamp() AS snapshot_at FROM ${source.from} j WHERE ${where}`,[keys,FAILURE_DATABASE_STATUSES])).rows[0],total=count(summary.total),eligible=count(summary.eligible),asOf=iso(summary.snapshot_at)!;
   if(selected&&total!==selection.jobIds.length)throw new NotFoundException('Seçilen bir iş bu firmada bulunamadı. Hiçbir kısmi rapor indirilmedi.');
   if(eligible!==total)throw new ConflictException({code:'SYNC_FAILURE_SELECTION_CHANGED',message:'Seçilen bir iş artık sorunlu rapor durumunda değil. Güncel kuyruğu inceleyin; seçim kısmen aktarılmadı.'});
   if(total>MAX_FAILURE_REPORT_ROWS)throw new BadRequestException(`Sorunlu iş sayısı ${total.toLocaleString('tr-TR')}; 10.000 sınırı aşılıyor. Açıkça seçilmiş grupları dışa aktarın; kayıtlar kesilmedi.`);
   const rows=(await c.query(source.projection+` WHERE ${where} ORDER BY j.created_at,j.id`,[keys,SAFE_FAILURE_ERRORS])).rows.map(projectFailureRow);
   if(rows.length!==total)throw new ConflictException('Raporun anlık görüntü sayısı doğrulanamadı. Dosya oluşturulmadı.');
   const counts=blankCounts();for(const row of rows)counts[row.status]++;
   const csv=csvDocument(FAILURE_REPORT_COLUMNS,rows.map(row=>[asOf,row.id,row.channel,row.kind,row.status,row.classification,row.entireJobFailure?'yes':'no',row.productId,row.modelCode,row.productName,row.variantId,row.sku,row.barcode,row.catalogIdentity,row.safeError,row.errorDetailSource,row.attempts,row.createdAt,row.updatedAt,row.finishedAt,row.nextAttemptAt]));
   if(Buffer.byteLength(csv,'utf8')>12*1024*1024)throw new BadRequestException('Rapor dosyası boyut sınırını aşıyor. Daha küçük seçili gruplar kullanın; satırlar kesilmedi.');
   const metadata={companyId:settings.companyId.toLowerCase(),actorId,asOf,selection,rows:total,rowUnit:'sync_job',counts,source:'stored_queue_snapshot',providerContacted:false,recordsChanged:false,formulaCellsEscaped:true};
   if(input.format==='xlsx')return {...metadata,format:'xlsx' as const,filename:'zentra-sync-issues.xlsx',base64:encodeInventoryWorkbook(csv)};
   return {...metadata,format:'csv' as const,filename:'zentra-sync-issues.csv',csv};
  });
 }
}
