'use client';
import {useEffect,useState,type FormEvent} from 'react';
import {api,ApiError} from '../lib/api';
import {parseSupplier,parseSupplierList,pickerNames,supplierNameError,type Supplier} from '../lib/suppliers';

const message=(caught:unknown,fallback:string)=>caught instanceof ApiError||caught instanceof Error?caught.message:fallback;
async function loadSuppliers(includeInactive:boolean){const value=parseSupplierList(await api<unknown>('/inventory/suppliers'+(includeInactive?'?includeInactive=true':'')));if(!value)throw new Error('Sunucu yanıtı beklenen biçimde değil.');return value;}

/** Datalist for the variant-details supplier field: pick a registered supplier or keep typing free text. */
export function SupplierOptions({id}:{id:string}){
 const [names,setNames]=useState<string[]>([]);
 useEffect(()=>{let live=true;loadSuppliers(false).then(value=>{if(live)setNames(pickerNames(value.suppliers));}).catch(()=>{if(live)setNames([]);});return()=>{live=false;};},[]);
 return <datalist id={id}>{names.map(name=><option key={name} value={name}/>)}</datalist>;
}

/** Supplier master data: list, add, rename, deactivate and delete unused records. */
export function SuppliersPanel(){
 const [list,setList]=useState<Supplier[]|null>(null),[showInactive,setShowInactive]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 async function refresh(inactive=showInactive){setBusy(true);setError('');try{setList((await loadSuppliers(inactive)).suppliers);}catch(caught){setList(null);setError(message(caught,'Tedarikçiler alınamadı.'));}finally{setBusy(false);}}
 async function change(run:()=>Promise<unknown>,done:string){setBusy(true);setError('');setNotice('');try{await run();setNotice(done);await refresh();}catch(caught){setError(message(caught,'İşlem tamamlanamadı.'));setBusy(false);}}
 function create(event:FormEvent<HTMLFormElement>){event.preventDefault();const form=event.currentTarget,data=new FormData(form),name=String(data.get('name')??''),note=String(data.get('note')??'').trim(),problem=supplierNameError(name);if(problem){setError(problem);return;}
  void change(async()=>{const value=await api<{supplier:unknown}>('/inventory/suppliers',{method:'POST',body:{name:name.trim(),note}});if(!parseSupplier(value.supplier))throw new Error('Sunucu yanıtı beklenen biçimde değil.');form.reset();},'Tedarikçi eklendi; aynı adla yazılmış varyantlar bağlandı.');}
 function rename(supplier:Supplier,event:FormEvent<HTMLFormElement>){event.preventDefault();const name=String(new FormData(event.currentTarget).get('name')??''),problem=supplierNameError(name);if(problem){setError(problem);return;}if(name.trim()===supplier.name)return;
  void change(()=>api('/inventory/suppliers/'+supplier.id,{method:'PATCH',body:{version:supplier.version,name:name.trim()}}),'Tedarikçi adı güncellendi; bağlı varyantlardaki ad da değişti.');}
 const toggle=(supplier:Supplier)=>void change(()=>api('/inventory/suppliers/'+supplier.id,{method:'PATCH',body:{version:supplier.version,active:!supplier.active}}),supplier.active?'Tedarikçi pasifleştirildi.':'Tedarikçi yeniden etkin.');
 const remove=(supplier:Supplier)=>{if(window.confirm(supplier.name+' silinsin mi?'))void change(()=>api('/inventory/suppliers/'+supplier.id+'/delete',{method:'POST',body:{version:supplier.version}}),'Tedarikçi silindi.');};
 return <section className="panel" aria-label="Tedarikçiler"><h3>Tedarikçiler</h3>
  <p>Varyant ayrıntılarındaki tedarikçi adı kayıtlı bir tedarikçiyle eşleşirse (büyük/küçük harf fark etmez) varyant ona bağlanır; satın alma önerileri ve stok değeri bu kayda göre gruplanır. Serbest metin de kabul edilmeye devam eder.</p>
  <form onSubmit={create}><label>Ad<input name="name" required maxLength={200}/></label> <label>Not<input name="note" maxLength={500}/></label> <button type="submit" disabled={busy}>Tedarikçi ekle</button></form>
  <p><button type="button" onClick={()=>void refresh()} disabled={busy}>{list?'Listeyi yenile':'Tedarikçileri göster'}</button> <label><input type="checkbox" checked={showInactive} onChange={event=>{setShowInactive(event.target.checked);if(list)void refresh(event.target.checked);}}/> Pasifleri de göster</label></p>
  {error&&<p role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}
  {list&&(list.length===0?<p>Kayıtlı tedarikçi yok.</p>:<table><thead><tr><th>Ad</th><th>Not</th><th>Bağlı varyant</th><th>Durum</th><th>İşlem</th></tr></thead><tbody>{list.map(supplier=><tr key={supplier.id+':'+supplier.version} data-testid={'supplier-'+supplier.id}>
   <td><form onSubmit={event=>rename(supplier,event)}><input name="name" aria-label={'Ad: '+supplier.name} defaultValue={supplier.name} maxLength={200}/> <button type="submit" disabled={busy}>Kaydet</button></form></td>
   <td>{supplier.note}</td><td>{supplier.variants}</td><td>{supplier.active?'Etkin':'Pasif'}</td>
   <td><button type="button" disabled={busy} onClick={()=>toggle(supplier)}>{supplier.active?'Pasifleştir':'Etkinleştir'}</button>{supplier.variants===0&&<> <button type="button" disabled={busy} onClick={()=>remove(supplier)}>Sil</button></>}</td></tr>)}</tbody></table>)}
 </section>;
}
