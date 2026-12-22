'use client';

import { FormEvent, useState } from 'react';
import { api } from '../lib/api';
import { Session } from './page-model';
import { Field, Icon } from './page-ui';
import { ZentraMark } from './zentra-brand';

export function Login({ setup, onSession, onRefresh }: { setup: boolean; onSession: (value: Session) => void; onRefresh: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError(''); setBusy(true);
    const form = new FormData(event.currentTarget);
    try {
      const session = await api<Session>(setup ? '/auth/setup' : '/auth/login', { method: 'POST', body: { email: form.get('email'), password: form.get('password'), ...(setup ? { name: form.get('name'), token: form.get('token') } : {}) } });
      onSession(session);
    } catch (error) { setError(error instanceof Error ? error.message : 'Oturum açılamadı.'); } finally { setBusy(false); }
  }
  return (
    <main className="hub-account-shell" aria-labelledby="account-title">
      <section className="hub-account-card">
        <ZentraMark size={60}/>
        <p className="hub-account-brand">Zentra Inventory</p>
        <h1 id="account-title">{setup ? 'Hesabını oluştur' : 'Hoş geldiniz'}</h1>
        <p className="hub-account-description">{setup ? 'İlk yönetici hesabı için sunucuda tanımlanan kurulum anahtarı gereklidir.' : 'Güvenli yönetim alanına hesabınızla giriş yapın.'}</p>
        <form onSubmit={submit} className="hub-account-form" aria-busy={busy}>
          {setup && <>
            <Field label="Adınız"><input name="name" autoComplete="name" required minLength={2}/></Field>
            <Field label="Kurulum anahtarı" hint="Bu anahtar kaydedilmez. Sunucu yöneticinizden alabilirsiniz."><input name="token" type="password" autoComplete="off" required/></Field>
          </>}
          <Field label="E-posta adresi"><input name="email" type="email" autoComplete="username" required placeholder="adiniz@isletmeniz.com"/></Field>
          <Field label="Parola" hint={setup ? 'En az 12 karakter kullanın.' : undefined}><input name="password" type="password" autoComplete={setup ? 'new-password' : 'current-password'} required minLength={setup ? 12 : 1}/></Field>
          {error && <div className="notice error" role="alert">{error}</div>}
          <button type="submit" className="button primary full" disabled={busy}>{busy ? 'Bağlanılıyor…' : setup ? 'Yönetici hesabını oluştur' : 'Giriş yap'}<Icon name="arrow"/></button>
        </form>
        <button type="button" className="hub-account-refresh" onClick={onRefresh} disabled={busy}>Bağlantı durumunu yeniden kontrol et</button>
      </section>
    </main>
  );
}
