'use client';
import { useEffect,useRef,useState } from 'react';
import { api,ApiError,backupDownloadUrl,uploadRestoreArchive } from '../lib/api';
import { localRecoveryUrl } from '../lib/local-recovery-url';
type Job={id:string;kind:'backup'|'restore';status:'uploading'|'running'|'completed'|'failed'|'unconfirmed';createdAt?:string;fileName?:string;bytes?:number;mediaFiles?:number;recoveryMode?:boolean;message?:string};
type Props={actorId:string;isAdmin:boolean;isCurrent:()=>boolean;onUnauthorized:()=>void};
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const statuses={uploading:'Yükleniyor',running:'İşleniyor',completed:'Tamamlandı',failed:'Tamamlanamadı',unconfirmed:'Sonuç bekleniyor'};
function valid(value:unknown,id?:string):value is Job{const v=value as Job;return !!v&&typeof v==='object'&&uuid.test(v.id)&&(!id||v.id===id)&&['backup','restore'].includes(v.kind)&&Object.hasOwn(statuses,v.status);}
export function LocalBackups(props:Props){
 const [available,setAvailable]=useState<boolean|null>(null),[job,setJob]=useState<Job|null>(null),[items,setItems]=useState<Job[]>([]),[file,setFile]=useState<File|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const mounted=useRef(false),controller=useRef<AbortController|null>(null),callbacks=useRef(props);callbacks.current=props;
 const [opened,setOpened]=useState<{id:string;url:string}|null>(null);
 const key=`zentra.backup-job.v1:${props.actorId}`;
 const current=()=>mounted.current&&callbacks.current.actorId===props.actorId&&callbacks.current.isCurrent();
 function failure(error:unknown){if(!current())return;if(error instanceof ApiError&&[401,403].includes(error.status)){callbacks.current.onUnauthorized();return;}setError(error instanceof Error?error.message:'Yedekleme sonucu doğrulanamadı.');}
 async function history(){const value=await api<{items:Job[]}>('/backups');if(current()&&Array.isArray(value.items)&&value.items.every(item=>valid(item)))setItems(value.items);}
 async function read(id:string){const value=await api<Job>(`/backups/${id}`);if(!current())return;if(!valid(value,id))throw new Error('Yedekleme işlemi doğrulanamadı.');setJob(value);if(['completed','failed'].includes(value.status))void history().catch(failure);}
 useEffect(()=>{
  mounted.current=true;if(!props.isAdmin){setAvailable(false);return()=>{mounted.current=false;};}
  controller.current=new AbortController();
  void (async()=>{try{const status=await api<{available:boolean}>('/backups/status',{signal:controller.current!.signal});if(!current())return;setAvailable(status.available===true);if(!status.available)return;await history();const raw=sessionStorage.getItem(key);if(raw){const saved=JSON.parse(raw);if(!uuid.test(saved.id))throw new Error('Korunan yedekleme kimliği okunamadı.');await read(saved.id);}}catch(error){failure(error);}})();
  return()=>{mounted.current=false;controller.current?.abort();};
 },[props.actorId,props.isAdmin]);
 useEffect(()=>{if(!job||!['uploading','running','unconfirmed'].includes(job.status))return;const timer=setInterval(()=>{void read(job.id).catch(failure);},1500);return()=>clearInterval(timer);},[job?.id,job?.status]);
 async function start(kind:'backup'|'restore'){
  if(busy||!current()||!available||(kind==='restore'&&!file))return;
  const id=crypto.randomUUID();setError('');setBusy(true);controller.current=new AbortController();
  try{sessionStorage.setItem(key,JSON.stringify({id,kind}));setJob({id,kind,status:kind==='restore'?'uploading':'running'});const result=kind==='backup'?await api<Job>('/backups',{method:'POST',body:{requestId:id},signal:controller.current.signal}):await uploadRestoreArchive(file!,id,controller.current.signal);if(!current())return;if(!valid(result,id))throw new Error('Yedekleme kimliği doğrulanamadı.');setJob(result);}
  catch(error){failure(error);}finally{if(current())setBusy(false);}
 }
 async function openRestored(id:string){
  if(busy||!current())return;setBusy(true);setError('');
  try{const result=await api<{inventoryUrl:string}>(`/backups/${id}/open`,{method:'POST',timeoutMs:130000});const url=localRecoveryUrl(result.inventoryUrl,window.location.origin);if(current())setOpened({id,url});}
  catch(error){failure(error);}finally{if(current())setBusy(false);}
 }
 const running=busy||!!job&&['uploading','running','unconfirmed'].includes(job.status);
 return <section className="panel"><div className="panel-heading"><div><p className="eyebrow">VERİ KORUMASI</p><h2>Veritabanı ve görseller</h2></div></div><div className="modal-content stack">
  {!props.isAdmin?<p>Yedekleme ve kurtarma için yönetici yetkisi gerekir.</p>:available===null?<p role="status">Yerel yedekleme hazırlanıyor…</p>:!available?<p>Yerel yedekleme profili bu ortamda hazır değil.</p>:<>
   <p>Ürünler, stok hareketleri, siparişler ve yerel görseller tek ZIP yedeğinde saklanır. Kurtarma ayrı bir veritabanı ve görsel kopyası oluşturur.</p>
   <div className="heading-actions"><button type="button" className="button primary" disabled={running} onClick={()=>void start('backup')}>Yerel yedek al</button></div>
   <label className="field"><span>Kurtarılacak imzalı ZIP yedeği</span><input type="file" accept=".zip,application/zip" disabled={running} onChange={e=>setFile(e.target.files?.[0]??null)}/></label>
   <div><button type="button" className="button secondary" disabled={running||!file} onClick={()=>void start('restore')}>Yeni kurtarma kopyası oluştur</button></div>
   {job&&<div className="info-note" role="status"><strong>{job.kind==='backup'?'Yedekleme':'Kurtarma'}: {statuses[job.status]}</strong>{job.status==='completed'&&job.kind==='backup'&&<p><a className="text-button" href={backupDownloadUrl(job.id)}>ZIP yedeğini indir</a> · {job.mediaFiles??0} yerel görsel</p>}{job.status==='completed'&&job.kind==='restore'&&<p>Kurtarma kopyası oluşturuldu. Oturumlar temizlendi; satışlar ve kanal yazmaları kapalı. Yeni profil kendi başlatıcısıyla açılabilir.</p>}{job.message&&<p>{job.message}</p>}{['uploading','running','unconfirmed'].includes(job.status)&&<p>Bu kimlikle sonucu izleyebilirsiniz; yeni bir işlem otomatik başlatılmaz.</p>}<button type="button" className="text-button" onClick={()=>void read(job.id).catch(failure)}>Sonucu kontrol et</button></div>}
   {!!items.length&&<div><h3>Son işlemler</h3><ul className="stack">{items.slice(0,10).map(item=><li key={item.id}><button type="button" className="text-button" disabled={busy} onClick={()=>{sessionStorage.setItem(key,JSON.stringify({id:item.id,kind:item.kind}));void read(item.id).catch(failure);}}>{item.kind==='backup'?'Yedek':'Kurtarma'} · {statuses[item.status]} · {item.createdAt?new Date(item.createdAt).toLocaleString('tr-TR'):''}</button></li>)}</ul></div>}
   {job?.kind==='restore'&&job.status==='completed'&&<div className="heading-actions"><button type="button" className="button secondary" disabled={busy} onClick={()=>void openRestored(job.id)}>{busy?'Kopya açılıyor…':'Kurtarma kopyasını hazırla'}</button>{opened?.id===job.id&&<a className="button primary" href={opened.url} target="_blank" rel="noopener noreferrer">Kurtarma kopyasına giriş yap</a>}</div>}
  </>}{error&&<div role="alert" className="notice error">{error}</div>}
 </div></section>;
}
