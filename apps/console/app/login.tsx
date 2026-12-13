'use client';

// Sign-in and first-run setup screen.
import { FormEvent, useState } from 'react';
import { api } from '../lib/api';
import { Session } from './page-model';
import { Badge, Field, Icon } from './page-ui';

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
  return <main className="login-shell"><section className="login-story"><a className="wordmark" href="/">Zentra Inventory<span>ÜRÜN VE STOK YÖNETİMİ</span></a><div><p className="eyebrow">DAHA AZ KARMAŞA. DAHA FAZLA KONTROL.</p><h1>İşinizin<br/> yeni merkezi.</h1><p>Tek koleksiyon. Güvenilir stok.<br/>Birbirine bağlı satış kanalları.</p></div><small>Zentra Inventory · Merkezi yönetim</small></section><section className="login-panel"><div className="login-card"><Badge tone="neutral">Yerel yönetim · Giriş gerekli</Badge><p className="eyebrow login-eyebrow">{setup ? 'İLK KURULUM' : 'YÖNETİME HOŞ GELDİNİZ'}</p><h2>{setup ? 'Çalışma alanınızı açın.' : 'Kaldığınız yerden devam edin.'}</h2><p className="muted">{setup ? 'İlk yönetici hesabı için sunucuda tanımlanan kurulum anahtarı gereklidir.' : 'Güvenli yönetim alanına hesabınızla giriş yapın.'}</p><form onSubmit={submit} className="stack">{setup && <><Field label="Adınız"><input name="name" autoComplete="name" required minLength={2}/></Field><Field label="Kurulum anahtarı" hint="Bu anahtar kaydedilmez. Sunucu yöneticinizden alabilirsiniz."><input name="token" type="password" autoComplete="off" required/></Field></>}<Field label="E-posta adresi"><input name="email" type="email" autoComplete="username" required placeholder="adiniz@isletmeniz.com"/></Field><Field label="Parola" hint={setup ? 'En az 12 karakter kullanın.' : undefined}><input name="password" type="password" autoComplete={setup ? 'new-password' : 'current-password'} required minLength={setup ? 12 : 1}/></Field>{error && <div className="notice error" role="alert">{error}</div>}<button className="button primary full" disabled={busy}>{busy ? 'Bağlanılıyor…' : setup ? 'Yönetici hesabını oluştur' : 'Giriş yap'}<Icon name="arrow"/></button></form><button className="text-button login-refresh" onClick={onRefresh} disabled={busy}>Bağlantı durumunu yeniden kontrol et</button></div></section></main>;
}
