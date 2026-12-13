'use client';

import { FormEvent, useRef, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { completeOperation, operationKey, operationSignature } from '../lib/mutation-journal';
import './user-access.css';

export type AccessUser = { id: string; email: string; name: string; role: string; active: boolean; capabilities?:string[]; capabilityOverrides?:PermissionOverrides; accessVersion?:number };
export type AccessChange = { user: AccessUser; changed: boolean; revokedSessions: number };
type AccessBody = { role: 'admin' | 'operator'; active: boolean };
type Attempt = { targetId: string; body: AccessBody; signature: string; key: string };
function validAccessChange(value: unknown, request: Attempt): value is AccessChange {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const response = value as Record<string, unknown>;
  if (!response.user || typeof response.user !== 'object' || Array.isArray(response.user)) return false;
  const user = response.user as Record<string, unknown>;
  return typeof user.id === 'string' && user.id.toLowerCase() === request.targetId
    && typeof user.name === 'string' && user.name.length > 0
    && typeof user.email === 'string' && user.email.length > 0
    && user.role === request.body.role && user.active === request.body.active
    && typeof response.changed === 'boolean'
    && typeof response.revokedSessions === 'number' && Number.isSafeInteger(response.revokedSessions) && response.revokedSessions >= 0;
}

// onChanged refreshes the team and rechecks /auth/me when the current account is
// changed or a request returns 401/403. The parent owns the signed-in session.
export function UserAccessControls({ users, currentUserId, onChanged, busy = false }: {
  users: AccessUser[];
  currentUserId: string;
  onChanged: (targetId: string) => void | Promise<void>;
  busy?: boolean;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [role, setRole] = useState<AccessBody['role']>('operator');
  const [active, setActive] = useState(true);
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [reviewRequired, setReviewRequired] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [permissionTargetId,setPermissionTargetId]=useState<string|null>(null);
  const [permissionBusy,setPermissionBusy]=useState(false);
  const inFlight = useRef(false);
  const selected = users.find(user => user.id === selectedId);
  const adminCount = users.filter(user => user.active && user.role === 'admin').length;
  const removesLastAdmin = !!selected && selected.active && selected.role === 'admin' && adminCount <= 1 && (!active || role !== 'admin');
  const changed = !!selected && (selected.role !== role || selected.active !== active);
  const disabled = busy || sending || !!attempt || permissionBusy;

  function choose(user: AccessUser) {
    if (disabled) return;
    setPermissionTargetId(null);setSelectedId(user.id); setRole(user.role === 'admin' ? 'admin' : 'operator'); setActive(user.active); setError(''); setNotice('');
  }

  async function save(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (inFlight.current || busy || !selectedId || (!attempt && (!changed || removesLastAdmin))) return;
    inFlight.current = true; setSending(true); setError(''); setNotice('');
    let request = attempt;
    let result: AccessChange | undefined;
    let recheckAuth = false;
    try {
      if (!request) {
        const targetId = selectedId.toLowerCase();
        const body: AccessBody = { role, active };
        const signature = await operationSignature(currentUserId.toLowerCase(), 'PATCH', `/users/${targetId}/access`, body);
        request = { targetId, body, signature, key: operationKey(signature, true) };
        setAttempt(request);
      }
      const response = await api<unknown>(`/users/${request.targetId}/access`, { method: 'PATCH', body: request.body, idempotencyKey: request.key });
      if (!validAccessChange(response, request)) throw new ApiError('Erişim işleminin yanıtı doğrulanamadı. Aynı işlemi yeniden deneyin.', 0);
      result = response;
      // A journal cleanup problem after a confirmed response is local. The
      // retained key still makes the same request safe to replay.
      try { completeOperation(request.signature, true); } catch { /* Keep the durable replay key. */ }
      setAttempt(null); setSelectedId(null);
      setNotice(result.changed ? 'Erişim güncellendi. Kullanıcının bütün açık oturumları kapatıldı.' : 'Kullanıcının erişimi zaten bu durumda.');
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409 && failure.code === 'IDEMPOTENCY_CONFLICT') {
        if (request) setAttempt(request);
        setReviewRequired(true);
        setError('Bu işlem anahtarı başka veriye bağlı. Erişim durumunu ve denetim kaydını başka bir yöneticiyle kontrol edin. Bu pencerede yeni işlem başlatılamaz.');
      } else if (failure instanceof ApiError && failure.status >= 400 && failure.status < 500) {
        if (request) { try { completeOperation(request.signature, true); } catch { /* Same key remains safe. */ } }
        setAttempt(null);
        setError(failure.message);
        recheckAuth = failure.status === 401 || failure.status === 403;
      } else {
        setError(failure instanceof Error ? failure.message : 'İşlem sonucu doğrulanamadı.');
        if (request) setAttempt(request);
      }
    } finally { inFlight.current = false; setSending(false); }
    // Refresh failures must not turn a confirmed write into an uncertain write.
    if (result || recheckAuth) {
      try { await onChanged(recheckAuth ? currentUserId : result!.user.id); }
      catch { setError(result ? 'Erişim kaydedildi; güncel ekip bilgileri alınamadı. Sayfayı yenileyin.' : 'Oturum durumu alınamadı. Sayfayı yenileyin.'); }
    }
  }

  return <div className="user-access">
    <p className="muted small user-access-explanation">Hesabı kapatmak giriş yapmasını engeller. Yetki veya durum değiştiğinde kullanıcının bütün açık oturumları kapanır.</p>
    {notice && <div className="notice inset" role="status">{notice}</div>}
    {error && <div className="notice error inset" role="alert">{error}</div>}
    {attempt && <div className="user-access-retry" role="status"><p>{reviewRequired ? 'İşlem anahtarı inceleme için korunuyor. Erişim ve denetim kayıtları kontrol edilmeli.' : 'Yanıt doğrulanamadı. Sonuç kontrol edilene kadar bu işlem korunuyor.'}</p>{!reviewRequired && <button className="button secondary small-button" disabled={sending || busy} onClick={() => void save()}>{sending ? 'Kontrol ediliyor…' : 'Aynı işlemi yeniden dene'}</button>}</div>}
    <div className="table-scroll"><table><thead><tr><th>Ad</th><th>E-posta</th><th>Yetki</th><th>Durum</th><th>Erişim</th></tr></thead><tbody>{users.map(user => <tr key={user.id}><td><strong>{user.name}</strong>{user.id === currentUserId && <span className="user-access-self">Siz</span>}</td><td>{user.email}</td><td>{user.role === 'admin' ? 'Yönetici' : 'Operatör'}</td><td>{user.active ? 'Aktif' : 'Kapalı'}</td><td><div className="user-access-row-actions"><button className="text-button" disabled={disabled} onClick={() => choose(user)} aria-label={`${user.name} erişimini düzenle`}>Düzenle</button>{Number.isSafeInteger(user.accessVersion)&&Number(user.accessVersion)>0&&<button type="button" className="text-button" disabled={disabled} aria-label={`${user.name} işlem izinlerini düzenle`} onClick={()=>{setSelectedId(null);setPermissionTargetId(user.id);setError('');setNotice('');}}>İşlem izinleri</button>}</div></td></tr>)}</tbody></table></div>
    {permissionTargetId&&users.find(user=>user.id===permissionTargetId)&&<UserPermissionControls key={permissionTargetId} user={users.find(user=>user.id===permissionTargetId)!} actorId={currentUserId} busy={busy||sending||!!attempt} onBusy={setPermissionBusy} onClose={()=>setPermissionTargetId(null)} onChanged={async target=>{
      setPermissionTargetId(null);setNotice('İşlem izinleri güncellendi. Hedef kullanıcının oturumları kapatıldı.');
      try{await onChanged(target);}catch{setError('İzin kaydı tamamlandı; güncel ekip bilgileri alınamadı. Sayfayı yenileyin.');}
    }}/>}
    {selected && <form className="user-access-form" onSubmit={event => void save(event)} aria-label={`${selected.name} erişimi`}>
      <div><h3>{selected.name} · Erişim</h3><p className="muted small">{selected.email}</p></div>
      <div className="form-grid"><label className="field"><span>Yetki</span><select value={role} onChange={event => setRole(event.target.value as AccessBody['role'])} disabled={disabled}><option value="operator">Operatör · ürün ve yayın</option><option value="admin">Yönetici · bütün işlemler</option></select></label><label className="field"><span>Hesap durumu</span><select value={active ? 'active' : 'closed'} onChange={event => setActive(event.target.value === 'active')} disabled={disabled}><option value="active">Aktif · giriş yapabilir</option><option value="closed">Kapalı · giriş yapamaz</option></select></label></div>
      {selected.id === currentUserId && changed && <p className="user-access-warning">Kendi hesabınızı değiştiriyorsunuz. Kaydettiğinizde bu oturum da kapanır.</p>}
      {removesLastAdmin && <p className="user-access-warning" role="alert">Son aktif yönetici kapatılamaz veya operatöre dönüştürülemez. Önce başka bir aktif yönetici atayın.</p>}
      <div className="user-access-actions"><button type="button" className="button secondary" disabled={disabled} onClick={() => { setSelectedId(null); setError(''); }}>Vazgeç</button><button className="button primary" disabled={disabled || !changed || removesLastAdmin}>{sending ? 'Kaydediliyor…' : 'Erişimi kaydet ve oturumları kapat'}</button></div>
    </form>}
  </div>;
}

const permissionKeys=['catalog.edit','price.edit','stock.adjust','channel.publish']as const;
type PermissionKey=typeof permissionKeys[number];
type PermissionOverrides=Partial<Record<PermissionKey,boolean>>|null;
type PermissionUser=AccessUser&{capabilityOverrides:PermissionOverrides;accessVersion:number;capabilities:PermissionKey[]};
type PermissionBody={accessVersion:number;capabilityOverrides:PermissionOverrides};
type PermissionAttempt={body:PermissionBody;signature:string;key:string};
const permissionLabels:Record<PermissionKey,string>={'catalog.edit':'Ürün bilgisi düzenleme','price.edit':'Fiyat değiştirme','stock.adjust':'Stok düzeltme','channel.publish':'Kanalda yayımlama'};
const normalizedPermissions=(value:PermissionOverrides):PermissionOverrides=>{const entries=permissionKeys.flatMap(key=>typeof value?.[key]==='boolean'?[[key,value[key]]]:[]);return entries.length?Object.fromEntries(entries):null;};
function permissionResponse(value:unknown,user:AccessUser,request:PermissionAttempt):value is {user:PermissionUser;changed:boolean;revokedSessions:number}{
 if(!value||typeof value!=='object'||Array.isArray(value))return false;
 const result=value as Record<string,unknown>,u=result.user as Record<string,unknown>|undefined;
 if(!u||typeof u!=='object'||u.id!==user.id||u.role!==user.role||u.active!==user.active||typeof u.name!=='string'||typeof u.email!=='string'||typeof result.changed!=='boolean'||!Number.isSafeInteger(result.revokedSessions)||Number(result.revokedSessions)<0)return false;
 const raw=u.capabilityOverrides;if(raw!==null&&(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).some(key=>!permissionKeys.includes(key as PermissionKey)||typeof(raw as Record<string,unknown>)[key]!=='boolean')))return false;
 const overrides=normalizedPermissions(raw as PermissionOverrides);
 if(JSON.stringify(overrides)!==JSON.stringify(request.body.capabilityOverrides)||u.accessVersion!==request.body.accessVersion+(result.changed?1:0)||!Array.isArray(u.capabilities))return false;
 const expected=permissionKeys.filter(key=>overrides?.[key]??(user.role==='admin'||key!=='stock.adjust'));
 const capabilities=u.capabilities;
 return capabilities.length===expected.length&&expected.every((key,index)=>capabilities[index]===key);
}

function UserPermissionControls({user,actorId,busy,onBusy,onClose,onChanged}:{user:AccessUser;actorId:string;busy:boolean;onBusy:(busy:boolean)=>void;onClose:()=>void;onChanged:(id:string)=>Promise<void>}){
 const [overrides,setOverrides]=useState<PermissionOverrides>(()=>normalizedPermissions(user.capabilityOverrides??null));
 const [version]=useState(user.accessVersion!);
 const [attempt,setAttempt]=useState<PermissionAttempt|null>(null),[sending,setSending]=useState(false),[review,setReview]=useState(false),[error,setError]=useState('');
 const flight=useRef(false),locked=busy||sending||!!attempt;
 const changed=JSON.stringify(normalizedPermissions(user.capabilityOverrides??null))!==JSON.stringify(normalizedPermissions(overrides));
 function choose(key:PermissionKey,value:string){if(locked)return;setOverrides(current=>{const next={...current};if(value==='default')delete next[key];else next[key]=value==='allow';return normalizedPermissions(next);});}
 async function save(event?:FormEvent<HTMLFormElement>){
  event?.preventDefault();if(flight.current||busy||review||(!attempt&&!changed))return;
  flight.current=true;setSending(true);onBusy(true);setError('');let request=attempt,confirmed=false;
  try{
   if(!request){const body={accessVersion:version,capabilityOverrides:normalizedPermissions(overrides)},signature=await operationSignature(actorId.toLowerCase(),'PATCH',`/users/${user.id.toLowerCase()}/permissions`,body);request={body,signature,key:operationKey(signature,true)};setAttempt(request);}
   const value=await api<unknown>(`/users/${user.id.toLowerCase()}/permissions`,{method:'PATCH',body:request.body,idempotencyKey:request.key});
   if(!permissionResponse(value,user,request))throw new ApiError('İzin yanıtı doğrulanamadı. Alanları değiştirmeden aynı işlemi yeniden deneyin.',0);
   try{completeOperation(request.signature,true);}catch{/* Keep the same durable replay key. */}setAttempt(null);confirmed=true;
  }catch(failure){
   if(failure instanceof ApiError&&failure.status===409&&failure.code==='IDEMPOTENCY_CONFLICT'){setReview(true);setError('İşlem anahtarı başka veriye bağlı. Güncel izinleri ve denetim kaydını başka bir yöneticiyle inceleyin.');}
   else if(failure instanceof ApiError&&failure.status>=400&&failure.status<500){if(request){try{completeOperation(request.signature,true);}catch{/* Retain replay key. */}}setAttempt(null);setReview(true);setError(failure.message);}
   else{setAttempt(request);setError(failure instanceof Error?failure.message:'İzin işleminin sonucu doğrulanamadı.');}
  }finally{flight.current=false;setSending(false);onBusy(false);}
  if(confirmed)await onChanged(user.id);
 }
 return <form className="user-permissions-form" onSubmit={event=>void save(event)} aria-label={`${user.name} işlem izinleri`}>
  <div><h3>{user.name} · İşlem izinleri</h3><p className="muted small">Rol varsayılanı mevcut davranışı korur. Operatör ürün, fiyat ve yayın işlemlerini yapabilir; stok işlemleri için yönetici veya açık stok izni gerekir. Yönetici kullanıcı yönetimi yetkisini korur.</p></div>
  <div className="user-permission-grid">{permissionKeys.map(key=><label className="field" key={key}><span>{permissionLabels[key]}</span><select value={overrides?.[key]===undefined?'default':overrides[key]?'allow':'deny'} disabled={locked||review} onChange={event=>choose(key,event.target.value)}><option value="default">Rol varsayılanı · {user.role==='admin'||key!=='stock.adjust'?'İzinli':'Kapalı'}</option><option value="allow">Açıkça izin ver</option><option value="deny">İzin verme</option></select></label>)}</div>
  <p className="user-access-warning">Kaydetmek hedef kullanıcının bütün oturumlarını kapatır; diğer hesaplar etkilenmez.{user.id===actorId?' Kendi oturumunuz da kapanır.':''}</p>
  {error&&<p className="notice error" role="alert">{error}</p>}
  {attempt&&!review&&<p role="status">Yanıt doğrulanana kadar alanlar ve işlem anahtarı korunur.</p>}
  <div className="user-access-actions"><button type="button" className="button secondary" disabled={locked} onClick={onClose}>Vazgeç</button>{!review&&<button type="submit" className="button primary" disabled={busy||sending||(!attempt&&!changed)}>{sending?'Kaydediliyor…':attempt?'Aynı izin işlemini yeniden dene':'İzinleri kaydet ve oturumları kapat'}</button>}{review&&!attempt&&<button type="button" className="button secondary" disabled={busy||sending} onClick={()=>void onChanged(user.id)}>Güncel izinleri yeniden yükle</button>}</div>
 </form>;
}
