'use client';
import {useEffect,useRef,useState} from 'react';
import {api,ApiError} from '../lib/api';
import {comparisonOwner,comparisonValue,effectiveComparisonState,readChannelComparison,type ChannelComparisonData,type ChannelComparisonField} from '../lib/channel-comparison';
import './channel-comparison.css';
type Props={variantId:string;companyId:string;actorId:string;isCurrent:()=>boolean;canEditPrice:boolean;canAdjustStock:boolean;onOpenPrice?:()=>void;onOpenAllocation?:()=>void;onUnauthorized:()=>void};
const states={match:'Gözlem hedefle eşleşiyor',different:'Fark gözlendi; nedeni bilinmiyor',pending:'Kendi işlemi bekliyor',unknown:'Doğrulanmadı'};
function timing(field:ChannelComparisonField,now:number){
 if(!field.observedAt)return field.freshness==='invalid'?'Gözlem zamanı geçersiz':'Bağımsız gözlem yok';
 return `${new Date(field.observedAt).toLocaleString('tr-TR')} · ${now-Date.parse(field.observedAt)>60000?'Eski gözlem':'60 saniyelik gözlem aralığında'}`;
}
export function ChannelComparison(props:Props){
 const owner=comparisonOwner(props.companyId,props.actorId,props.variantId),current=useRef(props);current.current=props;
 const sequence=useRef(0),[revision,setRevision]=useState(0),[result,setResult]=useState<{owner:string;value:ChannelComparisonData}|null>(null),[error,setError]=useState<{owner:string;message:string}|null>(null),[busy,setBusy]=useState(true),[now,setNow]=useState(Date.now());
 const valid=()=>current.current.isCurrent()&&comparisonOwner(current.current.companyId,current.current.actorId,current.current.variantId)===owner;
 useEffect(()=>{
  const controller=new AbortController(),attempt=++sequence.current;
  const stillCurrent=()=>!controller.signal.aborted&&sequence.current===attempt&&current.current.isCurrent()&&comparisonOwner(current.current.companyId,current.current.actorId,current.current.variantId)===owner;
  setBusy(true);setResult(null);setError(null);
  void api<unknown>(`/variants/${encodeURIComponent(props.variantId)}/channel-comparison`,{signal:controller.signal}).then(raw=>{
   if(!stillCurrent())return;const value=readChannelComparison(raw,{companyId:props.companyId,actorId:props.actorId,variantId:props.variantId});if(stillCurrent())setResult({owner,value});
  }).catch(reason=>{
   if(!stillCurrent())return;if(reason instanceof ApiError&&(reason.status===401||reason.status===403)){current.current.onUnauthorized();return;}setError({owner,message:reason instanceof Error?reason.message:'Kanal karşılaştırması okunamadı.'});
  }).finally(()=>{if(stillCurrent())setBusy(false);});
  return ()=>controller.abort();
 },[owner,revision,props.variantId,props.companyId,props.actorId]);
 useEffect(()=>{const timer=setInterval(()=>setNow(Date.now()),1000);return ()=>clearInterval(timer);},[]);
 const value=result?.owner===owner&&valid()?result.value:null,problem=error?.owner===owner?error.message:null;
 const go=(callback:Props['onOpenPrice'])=>{if(valid())callback?.();};
 return <section className="channel-comparison" aria-label="Kanal alan karşılaştırması" aria-busy={busy}>
  <h2>Kanal alan karşılaştırması</h2>
  <p>Alanların sahibi Inventory’dir. Bu ekran yalnız yerel hedefleri ve son kaydedilmiş kanal gözlemini okur. Trendyol’a bağlanmaz, stok veya fiyat değiştirmez.</p>
  <p>Bir fark, başka bir kişinin elle değişiklik yaptığını kanıtlamaz. Bekleyen kendi işlemlerimiz ve 60 saniyeyi aşan gözlemler güncel çakışma sayılmaz.</p>
  <button type="button" disabled={busy||!valid()} onClick={()=>{if(valid())setRevision(v=>v+1);}}>Yerel karşılaştırmayı yeniden oku</button>
  {busy&&<p role="status">Yerel karşılaştırma okunuyor…</p>}{problem&&<p role="alert">{problem}</p>}
  {value&&<>
   <p>SKU: <strong>{value.sku}</strong> · Barkod: {value.barcode}<br/>Yerel okuma: {new Date(value.readAt).toLocaleString('tr-TR')}</p>
   <dl className="channel-comparison-stock">
    <div><dt>Fiziksel stok</dt><dd>{value.inventory.balance}</dd></div><div><dt>Siparişe ayrılmış</dt><dd>{value.inventory.reserved}</dd></div>
    <div><dt>Güvenlik stoğu</dt><dd>{value.inventory.safety}</dd></div><div><dt>Trendyol’a tutulan kapasite</dt><dd>{value.inventory.allocatedCapacity}</dd></div>
    <div><dt>Trendyol bekleyen sipariş</dt><dd>{value.inventory.awaitingOrders}</dd></div><div><dt>Trendyol hedefi</dt><dd>{value.inventory.trendyolTarget}</dd></div><div><dt>Web satılabilir</dt><dd>{value.inventory.websiteAvailable}</dd></div>
   </dl>
   {value.inventory.suspended&&<p role="status">Varyant durdurulmuş; kanal hedefi sıfır. Ayrılmış Trendyol kapasitesi korunur.</p>}
   {value.inventory.allocationShortfall&&<p role="alert">Bekleyen Trendyol siparişleri tutulan kapasiteyi aşıyor. Gözlenen uzak miktar fiziksel stok olarak alınmaz.</p>}
   {value.pending.count>0&&<p role="status">Bu varyant/ürün için {value.pending.count} sonuçlanmamış kanal işlemi var: {value.pending.kinds.join(', ')}.</p>}
   <div className="channel-comparison-scroll"><table><caption>Fiyat ve stok hedefleri; web ve Trendyol fiyatları bağımsızdır</caption><thead><tr><th scope="col">Alan / sahibi</th><th scope="col">Inventory hedefi</th><th scope="col">Son kanal gözlemi</th><th scope="col">Durum / gözlem zamanı</th></tr></thead><tbody>
    {value.fields.filter(field=>field.unit==='cents'||field.unit==='units').map(field=><tr key={field.key} data-comparison-field={field.key}><th scope="row">{field.label}<small>Inventory</small></th><td>{comparisonValue(field.target,field.unit)}{field.pendingTarget!==null&&<small>Bekleyen azaltma sonrası hedef: {field.pendingTarget}; tutulan kapasite henüz serbest değil.</small>}</td><td>{comparisonValue(field.observed,field.unit)}</td><td><strong data-state={effectiveComparisonState(field,now)}>{states[effectiveComparisonState(field,now)]}</strong><small>{timing(field,now)}</small></td></tr>)}
   </tbody></table></div>
   <p>Web alanları aynı Inventory kaynağından okunur; ayrı bir uzak site gözlemi yapılmış gibi gösterilmez. Trendyol liste fiyatı bağımsız gözlem yoksa doğrulanmaz.</p>
   <details><summary>Başlık, açıklama ve fotoğraf sırası</summary>{value.fields.filter(field=>field.unit==='text'||field.unit==='images').map(field=><div className="channel-comparison-content" key={field.key} data-comparison-field={field.key}><h3>{field.channel==='website'?'Web':'Trendyol'} · {field.label} · Inventory</h3><p><strong>{states[effectiveComparisonState(field,now)]}</strong> · {timing(field,now)}</p><dl><dt>Inventory hedefi</dt><dd>{comparisonValue(field.target,field.unit)}</dd><dt>Son kanal gözlemi</dt><dd>{comparisonValue(field.observed,field.unit)}</dd></dl>{field.reason==='provider_image_representation_requires_review'&&<p>Kanal görsel yollarını işleyebilir. Farklı yollar elle düzenleme kanıtı değildir; doğrulanmış içerik incelemesi gerekir.</p>}</div>)}</details>
   <div className="channel-comparison-actions">{props.canEditPrice&&props.onOpenPrice&&<button type="button" onClick={()=>go(current.current.onOpenPrice)}>Yerel kanal fiyatlarını aç</button>}{props.canAdjustStock&&props.onOpenAllocation&&<button type="button" onClick={()=>go(current.current.onOpenAllocation)}>Yerel stok tahsisini aç</button>}</div>
   <p>Uzak değeri otomatik benimseme veya bu ekrandan kanal yazma işlemi yoktur. Yerel düzenleyicilerde değişiklikler ayrıca incelenir.</p>
  </>}
 </section>;
}
