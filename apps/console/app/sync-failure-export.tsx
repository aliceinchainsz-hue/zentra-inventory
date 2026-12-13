'use client';
import {useEffect,useRef,useState} from 'react';
import {api,ApiError} from '../lib/api';
import {dateTime} from '../lib/domain';
import {failureDownload,failurePicker,failureReportBlob,reportSelection,type FailurePicker,type ReportSelection} from '../lib/sync-failure-export';

export function SyncFailureExport({scope,actorId,companyId,isCurrent,onUnauthorized,selectedJobIds,disabled=false}:{scope:string;actorId:string;companyId:string;isCurrent:()=>boolean;onUnauthorized:()=>void;selectedJobIds?:string[];disabled?:boolean}){
 const [list,setList]=useState<FailurePicker|null>(null),[selected,setSelected]=useState<string[]>([]),[reading,setReading]=useState(false),[exporting,setExporting]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const owner=useRef({scope,actorId,companyId,isCurrent}),alive=useRef(true),revision=useRef(0),controller=useRef<AbortController|null>(null);owner.current={scope,actorId,companyId,isCurrent};
 const external=selectedJobIds!==undefined,chosen=external?selectedJobIds:selected,fingerprint=JSON.stringify([...chosen].sort());
 const validChoice=(()=>{try{return reportSelection('selected',chosen);}catch{return null;}})();
 useEffect(()=>{alive.current=true;return()=>{alive.current=false;++revision.current;controller.current?.abort();};},[]);
 useEffect(()=>{++revision.current;controller.current?.abort();setList(null);setSelected([]);setError('');setNotice('');setReading(false);setExporting(false);},[scope,actorId,companyId]);
 useEffect(()=>{++revision.current;controller.current?.abort();setExporting(false);setReading(false);setNotice('');},[fingerprint]);
 function captured(){const current=owner.current;return {scope:current.scope,actorId:current.actorId,companyId:current.companyId,isCurrent:current.isCurrent};}
 function owns(token:number,current:ReturnType<typeof captured>){return alive.current&&token===revision.current&&owner.current.scope===current.scope&&owner.current.actorId===current.actorId&&owner.current.companyId===current.companyId&&current.isCurrent()&&owner.current.isCurrent();}
 function fail(value:unknown){if(value instanceof ApiError&&value.status===401)onUnauthorized();else setError(value instanceof Error?value.message:'Kanal hata raporu hazırlanamadı.');}
 async function load(){if(disabled||exporting||!isCurrent())return;const current=captured(),token=++revision.current;controller.current?.abort();const abort=new AbortController();controller.current=abort;setReading(true);setError('');setNotice('');
  try{const raw=await api<unknown>('/sync/failures',{signal:abort.signal});if(!owns(token,current))return;setList(failurePicker(raw,current.companyId,current.actorId));setSelected([]);}catch(value){if(owns(token,current)&&!abort.signal.aborted)fail(value);}finally{if(owns(token,current))setReading(false);}
 }
 async function exportFile(mode:ReportSelection['mode'],format:'csv'|'xlsx'){
  if(disabled||reading||exporting||!isCurrent())return;let selection:ReportSelection;try{selection=reportSelection(mode,chosen);}catch(value){fail(value);return;}
  const current=captured(),token=++revision.current;controller.current?.abort();const abort=new AbortController();controller.current=abort;setExporting(true);setError('');setNotice('');
  try{const raw=await api<unknown>('/sync/failures/export',{method:'POST',body:{selection,format},signal:abort.signal,timeoutMs:60000});if(!owns(token,current))return;
   const file=failureDownload(raw,current.companyId,current.actorId,selection,format),blob=failureReportBlob(file);if(!owns(token,current))return;const url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download=file.filename;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
   setNotice(`${file.rows} iş satırlık rapor hazırlandı. Belirsiz: ${file.counts.UNKNOWN}; insan incelemesi: ${file.counts.MANUAL_REVIEW}; güvenlik durdurması: ${file.counts.SAFETY_STOPPED}.`);
  }catch(value){if(owns(token,current)&&!abort.signal.aborted)fail(value);}finally{if(owns(token,current))setExporting(false);}
 }
 const locked=disabled||reading||exporting;
 return <section className="panel" aria-label="Kanal hata raporları"><div className="panel-heading"><h2>Kanal sorunlarını dışa aktar</h2><button type="button" className="text-button" disabled={locked} onClick={()=>void load()}>Rapor seçimini yenile</button></div>
  <p>Bu rapor kayıtlı işlerin anlık görüntüsüdür. Belirsiz, engellenmiş ve insan incelemesi bekleyen işler kesin başarısız gibi gösterilmez. Sağlayıcıya çağrı veya kuyruk değişikliği yapılmaz.</p>
  <p className="muted">Ham sağlayıcı yanıtı, istek içeriği, müşteri ve anahtar bilgileri rapora eklenmez. Güvenli yerel hata metni yoksa yalnız durum açıklaması verilir.</p>
  <div className="table-actions"><button type="button" className="button secondary" disabled={locked} onClick={()=>void exportFile('all-failed','xlsx')}>Tüm sorunlu işleri Excel indir</button><button type="button" className="button secondary" disabled={locked} onClick={()=>void exportFile('all-failed','csv')}>Tüm sorunlu işleri CSV indir</button></div>
  {reading?<p role="status">Sorunlu iş seçimi okunuyor…</p>:list&&!external&&<><p>{list.total} sorunlu iş · Seçimde {list.items.length} iş · Görüntü: {dateTime(list.asOf)}.{list.hasMore?' Seçim listesinde en yeni 300 sorunlu iş var; tüm sorunlu işler raporu ayrıca sorgulanır.':''}</p><fieldset disabled={locked} style={{border:0,padding:0}}><legend>Raporlanacak işleri seçin</legend><div style={{display:'grid',gap:8,maxHeight:360,overflow:'auto'}}>{list.items.map(job=><label key={job.id} style={{display:'flex',alignItems:'center',gap:10,minHeight:44}}><input type="checkbox" checked={selected.includes(job.id)} onChange={event=>setSelected(ids=>event.target.checked?[...ids,job.id]:ids.filter(id=>id!==job.id))}/><span>{job.productName||job.modelCode||job.kind} · {job.sku||job.barcode||'Ürün düzeyinde iş'} · {job.statusLabel}<small style={{display:'block'}}>{job.id}</small></span></label>)}</div><div className="table-actions"><button type="button" className="text-button" disabled={locked||!list.items.length} onClick={()=>setSelected(list.items.map(job=>job.id))}>Bu listedeki {list.items.length} sorunlu işi seç</button><button type="button" className="text-button" disabled={locked||!selected.length} onClick={()=>setSelected([])}>Rapor seçimini temizle</button></div></fieldset></>}
  <div className="table-actions"><strong>{chosen.length} iş seçili</strong><button type="button" className="button secondary" disabled={locked||!validChoice} onClick={()=>void exportFile('selected','xlsx')}>Seçili {chosen.length} işi Excel indir</button><button type="button" className="button secondary" disabled={locked||!validChoice} onClick={()=>void exportFile('selected','csv')}>Seçili {chosen.length} işi CSV indir</button></div>
  <p className="muted">Seçili rapor 1–300 işe uygulanır. Tüm sorunlu işler raporu en fazla 10.000 iş içerir; sınır aşılırsa dosya kesilmez, açık hata gösterilir. Her satır bir kuyruk işidir; ürün düzeyindeki işte tek varyant bilinmiyorsa SKU/barkod boş kalır.</p>
  {error&&<p className="notice error" role="alert">{error}</p>}{exporting&&<p role="status">Salt okunur rapor hazırlanıyor…</p>}{notice&&<p className="notice" role="status">{notice}</p>}
 </section>;
}
