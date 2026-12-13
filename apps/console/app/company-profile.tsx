'use client';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { companyProfile, type CompanyProfile as Profile } from '../lib/company-profile';

// The parent keys this component by the exact session admission, including a
// same-account re-login. No profile or pending read is shared between admissions.
export function CompanyProfile({ onUnauthorized, onAccepted }: { onUnauthorized: () => void; onAccepted?: (profile:Profile)=>void }) {
  const accepted=useRef(onAccepted);accepted.current=onAccepted;
  const [profile, setProfile] = useState<Profile | null>(null);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setProfile(null); setError('');
    void api<unknown>('/company/profile', { signal: controller.signal }).then(value => {
      if (active) { const profile=companyProfile(value);setProfile(profile);accepted.current?.(profile); }
    }).catch(error => {
      if (!active) return;
      if (error instanceof ApiError && error.status === 401) { onUnauthorized(); return; }
      setError('Firma bilgisi yüklenemedi.');
    });
    return () => { active = false; controller.abort(); };
  }, [revision, onUnauthorized]);
  return <section className="company-profile" aria-label="Firma profili">
    <small>Firma</small>
    {profile ? <><strong>{profile.displayName}</strong><small>Firma hesabı · Ücretsiz</small></>
      : error ? <><p role="alert">{error}</p><button className="text-button" onClick={() => setRevision(value => value + 1)}>Firma bilgisini yeniden oku</button></>
        : <p role="status">Firma bilgisi yükleniyor…</p>}
  </section>;
}
