'use client';
import {useState} from 'react';
import {api,ApiError} from '../lib/api';
import {money} from '../lib/domain';
import {parseReorderPlan,reorderText,type ReorderPlan} from '../lib/reorder-plan';

/** Read-only purchase suggestions; loading them changes no stock or catalog data. */
export function ReorderPanel(){
 const [plan,setPlan]=useState<ReorderPlan|null>(null),[coverDays,setCoverDays]=useState(30),[lookbackDays,setLookbackDays]=useState(30),[busy,setBusy]=useState(false),[error,setError]=useState('');
 async function load(){setBusy(true);setError('');try{const value=parseReorderPlan(await api<unknown>('/inventory/operations/reorder?coverDays='+coverDays+'&lookbackDays='+lookbackDays));if(!value)throw new Error('Sunucu yanıtı beklenen biçimde değil.');setPlan(value);}catch(caught){setPlan(null);setError(caught instanceof ApiError||caught instanceof Error?caught.message:'Öneriler alınamadı.');}finally{setBusy(false);}}
 return <section className="panel" aria-label="Satın alma önerileri"><h3>Satın alma önerileri</h3>
  <p>Hedef stok = kritik stok eşiği + son {lookbackDays} gündeki satışa göre {coverDays} günlük beklenen talep. Eksik miktar paket adedine yukarı yuvarlanır. Bu liste hiçbir kaydı değiştirmez.</p>
  <form onSubmit={event=>{event.preventDefault();void load();}}><label>Kaç günlük stok<input type="number" min={1} max={365} value={coverDays} onChange={event=>setCoverDays(Math.min(365,Math.max(1,Math.trunc(Number(event.target.value))||1)))}/></label> <label>Satış geçmişi (gün)<input type="number" min={7} max={365} value={lookbackDays} onChange={event=>setLookbackDays(Math.min(365,Math.max(7,Math.trunc(Number(event.target.value))||7)))}/></label> <button type="submit" disabled={busy}>{busy?'Hesaplanıyor…':'Önerileri hesapla'}</button></form>
  {error&&<p role="alert">{error}</p>}
  {plan&&(plan.suppliers.length===0?<p>Şu an sipariş önerisi yok; tüm varyantlar hedef stokta.</p>:plan.suppliers.map(group=><details key={group.supplier??'-'} open><summary>{group.supplier??'Tedarikçi belirtilmemiş'} · {group.lines.length} varyant · {group.totalUnits} adet{group.estimatedCostCents!==null?' · tahmini '+money(group.estimatedCostCents)+(group.costIncomplete?' (eksik maliyet var)':''):''}</summary>
   <table><thead><tr><th>SKU</th><th>Ürün</th><th>Satılabilir</th><th>Kritik</th><th>Satış</th><th>Hedef</th><th>Öneri</th><th>Tahmini maliyet</th></tr></thead><tbody>{group.lines.map(item=><tr key={item.variantId}><td>{item.sku}</td><td>{item.productName}</td><td>{item.available}</td><td>{item.criticalQuantity}</td><td>{item.soldUnits}</td><td>{item.targetQuantity}</td><td>{item.suggestedQuantity} ({item.packages} paket)</td><td>{item.estimatedCostCents===null?'—':money(item.estimatedCostCents)}</td></tr>)}</tbody></table>
   <button type="button" onClick={()=>void navigator.clipboard?.writeText(reorderText(group))}>Listeyi kopyala</button></details>))}
  {plan?.truncated&&<p>İlk 5000 varyant değerlendirildi.</p>}
 </section>;
}
