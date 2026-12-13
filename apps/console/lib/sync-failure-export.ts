export const REPORT_STATUSES=['FAILED','PARTIAL_FAILED','BLOCKED','UNKNOWN','MANUAL_REVIEW','SAFETY_STOPPED'] as const;
export type ReportStatus=typeof REPORT_STATUSES[number];
export type ReportSelection={mode:'selected';jobIds:string[]}|{mode:'all-failed'};
export type FailurePickerRow={id:string;kind:string;status:ReportStatus;statusLabel:string;modelCode:string;productName:string;sku:string;barcode:string};
export type FailurePicker={asOf:string;total:number;hasMore:boolean;items:FailurePickerRow[]};
type ReportCounts=Record<ReportStatus,number>;
export type FailureDownload={format:'csv'|'xlsx';filename:string;rows:number;counts:ReportCounts;asOf:string;csv?:string;base64?:string};
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const object=(v:unknown):Record<string,unknown>=>{if(!v||typeof v!=='object'||Array.isArray(v))throw new Error('Kanal raporu yanıtı doğrulanamadı.');return v as Record<string,unknown>;};
const integer=(v:unknown,max=10000):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0&&v<=max;
const date=(v:unknown):v is string=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}T/.test(v)&&Number.isFinite(Date.parse(v));
const text=(v:unknown,max=2000):v is string=>typeof v==='string'&&v.length<=max&&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(v);
function owner(value:Record<string,unknown>,companyId:string,actorId:string){if(value.companyId!==companyId||value.actorId!==actorId||!date(value.asOf)||value.providerContacted!==false||value.source!=='stored_queue_snapshot')throw new Error('Rapor bu firma veya kullanıcı anlık görüntüsüne ait değil.');}
export function reportSelection(mode:ReportSelection['mode'],ids:readonly string[]=[]):ReportSelection{
 if(mode==='all-failed')return {mode};if(mode!=='selected'||ids.length<1||ids.length>300||ids.some(id=>typeof id!=='string'||!uuid.test(id)))throw new Error('Seçili rapor için 1–300 geçerli iş seçin.');
 const normalized=ids.map(id=>id.toLowerCase()).sort();if(new Set(normalized).size!==normalized.length)throw new Error('Aynı iş raporda iki kez seçilemez.');return {mode,jobIds:normalized};
}
export function failurePicker(raw:unknown,companyId:string,actorId:string):FailurePicker{
 const value=object(raw);owner(value,companyId,actorId);
 if(!integer(value.total,Number.MAX_SAFE_INTEGER)||!Array.isArray(value.items)||value.items.length>300||value.items.length>value.total||value.hasMore!==(value.total>value.items.length)||value.selectionLimit!==300||value.reportLimit!==10000)throw new Error('Sorunlu iş listesinin sayısı doğrulanamadı.');
 const ids=new Set<string>(),items=value.items.map(raw=>{const row=object(raw);if(typeof row.id!=='string'||!uuid.test(row.id)||ids.has(row.id)||!REPORT_STATUSES.includes(row.status as ReportStatus)||!text(row.kind,100)||!text(row.statusLabel,100)||!text(row.modelCode)||!text(row.productName)||!text(row.sku)||!text(row.barcode))throw new Error('Sorunlu iş kimliği doğrulanamadı.');ids.add(row.id);return {id:row.id,kind:row.kind,status:row.status as ReportStatus,statusLabel:row.statusLabel,modelCode:row.modelCode,productName:row.productName,sku:row.sku,barcode:row.barcode};});
 return {asOf:value.asOf as string,total:value.total,hasMore:value.hasMore as boolean,items};
}
export function failureDownload(raw:unknown,companyId:string,actorId:string,selection:ReportSelection,format:'csv'|'xlsx'):FailureDownload{
 const value=object(raw);owner(value,companyId,actorId);const actual=object(value.selection);
 if(value.format!==format||!integer(value.rows)||value.recordsChanged!==false||value.formulaCellsEscaped!==true||value.rowUnit!=='sync_job'||actual.mode!==selection.mode||!text(value.filename,100)||!new RegExp('^[a-z0-9._-]+\\.'+format+'$','i').test(value.filename))throw new Error('Dışa aktarımın biçim veya kapsamı doğrulanamadı.');
 if(selection.mode==='selected'){if(!Array.isArray(actual.jobIds)||actual.jobIds.length!==selection.jobIds.length||actual.jobIds.some((id,index)=>id!==selection.jobIds[index])||value.rows!==selection.jobIds.length)throw new Error('Rapor seçtiğiniz işlerle birebir eşleşmiyor.');}
 const counts=object(value.counts);if(Object.keys(counts).length!==REPORT_STATUSES.length||REPORT_STATUSES.some(status=>!integer(counts[status]))||REPORT_STATUSES.reduce((n,status)=>n+(counts[status] as number),0)!==value.rows)throw new Error('Rapor durum sayıları doğrulanamadı.');
 if(format==='csv'&&(typeof value.csv!=='string'||value.csv.length>12*1024*1024||!value.csv.startsWith('\uFEFF')))throw new Error('CSV rapor dosyası doğrulanamadı.');
 if(format==='xlsx'&&(typeof value.base64!=='string'||value.base64.length>12_000_000||value.base64.length%4!==0||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value.base64)||!value.base64.startsWith('UEsD')))throw new Error('Excel rapor dosyası doğrulanamadı.');
 return {format,filename:value.filename,rows:value.rows,counts:counts as ReportCounts,asOf:value.asOf as string,...(format==='csv'?{csv:value.csv as string}:{base64:value.base64 as string})};
}
export function failureReportBlob(file:FailureDownload){if(file.format==='csv')return new Blob([file.csv!],{type:'text/csv;charset=utf-8'});const bytes=Uint8Array.from(atob(file.base64!),char=>char.charCodeAt(0));if(bytes.length<4||bytes[0]!==80||bytes[1]!==75||bytes[2]!==3||bytes[3]!==4)throw new Error('Excel dosyasının kimliği doğrulanamadı.');return new Blob([bytes],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'});}
