'use client';
import {useEffect,useLayoutEffect,useRef,useState,type FormEvent} from 'react';
import {api,ApiError} from '../lib/api';
import {companyProfile} from '../lib/company-profile';
import {money} from '../lib/domain';
import {completeOperation,operationKey,operationSignature} from '../lib/mutation-journal';
import {acceptedReceipt,externalDraft,externalIntent,externalList,moneyInput,readReceipt,type ExternalDraft} from '../lib/external-drafts';
import {externalDraftTextFields as textFields,externalDraftForm as formFor,completionRecovery,recoverCompletion,recoveryLabels,type CompletionRecovery} from '../lib/external-draft-recovery';

const path='/inventory/external-drafts';
type Attempt={kind:'complete'|'accept';method:'PATCH'|'POST';path:string;body:Record<string,unknown>;key:string;signature:string;recovery?:CompletionRecovery};
export type ExternalDraftLeaveGuard=()=>boolean;

export function ExternalDrafts({actorId,admin,isCurrent,onUnauthorized,onAccepted,onLeaveGuard}:{actorId:string;admin:boolean;isCurrent:()=>boolean;onUnauthorized:()=>void;onAccepted:()=>void;onLeaveGuard:(guard:ExternalDraftLeaveGuard)=>()=>void}) {
  const [list,setList]=useState<ReturnType<typeof externalList>|null>(null),[selected,setSelected]=useState<string|null>(null),[detail,setDetail]=useState<ExternalDraft|null>(null);
  const [form,setForm]=useState<Record<string,string>>({}),[error,setError]=useState(''),[notice,setNotice]=useState(''),[reading,setReading]=useState(false),[loading,setLoading]=useState(false),[writing,setWriting]=useState(false);
  const [attempt,setAttempt]=useState<Attempt|null>(null),[reviewLocked,setReviewLocked]=useState(false),[catalogueReviewed,setCatalogueReviewed]=useState(false),[zeroStockConfirmed,setZeroStockConfirmed]=useState(false);
  const [recovery,setRecovery]=useState<CompletionRecovery|null>(null),[recoveryReviewed,setRecoveryReviewed]=useState(false);
  const mounted=useRef(false),owner=useRef(isCurrent),flight=useRef(false),sequence=useRef(0),selection=useRef<string|null>(null),readController=useRef<AbortController|null>(null),controllers=useRef(new Set<AbortController>());
  const readTicket=useRef(0);
  const dirty=!!recovery||!!detail&&JSON.stringify(form)!==JSON.stringify(formFor(detail));
  const leaveState=useRef({dirty,pending:!!attempt,writing});
  leaveState.current={dirty,pending:!!attempt,writing};
  owner.current=isCurrent;const current=()=>mounted.current&&owner.current();
  const mutationPending=()=>leaveState.current.pending||leaveState.current.writing||(flight.current&&!readController.current);
  function allowLeave() {
    if(!current())return true;
    if(mutationPending()){
      setError('Kaydetme veya kabul sonucu doğrulanmadan ya da güncel taslak okunurken bu ekrandan ayrılamazsınız. İşlemin bitmesini bekleyin; varsa aynı girişimi yeniden deneyin.');
      return false;
    }
    return !leaveState.current.dirty||window.confirm('Bu taslaktaki değişiklikler henüz kaydedilmedi. Değişiklikleri bırakıp devam etmek istiyor musunuz?');
  }
  useLayoutEffect(()=>{
    const detach=onLeaveGuard(allowLeave);
    const beforeUnload=(event:BeforeUnloadEvent)=>{
      if(current()&&(leaveState.current.dirty||mutationPending())){event.preventDefault();event.returnValue='';}
    };
    window.addEventListener('beforeunload',beforeUnload);
    return()=>{detach();window.removeEventListener('beforeunload',beforeUnload);};
  },[onLeaveGuard]);
  useEffect(()=>{mounted.current=true;void loadList();return()=>{mounted.current=false;++sequence.current;for(const c of controllers.current)c.abort();controllers.current.clear();};},[]);
  function failure(error:unknown){if(!current())return;if(error instanceof ApiError&&error.status===401){onUnauthorized();return;}setError(error instanceof Error?error.message:'Taslak işlemi tamamlanamadı.');}
  async function loadList() {
    if(!current()||flight.current)return;
    const serial=++sequence.current,c=new AbortController();controllers.current.add(c);setLoading(true);setError('');
    try {
      const [profile,raw]=await Promise.all([api<unknown>('/company/profile',{signal:c.signal}),api<unknown>(path,{signal:c.signal})]);
      if(current()&&serial===sequence.current)setList(externalList(raw,companyProfile(profile).id));
    }catch(e){if(!c.signal.aborted&&serial===sequence.current)failure(e);}
    finally{controllers.current.delete(c);if(current()&&serial===sequence.current)setLoading(false);}
  }
  async function open(id:string) {
    if(!current()||flight.current||attempt||!list)return;
    for(const c of controllers.current)c.abort();++sequence.current;selection.current=id;setSelected(id);setDetail(null);setError('');setNotice('');setCatalogueReviewed(false);setZeroStockConfirmed(false);setRecovery(null);setRecoveryReviewed(false);
    await loadDetail(id,list.companyId);
  }
  async function loadDetail(id:string,companyId:string,retained?:CompletionRecovery) {
    const serial=++sequence.current,c=new AbortController();controllers.current.add(c);setLoading(true);
    try {const raw=await api<unknown>(path+'/'+id,{signal:c.signal});if(!current()||serial!==sequence.current||selection.current!==id)return;
      const next=externalDraft(raw,companyId,id),rebased=retained?recoverCompletion(next,retained):null;
      setDetail(next);setForm(rebased?.form??formFor(next));setRecovery(rebased?.recovery??null);setRecoveryReviewed(false);setCatalogueReviewed(false);setZeroStockConfirmed(false);
    }catch(e){if(!c.signal.aborted&&serial===sequence.current)failure(e);}
    finally{controllers.current.delete(c);if(current()&&serial===sequence.current)setLoading(false);}
  }
  function back() {
    if(flight.current||attempt||!allowLeave())return;for(const c of controllers.current)c.abort();++sequence.current;selection.current=null;setSelected(null);setDetail(null);setRecovery(null);setRecoveryReviewed(false);setLoading(false);setError('');setNotice('');void loadList();
  }
  async function refreshRecovery(){
    if(!current()||flight.current||attempt||loading||!detail||!recovery)return;
    const retained=completionRecovery(detail,form);setRecovery(retained);setRecoveryReviewed(false);setError('');
    await loadDetail(detail.id,detail.companyId,retained);
  }
  async function read() {
    if(!current()||flight.current||selected||!list?.readAvailable||!admin)return;
    flight.current=true;const ticket=++readTicket.current;setReading(true);setError('');setNotice('');const c=new AbortController();controllers.current.add(c);readController.current=c;
    const key=crypto.randomUUID(),companyId=list.companyId;
    try {
      const result=await api<unknown>(path+'/read',{method:'POST',body:{page:0,size:100},idempotencyKey:key,signal:c.signal});
      if(!current()||c.signal.aborted||ticket!==readTicket.current)return;readReceipt(result,companyId,key);setNotice('Okuma tamamlandı. Aynı ürünler yeniden oluşturulmadı.');
    }catch(e){if(!c.signal.aborted&&ticket===readTicket.current)failure(e);}
    finally{controllers.current.delete(c);if(readController.current===c)readController.current=null;if(ticket===readTicket.current){flight.current=false;if(current()){setReading(false);if(!c.signal.aborted)void loadList();}}}
  }
  function cancelRead(){++readTicket.current;readController.current?.abort();readController.current=null;flight.current=false;if(current()){setReading(false);setNotice('Okuma bırakıldı. Taslakları yenileyerek kayıtlı sonucu kontrol edebilirsiniz.');}}
  function completionBody(draft:ExternalDraft) {
    const catalogue:Record<string,unknown>={description:form.description??'',images:(form.images??'').split('\n').map(v=>v.trim()).filter(Boolean)};
    for(const [key]of textFields){const value=form[key]??'';if(value.trim())catalogue[key]=value;else if(draft.catalogue[key]!=null&&draft.catalogue[key]!=='')throw new Error('Dolu katalog alanını boş bırakamazsınız.');}
    for(const [field,key]of [['salePrice','salePriceCents'],['listPrice','listPriceCents']]as const){const amount=moneyInput(form[field]??'');if(amount!=null)catalogue[key]=amount;else if(draft.catalogue[key]!=null)throw new Error('Yerel satış/liste fiyatı boş bırakılamaz.');}
    if(form.vatRate!==''){if(!['0','1','10','20'].includes(form.vatRate))throw new Error('KDV seçin.');catalogue.vatRate=Number(form.vatRate);}
    return {version:draft.version,wholesalePriceCents:moneyInput(form.wholesale??''),costCents:moneyInput(form.cost??'',true),catalogue};
  }
  async function write(kind:'complete'|'accept',event?:FormEvent) {
    event?.preventDefault();if(!current()||flight.current||!detail||!admin||reviewLocked)return;
    if(recovery&&(loading||!recovery.freshVersion||recovery.unapplied.length||!recoveryReviewed))return;
    flight.current=true;setWriting(true);setError('');setNotice('');let request=attempt,confirmed=false;
    try {
      if(!request) {
        let body:Record<string,unknown>;
        if(kind==='complete')body=completionBody(detail);
        else {
          if(JSON.stringify(form)!==JSON.stringify(formFor(detail))||!catalogueReviewed||!zeroStockConfirmed||!detail.readyForCatalogue)throw new Error('Önce eksik alanları kaydedip kabul koşullarını onaylayın.');
          const candidate=detail.productCandidate;
          body={companyId:detail.companyId,version:detail.version,reviewHash:detail.reviewHash,catalogueReviewed:true,zeroStockConfirmed:true,
            ...(candidate?{mode:'existing-product',productId:candidate.id,productVersion:candidate.version}:{mode:'new-product'})};
        }
        const target=path+'/'+detail.id+(kind==='accept'?'/accept':''),method=kind==='accept'?'POST':'PATCH';
        const signature=await operationSignature(actorId,method,target,externalIntent(body));if(!current())return;
        request={kind,method,path:target,body,key:operationKey(signature,true),signature,...(kind==='complete'?{recovery:completionRecovery(detail,form)}:{})};setAttempt(request);
      }
      if(!current())return;
      const result=await api<unknown>(request.path,{method:request.method,body:request.body,idempotencyKey:request.key});
      if(!current())return;
      if(request.kind==='accept')acceptedReceipt(result,detail,request.body);
      else {
        const saved=externalDraft(result,detail.companyId,detail.id),body=request.body;
        if(saved.wholesalePriceCents!==body.wholesalePriceCents||saved.costCents!==body.costCents||Object.entries(body.catalogue as Record<string,unknown>).some(([k,v])=>JSON.stringify(saved.catalogue[k])!==JSON.stringify(v)))throw new Error('Tamamlama yanıtı uyuşmadı; aynı işlemi koruyun.');
      }
      completeOperation(request.signature,true);setAttempt(null);setRecovery(null);setRecoveryReviewed(false);confirmed=true;
      setNotice(request.kind==='accept'?'Yerel kataloğa kabul edildi. Depo sayımı bekliyor; kabul anındaki stok 0.':'Eksik alanlar kaydedildi. Kabul için güncel taslağı inceleyin.');
    }catch(e){
      if(!current())return;
      if(e instanceof ApiError&&e.code==='IDEMPOTENCY_CONFLICT'){setReviewLocked(true);setError('İşlem anahtarı farklı niyete bağlı. Kayıt incelemesi gerekli; aynı anahtar korunuyor.');}
      else if(e instanceof ApiError&&e.status===409&&['EXTERNAL_DRAFT_CHANGED','EXTERNAL_PRODUCT_TARGET_CHANGED','EXTERNAL_VARIANT_OPTIONS_CONFLICT'].includes(e.code??'')){
        if(request)completeOperation(request.signature,true);setAttempt(null);setCatalogueReviewed(false);setZeroStockConfirmed(false);failure(e);
        const retained=request?.kind==='complete'&&e.code==='EXTERNAL_DRAFT_CHANGED'?request.recovery:undefined;
        if(retained){setRecovery(retained);setRecoveryReviewed(false);}
        if(detail&&current())await loadDetail(detail.id,detail.companyId,retained);
      }
      else if(e instanceof ApiError&&e.status>=400&&e.status<500&&![408,409,429].includes(e.status)){
        if(request)completeOperation(request.signature,true);setAttempt(null);failure(e);
      }else failure(e);
    }finally{flight.current=false;if(current())setWriting(false);}
    if(confirmed&&current()){await loadDetail(detail.id,detail.companyId);if(request?.kind==='accept'&&current())onAccepted();}
  }

  const blocked=writing||!!attempt||!!recovery&&loading,editable=admin&&detail?.state==='incomplete';
  const completionBlocked=blocked||!!recovery&&(!recovery.freshVersion||recovery.unapplied.length>0||!recoveryReviewed);
  return <section className="panel" aria-label="Dış ürün taslakları"><div className="panel-heading"><h2>Trendyol ürün taslakları</h2><div className="table-actions">
    {selected?<button className="button secondary" disabled={blocked} onClick={back}>Taslak listesine dön</button>:<><button className="button secondary" disabled={loading||reading} onClick={()=>void loadList()}>Taslakları yenile</button><button className="button primary" disabled={!admin||!list?.readAvailable||loading||reading} onClick={()=>void read()}>V2 ürünlerini oku</button>{reading&&<button className="button secondary" onClick={cancelRead}>Okumayı bırak</button>}</>}
  </div></div>
  <p className="info-note">Kanal miktarı depo sayımı değildir. Satış fiyatı, toptan fiyat ve maliyet ayrı alanlardır. Yerel kabul yeni varyantı sıfır stokla açar; depo sayımı ayrıca kaydedilir.</p>
  {!selected&&list&&!list.readAvailable&&<p className="muted">Bu ortamda V2 okuma bağlantısı kapalı. Kayıtlı taslakları yönetebilirsiniz.</p>}
  {error&&<p className="notice error" role="alert">{error}</p>}{notice&&<p className="notice" role="status">{notice}</p>}{loading&&<p role="status">Taslak yükleniyor…</p>}
  {recovery&&<section className="info-note" aria-label="Korunan taslak düzenlemeleri"><h3>Düzenlemeleriniz korundu</h3>
    <p>Eski sürümle gönderilen tamamlama reddedildi. Güncel kaynakta değiştirmediğiniz alanlar yenilenir; düzenlediğiniz alanlar aşağıda korunur. Karşılaştırmadan yeni kayıt gönderilmez.</p>
    <div className="table-wrap"><table><thead><tr><th>Alan</th><th>Korunan girdi</th><th>Güncel kayıt</th></tr></thead><tbody>{Object.entries(recovery.edits).map(([key,value])=><tr key={key}><th scope="row">{recoveryLabels[key]}</th><td>{value||'Boş'}</td><td>{recovery.sourceValues?(recovery.sourceValues[key]||'Boş'):'Henüz doğrulanmadı'}</td></tr>)}</tbody></table></div>
    {recovery.unapplied.length>0?<p role="alert">Güncel kayıt veya değişmez kimlik nedeniyle bu düzenlemeler forma aktarılmadı. Korunan girdileri kopyalayıp güncel kaynağı inceleyin; otomatik yazma yoktur.</p>:recovery.freshVersion?<label><input type="checkbox" checked={recoveryReviewed} disabled={blocked||!admin} onChange={e=>setRecoveryReviewed(e.target.checked)}/>Güncel kaynakla korunan düzenlemelerimi karşılaştırdım.</label>:<button className="button secondary" disabled={blocked||loading} onClick={()=>void refreshRecovery()}>Güncel taslağı yeniden oku</button>}
  </section>}
  {!selected&&list&&<div className="table-wrap"><table><thead><tr><th>Ürün / barkod</th><th>Kanal gözlemi</th><th>Durum</th><th>İşlem</th></tr></thead><tbody>{list.items.map(d=><tr key={d.id}><td>{String(d.catalogue.title??'Adı eksik')}<small className="mono">{d.observation.barcode}</small></td><td>Kanal miktarı: {d.observation.channelQuantity??'Bilinmiyor'}<small>Satış fiyatı: {d.observation.salePriceCents==null?'Bilinmiyor':money(d.observation.salePriceCents)}</small></td><td>{d.state==='accepted-local'?'Yerel kabul kaydı':d.state==='already-local'?'Yerel barkod mevcut':d.state==='identity-conflict'?'Kimlik çakışması':'Eksik bilgi taslağı'}</td><td><button className="text-button" onClick={()=>void open(d.id)}>Taslağı incele</button></td></tr>)}</tbody></table>{list.items.length===0&&<p className="muted">Kayıtlı taslak yok.</p>}</div>}
  {selected&&detail&&<div className="stack"><h3>{String(detail.catalogue.title??'Eksik ürün')}</h3><p className="mono">Barkod: {detail.observation.barcode}</p>
    {detail.state==='accepted-local'?<p className="info-note">Yerel kabul kaydı: {detail.accepted?.productId}. Kabul anındaki yeni varyant stoğu 0; depo sayımı ayrı bekliyor.</p>:detail.state!=='incomplete'?<p role="alert">Bu barkod yerel kayıt veya kimlik incelemesi gerektiriyor. Yeni varyant kabulü kapalı.</p>:<>
    <p className="muted">Kanal miktarı: {detail.observation.channelQuantity??'Bilinmiyor'} · Kanaldaki satış: {detail.observation.salePriceCents==null?'Bilinmiyor':money(detail.observation.salePriceCents)} · Müşteriye görünen: {detail.observation.customerPriceCents==null?'Bilinmiyor':money(detail.observation.customerPriceCents)}</p>
    <form onSubmit={event=>void write('complete',event)}><fieldset className="variant-fieldset" disabled={blocked||!editable}><legend>Eksik alanları tamamla</legend><div className="form-grid">
      {textFields.map(([key,label])=><label className="field" key={key}><span>{label}</span><input value={form[key]??''} maxLength={key==='modelCode'?40:key==='category'?200:100} readOnly={(key==='modelCode'||key==='stockCode')&&detail.observation[key]!=null} onChange={e=>setForm(old=>({...old,[key]:e.target.value}))}/></label>)}
      {([['salePrice','Yerel satış fiyatı (₺)'],['listPrice','Yerel liste fiyatı (₺)'],['wholesale','Toptan fiyat (₺)'],['cost','Maliyet (₺)']]as const).map(([key,label])=><label className="field" key={key}><span>{label}</span><input inputMode="decimal" value={form[key]??''} onChange={e=>setForm(old=>({...old,[key]:e.target.value}))}/></label>)}
      <label className="field"><span>KDV (%)</span><select value={form.vatRate??''} onChange={e=>setForm(old=>({...old,vatRate:e.target.value}))}><option value="">Seçin</option>{[0,1,10,20].map(v=><option key={v} value={v}>{v}</option>)}</select></label>
      <label className="field"><span>Açıklama</span><textarea value={form.description??''} maxLength={30000} onChange={e=>setForm(old=>({...old,description:e.target.value}))}/></label>
      <label className="field"><span>İncelenen görsel adresleri (her satıra bir adres)</span><textarea value={form.images??''} onChange={e=>setForm(old=>({...old,images:e.target.value}))}/></label>
    </div></fieldset><button className="button secondary" disabled={completionBlocked||!admin}>Eksik alanları kaydet</button></form>
    {detail.productCandidate&&<p className="info-note">Varyant mevcut {detail.productCandidate.name} ürününe eklenecek. Ürünün adı, kategorisi ve mevcut stokları korunur.</p>}
    {detail.variantOptionsConflict&&<p className="notice error" role="alert">Bu üründe aynı renk/beden zaten mevcut. Mevcut varyant korunuyor; taslağın renk ve bedenini yeniden inceleyip kaydedin.</p>}
    {dirty&&<p className="muted">Kabulden önce düzenlenen alanları kaydedin.</p>}
    <fieldset className="variant-fieldset" disabled={blocked||!admin||dirty}><legend>Yerel katalog kabulü</legend><label><input type="checkbox" checked={catalogueReviewed} onChange={e=>setCatalogueReviewed(e.target.checked)}/>Kimlik, renk/beden ve ayrı fiyat alanlarını inceledim.</label><label><input type="checkbox" checked={zeroStockConfirmed} onChange={e=>setZeroStockConfirmed(e.target.checked)}/>Yeni varyant 0 stokla başlasın; fiziksel depo sayımını ayrıca yapacağım.</label></fieldset>
    <button className="button primary" disabled={blocked||!admin||dirty||!detail.readyForCatalogue||!catalogueReviewed||!zeroStockConfirmed} onClick={()=>void write('accept')}>Yerel kataloğa kabul et</button>
    </>}{attempt&&<div className="info-note"><p>Sonuç doğrulanana kadar aynı işlem ve anahtar korunuyor.</p><button className="button secondary" disabled={writing||reviewLocked} onClick={()=>void write(attempt.kind)}>Aynı işlemi yeniden dene</button></div>}
  </div>}
  </section>;
}
