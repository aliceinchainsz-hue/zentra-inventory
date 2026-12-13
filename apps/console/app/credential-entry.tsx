'use client';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError } from '../lib/api';
import { companyProfile } from '../lib/company-profile';
import { entryChallenge, entryReceipt, entryRequest, entryStatus, EntryRequestError, secureEntryOrigin, type Challenge, type EntryStatus } from '../lib/credential-entry';

export function CredentialEntry({ actorId, isCurrent, onUnauthorized }: { actorId: string; isCurrent: () => boolean; onUnauthorized: () => void }) {
  const [status, setStatus] = useState<EntryStatus | null>(null), [company, setCompany] = useState(''), [challenge, setChallenge] = useState<Challenge | null>(null);
  const [pending, setPending] = useState(false), [busy, setBusy] = useState(false), [message, setMessage] = useState(''), [revision, setRevision] = useState(0);
  const mounted = useRef(false), flight = useRef(false), controller = useRef<AbortController | null>(null), form = useRef<HTMLFormElement>(null);
  const owner = () => mounted.current && isCurrent();
  const storageKey = `inventory.credential-entry.pending.${actorId}`;
  const clearFields = () => { form.current?.reset(); };
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; controller.current?.abort(); clearFields(); }; }, []);
  useEffect(() => {
    let active = true; const c = new AbortController(); setStatus(null); setMessage('');
    void Promise.all([api<unknown>('/company/profile', { signal: c.signal }), api<unknown>('/settings/trendyol/credential-entry', { signal: c.signal })]).then(([p, s]) => {
      if (!active || !owner()) return;
      const profile = companyProfile(p), value = entryStatus(s, profile.id); setCompany(profile.displayName); setStatus(value);
      if (value.available) {
        try {
          const stored = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null');
          if (stored) {
            // Persist only the non-secret receipt selector, never form values.
            const candidate = { companyId: stored.companyId, sellerId: stored.sellerId, environment: stored.environment, challengeId: stored.challengeId, expiresAt: stored.expiresAt, version: stored.version,action:stored.action };
            entryReceipt({ ...candidate, version: candidate.version + 1, configured: candidate.action==='store', writesEnabled: false, providerContacted: false }, candidate);
            if (candidate.companyId !== value.companyId || candidate.sellerId !== value.sellerId || candidate.environment !== value.environment) throw new Error('binding');
            setChallenge(candidate); setPending(true); setMessage('Önceki gönderimin sonucunu kontrol edin.');
          }
        } catch { setPending(true); setMessage('Önceki işlem bilgisi doğrulanamadı. Yeni bilgi göndermeden yönetici incelemesi gerekli.'); }
      }
    }).catch(error => {
      if (!active || !owner()) return;
      if (error instanceof ApiError && error.status === 401) { onUnauthorized(); return; }
      setMessage('Güvenli giriş durumu doğrulanamadı.');
    });
    return () => { active = false; c.abort(); };
  // The parent keys this component by the exact authenticated admission.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revision]);
  const secure = typeof window !== 'undefined' && secureEntryOrigin(process.env.NEXT_PUBLIC_API_URL ?? '/api', location.origin, window.isSecureContext);
  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (flight.current || !owner()) return; flight.current = true; setBusy(true); setMessage('');
    const c = new AbortController(); controller.current = c;
    try { await action(c.signal); }
    catch (error) {
      if (!owner()) return;
      if (error instanceof EntryRequestError && error.status === 401) { clearFields(); onUnauthorized(); return; }
      setMessage('İşlem sonucu doğrulanamadı. Bilgileri yeniden göndermeden sonucu kontrol edin.');
    } finally { if (owner()) setBusy(false); flight.current = false; }
  }
  const prepare = (action:'store'|'revoke'='store') => run(async signal => {
    if (!status?.available || !secure || pending) return;
    const next = entryChallenge(await entryRequest('/prepare', { companyId: status.companyId, sellerId: status.sellerId, environment: status.environment, version: status.version,action }, signal), {...status,action});
    if (owner()) setChallenge(next);
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!challenge || pending || flight.current || !secure || !owner()) return;
    const data = new FormData(event.currentTarget), apiKey = data.get('apiKey'), apiSecret = data.get('apiSecret');
    if (data.get('reviewed') !== 'on' || (challenge.action==='store'&&(typeof apiKey !== 'string' || typeof apiSecret !== 'string' || !/^\S{1,512}$/.test(apiKey) || !/^\S{1,512}$/.test(apiSecret))) || Date.parse(challenge.expiresAt) <= Date.now()) { clearFields(); setChallenge(null); setMessage('Giriş süresi veya alanlar doğrulanamadı. Yeniden başlayın.'); return; }
    try { sessionStorage.setItem(storageKey, JSON.stringify(challenge)); } catch { clearFields(); setMessage('İşlem sonucunu takip etmek için tarayıcı oturum alanı kullanılamıyor. Gönderim yapılmadı.'); return; }
    setPending(true); clearFields();
    void run(async signal => {
      const body = { companyId: challenge.companyId, sellerId: challenge.sellerId, environment: challenge.environment, version: challenge.version, challengeId: challenge.challengeId,action:challenge.action, ...(challenge.action==='store'?{apiKey,apiSecret}:{}) };
      let raw: unknown; try { raw = await entryRequest(challenge.action==='store'?'/submit':'/revoke', body, signal); } finally { Reflect.deleteProperty(body, 'apiKey'); Reflect.deleteProperty(body, 'apiSecret'); }
      const receipt = entryReceipt(raw, challenge);
      if (!owner()) return; sessionStorage.removeItem(storageKey); setPending(false); setChallenge(null); setStatus(s => s?.available ? { ...s, configured: receipt.configured, version: receipt.version, pending: false } : s);
      setMessage(receipt.configured?'Kimlik bilgileri şifreli saklandı. Trendyol bağlantısı henüz sınanmadı; dış yazma kapalı.':'Saklanan bilgiler kaldırıldı. Trendyol tarafındaki anahtarı ayrıca kendi panelinizden iptal edin.');
    });
  }
  const reconcile = () => run(async signal => {
    if (!challenge || !secure) return;
    const raw = await entryRequest(`/receipts/${challenge.challengeId}`, undefined, signal);
    if ((raw as { state?: unknown })?.state === 'unconfirmed') { if (owner()) setMessage('Gönderim sonucu henüz doğrulanamadı. Yeni bilgi göndermeden yönetici incelemesi gerekli.'); return; }
    const receipt = entryReceipt(raw, challenge); if (!owner()) return;
    sessionStorage.removeItem(storageKey); setPending(false); setChallenge(null); setStatus(s => s?.available ? { ...s, configured: receipt.configured, version: receipt.version, pending: false } : s);
    setMessage(receipt.configured?'Saklama sonucu doğrulandı. Trendyol bağlantısı henüz sınanmadı; dış yazma kapalı.':'Bilgilerin kaldırıldığı doğrulandı. Trendyol tarafındaki anahtarı kendi panelinizden iptal edin.');
  });
  const cancel=()=>run(async signal=>{if(!challenge)return;clearFields();const result=await entryRequest('/cancel',{challengeId:challenge.challengeId},signal) as {state?:unknown};if(!owner())return;if(result.state!=='cancelled')throw new Error('cancel-unconfirmed');setChallenge(null);setMessage('Giriş işlemi iptal edildi.');});
  return <section className="panel" aria-label="Trendyol güvenli anahtar girişi"><div className="panel-heading"><h2>Trendyol API bilgileri</h2></div>
    {!status ? <p role="status">Giriş durumu kontrol ediliyor…</p> : !status.available || !secure ? <><p>Bu ortamda güvenli API bilgisi girişi hazır değil.</p><p className="muted">Özel HTTPS erişimi ve firma hesabına bağlı güvenli sır saklama servisi hazırlanmalı. API anahtarı ve secret bilgilerini sohbet veya ekran görüntüsüyle paylaşmayın.</p></> : <>
      <dl className="detail-list"><div><dt>Firma</dt><dd>{company}</dd></div><div><dt>Satıcı numarası</dt><dd>{status.sellerId}</dd></div><div><dt>Trendyol ortamı</dt><dd>{status.environment === 'stage' ? 'Test (stage)' : 'Üretim'}</dd></div><div><dt>Saklama durumu</dt><dd>{status.configured ? 'Bilgiler saklama servisinde tanımlı' : 'Bilgiler henüz tanımlanmadı'}</dd></div></dl>
      <p className="muted">Bilgileri doğrudan bu forma girin. Mevcut değerler gösterilmez. Bu işlem bağlantı testi veya dış mağazada değişiklik yapmaz.</p>
      {pending || status.pending ? <><p>Önceki gönderimin sonucu bekleniyor.</p><button className="button secondary" disabled={busy || !challenge} onClick={() => void reconcile()}>Sonucu kontrol et</button></> : challenge ? <form ref={form} onSubmit={submit} className="stack" autoComplete="off"><fieldset disabled={busy} className="stack">{challenge.action==='store'&&<><label className="field"><span>API anahtarı</span><input name="apiKey" type="password" autoComplete="off" spellCheck={false} autoCapitalize="none" required maxLength={512}/></label><label className="field"><span>API secret</span><input name="apiSecret" type="password" autoComplete="off" spellCheck={false} autoCapitalize="none" required maxLength={512}/></label></>}<label><input name="reviewed" type="checkbox" required/> Firma, satıcı numarası ve ortamı kontrol ettim.</label><div className="dialog-actions"><button type="button" className="button secondary" onClick={() => void cancel()}>Vazgeç</button><button className="button primary">{challenge.action==='store'?'Güvenli saklamaya gönder':'Kayıtlı bilgileri kaldır'}</button></div></fieldset></form> : <><button className="button primary" disabled={busy} onClick={() => void prepare()}>{status.configured ? 'Yeni API bilgileri gir' : 'API bilgilerini gir'}</button>{status.configured&&<button className="button secondary" disabled={busy} onClick={()=>void prepare('revoke')}>Kayıtlı bilgileri kaldır</button>}</>}
    </>}
    {message && <p role="status" className="info-note">{message}</p>}
    {!busy && !pending && !challenge && <button className="text-button" onClick={() => setRevision(v => v + 1)}>Giriş durumunu yeniden kontrol et</button>}
  </section>;
}
