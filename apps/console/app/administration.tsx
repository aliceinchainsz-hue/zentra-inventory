'use client';

import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { ListPager, useStaffList } from './staff-lists';
import { dateTime } from '../lib/domain';
import { UserAccessControls, type AccessUser } from './user-access';

type Mutate = (path: string, body: unknown, success: string) => Promise<boolean>;
type ManagedUser = AccessUser;
type Audit = { id: string; action: string; entityId: string | null; detail: unknown; actorName: string | null; createdAt: string };
type StockIssue = { id: string; variant_id: string | null; productId: string | null; productName: string | null; sku: string | null; reference: string; kind: string; detail: string; resolved_at: string | null; created_at: string };
const auditLabel: Record<string, string> = { 'auth.setup': 'İlk yönetici kuruldu', 'users.create': 'Kullanıcı oluşturuldu', 'product.create': 'Ürün oluşturuldu', 'product.edit': 'Ürün bilgisi değişti', 'product.archive': 'Ürün arşivlendi', 'variant.price': 'Fiyat güncellendi', 'stock.adjust': 'Stok düzeltildi', 'stock.allocate': 'Kanal kapasitesi değişti', 'stock.issue.resolve': 'Stok sorunu çözüldü', 'publish.website': 'Web yayını değişti', 'publish.trendyol': 'Trendyol yayın talebi' };
const issueLabel: Record<string, string> = { count_shortfall: 'Sayım sonrası kapasite açığı', oversell: 'Stok açığı', allocation_shortfall: 'Kanal tahsisi aşıldı', unknown_variant: 'Varyant eşleşmedi', late_payment: 'Geç ödeme sonucu' };

export function Administration({ mutate, busy, currentUserId, onOwnAccessChanged, scope, refreshKey, onUnauthorized }: { mutate: Mutate; busy: boolean; currentUserId: string; onOwnAccessChanged: () => Promise<void>; scope: string; refreshKey: number; onUnauthorized: () => void }) {
  const [users, setUsers] = useState<ManagedUser[]>([]);
  const auditList = useStaffList<Audit>({ path: '/audit', scope, refreshKey, paused: busy, onUnauthorized });
  const audit = auditList.items;
  const userGeneration = useRef(0);
  const userController = useRef<AbortController | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const refreshUsers = useCallback(async () => {
    const generation = ++userGeneration.current;
    userController.current?.abort();
    const controller = new AbortController(); userController.current = controller;
    setLoading(true); setError('');
    try {
      // The complete team is required for the last-active-admin guard.
      const result = await api<{ items: ManagedUser[] }>('/users', { signal: controller.signal });
      if (generation === userGeneration.current && !controller.signal.aborted) setUsers(result.items);
    } catch (error) {
      if (generation !== userGeneration.current || controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onUnauthorized();
      setError(error instanceof Error ? error.message : 'Ekip bilgileri alınamadı.');
    } finally { if (generation === userGeneration.current && !controller.signal.aborted) setLoading(false); }
  }, [onUnauthorized]);
  useEffect(() => { void refreshUsers(); return () => { ++userGeneration.current; userController.current?.abort(); }; }, [refreshUsers, refreshKey]);
  async function refresh() { auditList.refresh(); await refreshUsers(); }
  async function createUser(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const form = new FormData(event.currentTarget);
    if (await mutate('/users', { name: String(form.get('name')).trim(), email: String(form.get('email')).trim(), password: String(form.get('password')), role: form.get('role') }, 'Kullanıcı hesabı oluşturuldu.')) { setCreating(false); await refresh(); }
  }
  return <>
    <section className="panel"><div className="panel-heading"><div><p className="eyebrow">ERİŞİM YÖNETİMİ</p><h2>Ekibiniz</h2></div><button className="button secondary small-button" onClick={() => setCreating(!creating)} disabled={busy}>{creating ? 'Vazgeç' : 'Kullanıcı ekle'}</button></div>
      {error && <div className="notice error inset" role="alert">{error}<button className="text-button" onClick={() => void refresh()}>Yenile</button></div>}
      {creating && <form className="user-create-form" onSubmit={createUser}><div className="form-grid"><label className="field"><span>Ad soyad *</span><input name="name" required minLength={2} maxLength={100} autoComplete="name"/></label><label className="field"><span>E-posta *</span><input name="email" type="email" required autoComplete="username"/></label><label className="field"><span>İlk parola *</span><input name="password" type="password" required minLength={12} maxLength={128} autoComplete="new-password"/><small>En az 12 karakter. Güvenli bir yöntemle kullanıcıya iletilmelidir.</small></label><label className="field"><span>Yetki *</span><select name="role" defaultValue="operator"><option value="operator">Operatör · ürün ve yayın</option><option value="admin">Yönetici · bütün işlemler</option></select></label></div><div className="user-form-actions"><button className="button primary" disabled={busy}>{busy ? 'Oluşturuluyor…' : 'Hesabı oluştur'}</button></div></form>}
      {loading && <div className="inline-loading" role="status">Ekip bilgileri yükleniyor…</div>}
      <UserAccessControls users={users} currentUserId={currentUserId} busy={busy || loading} onChanged={async targetId => { if (targetId === currentUserId) await onOwnAccessChanged(); else await refresh(); }}/>
    </section>
    <section className="panel"><div className="panel-heading"><div><p className="eyebrow">DENETİM</p><h2>Kim, neyi değiştirdi?</h2></div></div>{auditList.loading ? <div className="inline-loading" role="status">Denetim kayıtları yükleniyor…</div> : !auditList.error && (audit.length === 0 ? <div className="inline-loading">Henüz denetim kaydı yok.</div> : <div className="table-scroll"><table><thead><tr><th>İşlem</th><th>Kullanıcı</th><th>Zaman</th><th>Kayıt</th></tr></thead><tbody>{audit.map(item => <tr key={item.id}><td><strong>{auditLabel[item.action] ?? item.action}</strong></td><td>{item.actorName ?? 'Sistem'}</td><td className="nowrap">{dateTime(item.createdAt)}</td><td>{item.detail != null && <details className="audit-detail"><summary>Ayrıntılar</summary><pre>{JSON.stringify(item.detail, null, 2)}</pre></details>}</td></tr>)}</tbody></table></div>)}<ListPager label="Denetim kayıtları" paging={auditList} busy={busy}/></section>
  </>;
}

export function StockIssues({ scope, refreshKey, admin, mutate, busy, onUnauthorized, onOpenOrder }: { scope: string; refreshKey: number; admin: boolean; mutate: Mutate; busy: boolean; onUnauthorized: () => void; onOpenOrder?: (id: string) => void }) {
  const list = useStaffList<StockIssue>({ path: '/inventory/issues', scope, refreshKey, paused: busy, onUnauthorized });
  // A resolution target and its draft survive page/filter refreshes and cohort changes.
  const [selected, setSelected] = useState<StockIssue | null>(null);
  const resolutionForm = useRef<HTMLFormElement | null>(null);
  const selectedTrigger = useRef<HTMLButtonElement | null>(null);
  const issuePanel = useRef<HTMLElement | null>(null);
  useEffect(() => { if (selected) resolutionForm.current?.querySelector<HTMLTextAreaElement>('textarea')?.focus(); }, [selected?.id]);
  function closeResolution() {
    const currentTrigger = selected ? issuePanel.current?.querySelector<HTMLButtonElement>(`[data-issue-id="${CSS.escape(selected.id)}"]`) : null;
    setSelected(null);
    (selectedTrigger.current?.isConnected ? selectedTrigger.current : currentTrigger ?? issuePanel.current)?.focus({ preventScroll: true });
  }
  async function resolve(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!selected) return; const form = new FormData(event.currentTarget);
    if (await mutate('/inventory/issues/' + selected.id + '/resolve', { reason: String(form.get('reason')).trim() }, 'Stok sorunu gerekçenizle kapatıldı.')) { closeResolution(); list.refresh(); }
  }
  return <section className="panel issue-panel" ref={issuePanel} tabIndex={-1} aria-label="Stok güvenliği sorunları"><div className="panel-heading"><div><p className="eyebrow">MÜDAHALE GEREKLİ</p><h2>Stok güvenliği sorunları</h2></div><span className="badge warning">{list.total.toLocaleString('tr')} açık kayıt</span></div>
    {list.loading ? <div className="inline-loading" role="status">Stok sorunları yükleniyor…</div> : !list.error && <div className="issue-list">{!list.items.length && <p className="inline-loading">Açık stok sorunu yok.</p>}{list.items.map(item => <div className="issue-item" key={item.id}><div><strong>{issueLabel[item.kind] ?? item.kind}</strong><p>{item.productName ? item.productName + (item.sku ? ' · ' + item.sku : '') : 'Ürün eşlemesi kontrol edilmeli'}</p><p>{item.detail}</p><p className="small">Referans: {item.kind === 'paid_stock_shortfall' && onOpenOrder ? <button className="text-button mono" onClick={() => onOpenOrder(item.reference)}>{item.reference}</button> : <span className="mono">{item.reference}</span>}</p><small>{dateTime(item.created_at)}</small></div>{admin && <button className="button secondary small-button" data-issue-id={item.id} onClick={event => { if (selected?.id === item.id) closeResolution(); else { selectedTrigger.current = event.currentTarget; setSelected(item); } }} disabled={busy}>{selected?.id === item.id ? 'Vazgeç' : 'Çözümü kaydet'}</button>}</div>)}</div>}
    <ListPager label="Stok sorunları" paging={list} busy={busy}/>
    {selected && admin && <form key={selected.id} ref={resolutionForm} onSubmit={resolve} className="issue-resolution" aria-label="Stok sorunu çözümü"><p><strong>{selected.productName ?? selected.reference}</strong>{selected.sku && ' · ' + selected.sku}</p><small className="mono">{selected.reference}</small><label className="field"><span>Nasıl çözüldü? *</span><textarea name="reason" required minLength={10} maxLength={500} rows={2} placeholder="Kontrol edilen stok, sipariş ve yapılan düzeltmeyi açıklayın."/></label><p className="muted small">Kapasite açığı varsa sorun kapatılamaz. Önce ilgili stok veya tahsis düzeltmesi tamamlanmalıdır.</p><div className="heading-actions"><button type="button" className="button secondary small-button" disabled={busy} onClick={closeResolution}>Vazgeç</button><button className="button primary small-button" disabled={busy}>{busy ? 'Kontrol ediliyor…' : 'Kontrol et ve kapat'}</button></div></form>}
  </section>;
}
