'use client';
import {useState} from 'react';
import {api,ApiError} from '../lib/api';
import {money} from '../lib/domain';
import {parseStockValuation,type StockValuation} from '../lib/stock-valuation';

/** Read-only stock value at stored unit cost; loading it changes nothing. */
export function StockValuationPanel(){
 const [data,setData]=useState<StockValuation|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 async function load(){setBusy(true);setError('');try{const value=parseStockValuation(await api<unknown>('/inventory/operations/valuation'));if(!value)throw new Error('Sunucu yanıtı beklenen biçimde değil.');setData(value);}catch(caught){setData(null);setError(caught instanceof ApiError||caught instanceof Error?caught.message:'Stok değeri alınamadı.');}finally{setBusy(false);}}
 return <section className="panel" aria-label="Stok değeri"><h3>Stok değeri</h3>
  <p>Fiziksel stok × varyant ayrıntılarındaki birim maliyet. Maliyeti girilmemiş varyantlar ayrıca gösterilir. Bu rapor hiçbir kaydı değiştirmez.</p>
  <button type="button" onClick={()=>void load()} disabled={busy}>{busy?'Hesaplanıyor…':'Stok değerini hesapla'}</button>
  {error&&<p role="alert">{error}</p>}
  {data&&<>
   <p><strong>{money(data.totals.valueCents)}</strong> maliyet değeri · {data.totals.units} adet · {data.totals.variants} varyant · satış fiyatıyla {money(data.totals.retailValueCents)}{data.totals.uncostedVariants>0?' · '+data.totals.uncostedVariants+' varyantın ('+data.totals.uncostedUnits+' adet) maliyeti girilmemiş':''}</p>
   <table><thead><tr><th>Tedarikçi</th><th>Varyant</th><th>Adet</th><th>Maliyet değeri</th><th>Maliyetsiz adet</th></tr></thead><tbody>{data.suppliers.map(group=><tr key={group.supplier??'-'}><td>{group.supplier??'Tedarikçi belirtilmemiş'}</td><td>{group.variants}</td><td>{group.units}</td><td>{money(group.valueCents)}</td><td>{group.uncostedUnits}</td></tr>)}</tbody></table>
   <details><summary>En yüksek değerli varyantlar</summary><table><thead><tr><th>SKU</th><th>Ürün</th><th>Adet</th><th>Birim maliyet</th><th>Değer</th></tr></thead><tbody>{data.lines.map(line=><tr key={line.variantId}><td>{line.sku}</td><td>{line.productName}</td><td>{line.balance}</td><td>{line.unitCostCents===null?'—':money(line.unitCostCents)}</td><td>{line.valueCents===null?'Maliyet yok':money(line.valueCents)}</td></tr>)}</tbody></table>{data.linesTruncated&&<p>İlk 500 varyant gösteriliyor; toplamlar tüm stoğu kapsar.</p>}</details>
   {data.truncated&&<p>İlk 20000 varyant değerlendirildi.</p>}
  </>}
 </section>;
}
