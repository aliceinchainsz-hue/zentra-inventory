'use client';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError } from '../lib/api';
import { money } from '../lib/domain';
import { bulkChangeFields, bulkIntentSignature, bulkProductIds, bulkUuid, buildBulkChanges, emptyBulkDraft, readBulkAttempt, readBulkResult, readBulkReview, type BulkChangeField, type BulkDraft, type BulkResult, type BulkReview } from '../lib/product-bulk-contract';
import { claimProductBulkPending, completeProductBulkPending, holdProductBulkPending, readProductBulkPending, type ProductBulkPending } from '../lib/product-bulk-journal';
import './product-bulk-editor.css';

export type ProductBulkEditorProps = {
  companyId: string; actorId: string; scope: string; productIds: string[];
  canEditCatalog: boolean; canEditPrice: boolean; isCurrent: () => boolean;
  onUnauthorized: () => void; onChanged: () => Promise<void>; onClose: () => void;
};
type Ticket = { generation: number; controller: AbortController };
type Activity = 'idle' | 'preview' | 'commit' | 'check';
type Finality = 'expired' | 'invalidated';
const labels: Record<BulkChangeField, string> = { category: 'Kategori', webPriceCents: 'Web satış fiyatı (₺)', webListPriceCents: 'Web liste fiyatı (₺)', trendyolPriceCents: 'Trendyol satış fiyatı (₺)', trendyolListPriceCents: 'Trendyol liste fiyatı (₺)' };
const samePending = (a: ProductBulkPending | null, b: ProductBulkPending) => !!a && a.companyId === b.companyId && a.actorId === b.actorId && a.key === b.key && a.reviewToken === b.reviewToken && a.signature === b.signature && a.expiresAt === b.expiresAt && a.productCount === b.productCount && a.variantCount === b.variantCount && JSON.stringify(a.productIds) === JSON.stringify(b.productIds) && JSON.stringify(a.changeFields) === JSON.stringify(b.changeFields);
const safeError = (failure: unknown) => failure instanceof ApiError && failure.code === 'IDEMPOTENCY_CONFLICT' ? 'Bu işlem anahtarı başka bir gönderime bağlı. Korunan kayıt değiştirilmedi; kayıtlı sonucu ve işlem geçmişini inceleyin.' : failure instanceof ApiError && failure.status === 409 ? 'Ön incelemedeki bilgiler değişmiş olabilir. Korunan anahtarla kayıtlı sonucu kontrol edin; farklı bir gönderim başlatmayın.' : 'Toplu işlemin sonucu doğrulanamadı. Anahtar korunuyor; önce kayıtlı sonucu kontrol edin.';

export function ProductBulkEditor(props: ProductBulkEditorProps) {
  const selected = (() => { try { return bulkProductIds(props.productIds, true); } catch { return null; } })();
  const initial = useRef({ companyId: props.companyId, actorId: props.actorId, scope: props.scope, ids: selected ? JSON.stringify(selected) : '', canEditCatalog: props.canEditCatalog, canEditPrice: props.canEditPrice });
  const live = useRef(props); live.current = props;
  const [draft, setDraft] = useState<BulkDraft>(emptyBulkDraft), [review, setReview] = useState<BulkReview | null>(null), [pending, setPending] = useState<ProductBulkPending | null>(null), [result, setResult] = useState<BulkResult | null>(null);
  const [activity, setActivity] = useState<Activity>('idle'), [ready, setReady] = useState(false), [blocked, setBlocked] = useState(false), [checked, setChecked] = useState(false), [reviewed, setReviewed] = useState(false), [discardable, setDiscardable] = useState(false), [page, setPage] = useState(0), [expanded, setExpanded] = useState<string | null>(null), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const dialog = useRef<HTMLDialogElement>(null), firstInput = useRef<HTMLInputElement>(null), reviewHeading = useRef<HTMLHeadingElement>(null), resultHeading = useRef<HTMLHeadingElement>(null);
  const mounted = useRef(false), generation = useRef(0), flight = useRef<Ticket | null>(null), held = useRef<ProductBulkPending | null>(null), dispatched = useRef(false), notified = useRef<string | null>(null), confirmed = useRef(false), finalProof = useRef<{ key: string; kind: Finality } | null>(null), raw = useRef(''); raw.current = JSON.stringify(draft);
  const busy = activity !== 'idle', dirty = raw.current !== JSON.stringify(emptyBulkDraft());
  const validOwner = !!selected && bulkUuid(props.actorId) && bulkUuid(props.companyId) && typeof props.scope === 'string' && props.scope.startsWith(props.actorId + ':') && props.scope.length <= 512;
  const ownershipMatches = validOwner && props.companyId === initial.current.companyId && props.actorId === initial.current.actorId && props.scope === initial.current.scope && JSON.stringify(selected) === initial.current.ids && props.canEditCatalog === initial.current.canEditCatalog && props.canEditPrice === initial.current.canEditPrice && props.isCurrent();
  function owns() { const current = live.current; return mounted.current && current.companyId === initial.current.companyId && current.actorId === initial.current.actorId && current.scope === initial.current.scope && JSON.stringify((() => { try { return bulkProductIds(current.productIds, true); } catch { return null; } })()) === initial.current.ids && current.canEditCatalog === initial.current.canEditCatalog && current.canEditPrice === initial.current.canEditPrice && current.isCurrent(); }
  function current(ticket: Ticket) { return owns() && flight.current === ticket && ticket.generation === generation.current && !ticket.controller.signal.aborted; }
  function storage(ticket?: Ticket): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
    const check = () => { if (!owns() || ticket && !current(ticket)) throw new Error('BULK_EDIT_OWNER_CHANGED'); };
    return { getItem(key) { check(); return sessionStorage.getItem(key); }, setItem(key, value) { check(); sessionStorage.setItem(key, value); }, removeItem(key) { check(); sessionStorage.removeItem(key); } };
  }
  function begin(next: Exclude<Activity, 'idle'>) { if (!validOwner || !owns() || flight.current) return null; const ticket = { generation: ++generation.current, controller: new AbortController() }; flight.current = ticket; setActivity(next); setError(''); setNotice(''); return ticket; }
  function end(ticket: Ticket) { if (current(ticket)) { flight.current = null; setActivity('idle'); } }
  function keep(value: ProductBulkPending | null) { held.current = value; setPending(value); }
  function unauthorized(ticket: Ticket, failure: unknown) { if (current(ticket) && failure instanceof ApiError && [401, 403].includes(failure.status)) { live.current.onUnauthorized(); return true; } return false; }
  function canRetry(value: ProductBulkPending) { return value.changeFields.every(field => field === 'category' ? props.canEditCatalog : props.canEditPrice); }
  async function accept(ticket: Ticket, value: unknown, saved: ProductBulkPending) {
    const receipt = readBulkResult(value, saved); if (!current(ticket)) return;
    confirmed.current = true; setResult(receipt); setReview(null); setReviewed(false); setChecked(false); setDiscardable(false);
    try { completeProductBulkPending(saved, storage(ticket)); if (!current(ticket)) return; keep(null); setBlocked(false); }
    catch { if (!current(ticket)) return; setBlocked(true); setError('İşlem doğrulandı; korunan tarayıcı kaydı temizlenemedi. Aynı işlemi tekrar göndermeyin, kayıtlı sonucu yeniden okuyun.'); }
    if (notified.current !== saved.key) { notified.current = saved.key; try { await live.current.onChanged(); } catch { if (current(ticket)) setError('İşlem doğrulandı; ürün listesi yenilenemedi. Listeyi ayrıca yenileyin.'); } }
  }
  async function resolve(ticket: Ticket, saved: ProductBulkPending, proof: Finality | null = null) {
    if (!samePending(readProductBulkPending(saved.companyId, saved.actorId, storage(ticket)), saved)) throw new Error('BULK_EDIT_REFERENCE_CHANGED');
    const response = await api<unknown>('/products/bulk-edit/attempt', { idempotencyKey: saved.key, signal: ticket.controller.signal }); if (!current(ticket)) return;
    const reply = readBulkAttempt(response, saved); if (!current(ticket)) return;
    if (reply.state === 'committed') await accept(ticket, reply.result, saved);
    else { const final = proof && finalProof.current?.key === saved.key && finalProof.current.kind === proof ? proof : null; const next = holdProductBulkPending(saved, final || (saved.hold === 'conflict' ? 'conflict' : 'review'), storage(ticket)); if (!current(ticket)) return; keep(next); setBlocked(false); setChecked(true); setDiscardable(!!final); setNotice(final ? 'Geçersiz veya süresi dolan inceleme için kayıtlı işlem olmadığı tekrar doğrulandı. Korunan incelemeyi açıkça kapatıp yeni bir inceleme hazırlayabilirsiniz.' : 'Kayıtlı sonuç henüz yok. Yeni ürün veya değer göndermeden, önceki dondurulmuş incelemeyi aynı anahtarla açıkça yeniden deneyebilirsiniz.'); }
  }
  async function checkPending(saved = held.current) {
    if (!saved) return; const ticket = begin('check'); if (!ticket) return;
    try { await resolve(ticket, saved, finalProof.current?.key === saved.key ? finalProof.current.kind : null); }
    catch (failure) { if (current(ticket) && !unauthorized(ticket, failure)) { setChecked(false); setError(safeError(failure)); } }
    finally { end(ticket); }
  }
  async function reloadJournal() {
    const ticket = begin('check'); if (!ticket) return;
    try { const saved = readProductBulkPending(props.companyId, props.actorId, storage(ticket)); if (held.current && !samePending(saved, held.current)) throw new Error('BULK_EDIT_REFERENCE_CHANGED'); if (!current(ticket)) return; if (saved) { keep(saved); await resolve(ticket, saved, finalProof.current?.key === saved.key ? finalProof.current.kind : null); } else if (!dispatched.current) { setBlocked(false); setReady(true); setNotice('Korunan kayıt okunabildi. Yeni gönderim yapılmadı.'); } else throw new Error('BULK_EDIT_REFERENCE_MISSING'); }
    catch (failure) { if (current(ticket) && !unauthorized(ticket, failure)) { setBlocked(true); setError('Korunan işlem kaydı güvenle okunamadı. Yeni gönderim kapalı; kayıtlı işlem incelenmeli.'); } }
    finally { end(ticket); }
  }
  async function prepare(event: FormEvent) {
    event.preventDefault(); if (!ready || blocked || held.current || result || !selected?.length || !props.canEditCatalog && !props.canEditPrice) return;
    const ticket = begin('preview'); if (!ticket) return;
    try {
      const changes = buildBulkChanges(draft, props); const existing = readProductBulkPending(props.companyId, props.actorId, storage(ticket));
      if (existing) { if (current(ticket)) { keep(existing); setChecked(false); setNotice('Önceki korunan işlem bulundu. Yeni inceleme yerine onun kayıtlı sonucunu kontrol edin.'); } return; }
      const value = await api<unknown>('/products/bulk-edit/preview', { method: 'POST', body: { productIds: selected, changes }, signal: ticket.controller.signal }); if (!current(ticket)) return;
      const parsed = readBulkReview(value, selected, changes); if (!current(ticket)) return;
      setReview(parsed); setReviewed(false); setPage(0); setExpanded(null);
    } catch (failure) { if (current(ticket) && !unauthorized(ticket, failure)) setError(failure instanceof ApiError ? 'Ön inceleme hazırlanamadı. Seçili ürünleri, mevcut liste fiyatlarını ve yetkilerinizi kontrol edin; girilen alanlar korunuyor.' : failure instanceof Error ? failure.message : 'Değiştirilecek alanları kontrol edin.'); }
    finally { end(ticket); }
  }
  async function commit() {
    if (!ready || blocked || result || held.current && (!checked || held.current.hold === 'conflict' || !canRetry(held.current)) || !held.current && (!review || !reviewed)) return;
    const ticket = begin('commit'); if (!ticket) return; let saved = held.current;
    try {
      if (!saved) {
        if (!review || !selected) return;
        if (Date.parse(review.expiresAt) <= Date.now()) { if (current(ticket)) { setReview(null); setReviewed(false); setNotice('Ön incelemenin süresi doldu. Alanlar korundu; yeni inceleme hazırlayın.'); } return; }
        const signature = await bulkIntentSignature(props.companyId, props.actorId, selected, review.changes); if (!current(ticket)) return;
        saved = claimProductBulkPending({ actorId: props.actorId, companyId: props.companyId, reviewToken: review.reviewToken, signature, expiresAt: review.expiresAt, productIds: selected, productCount: review.count, variantCount: review.items.reduce((sum, item) => sum + item.variants.length, 0), changeFields: bulkChangeFields.filter(field => Object.hasOwn(review.changes, field)) }, storage(ticket));
        if (!current(ticket)) return; keep(saved);
      } else if (!samePending(readProductBulkPending(saved.companyId, saved.actorId, storage(ticket)), saved)) throw new Error('BULK_EDIT_REFERENCE_CHANGED');
      if (!current(ticket)) return; setChecked(false); setDiscardable(false); dispatched.current = true;
      const value = await api<unknown>('/products/bulk-edit/commit', { method: 'POST', body: { reviewToken: saved.reviewToken }, idempotencyKey: saved.key, signal: ticket.controller.signal }); if (!current(ticket)) return;
      await accept(ticket, value, saved);
    } catch (failure) {
      if (!current(ticket) || unauthorized(ticket, failure)) return;
      if (saved && failure instanceof ApiError && (failure.status === 410 && failure.code === 'BULK_EDIT_REVIEW_EXPIRED' || failure.status === 409 && failure.code === 'BULK_EDIT_REVIEW_CHANGED')) {
        try { const kind = failure.code === 'BULK_EDIT_REVIEW_EXPIRED' ? 'expired' : 'invalidated'; finalProof.current = { key: saved.key, kind }; const invalid = holdProductBulkPending(saved, kind, storage(ticket)); if (!current(ticket)) return; keep(invalid); await resolve(ticket, invalid, kind); }
        catch (readFailure) { if (current(ticket) && !unauthorized(ticket, readFailure)) setError('İncelemenin süresi dolmuş olabilir; kayıtlı sonuç doğrulanamadı. Korunan anahtar silinmedi.'); }
      } else if (saved) {
        try { const retained = holdProductBulkPending(saved, failure instanceof ApiError && failure.code === 'IDEMPOTENCY_CONFLICT' ? 'conflict' : 'review', storage(ticket)); if (current(ticket)) keep(retained); } catch { if (current(ticket)) setBlocked(true); }
        if (current(ticket)) setError(safeError(failure));
      } else { setBlocked(true); setError('İşlem anahtarı güvenle saklanamadı. Hiçbir kaydetme isteği gönderilmedi; korunan kaydı yeniden okuyun.'); }
    } finally { end(ticket); }
  }
  function discardExpired() {
    if (busy || !owns() || !discardable || !checked || !held.current || !['expired', 'invalidated'].includes(held.current.hold) || finalProof.current?.key !== held.current.key || finalProof.current.kind !== held.current.hold) return;
    if (!window.confirm('Geçersiz incelemede kayıtlı işlem olmadığı doğrulandı. Yalnız bu korunan incelemeyi kapatıp yeni değişiklikler hazırlamak istiyor musunuz?')) return;
    try { completeProductBulkPending(held.current, storage()); keep(null); setReview(null); setReviewed(false); setChecked(false); setDiscardable(false); setBlocked(false); dispatched.current = false; finalProof.current = null; setNotice('Geçersiz inceleme kapatıldı. Yeni bir kayıt işlemi yapılmadı.'); } catch { setBlocked(true); setError('Korunan kayıt güvenle kapatılamadı; yeni gönderim yapılmadı.'); }
  }
  function close() { if (flight.current || busy) return; if (!owns()) { live.current.onClose(); return; } if (!result && (held.current || dirty || review) && !window.confirm(held.current ? 'Sonucu doğrulanmamış toplu işlem var. Pencereyi kapatsanız da işlem anahtarı korunur. Kapatmak istiyor musunuz?' : 'Kaydedilmemiş toplu değişiklikleri bırakmak istiyor musunuz?')) return; live.current.onClose(); }
  useEffect(() => {
    mounted.current = true; dialog.current?.showModal();
    if (validOwner && owns()) { try { const saved = readProductBulkPending(props.companyId, props.actorId, storage()); keep(saved); setReady(true); if (saved) void checkPending(saved); else firstInput.current?.focus(); } catch { setBlocked(true); setReady(true); setError('Korunan işlem kaydı okunamadı. Yeni gönderim kapalı; kaydı yeniden kontrol edin.'); } }
    const unload = (event: BeforeUnloadEvent) => { if (!confirmed.current && (raw.current !== JSON.stringify(emptyBulkDraft()) || held.current || flight.current)) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener('beforeunload', unload);
    return () => { mounted.current = false; ++generation.current; flight.current?.controller.abort(); flight.current = null; dialog.current?.close(); window.removeEventListener('beforeunload', unload); };
  }, []);
  useEffect(() => { if (!ownershipMatches) { ++generation.current; flight.current?.controller.abort(); flight.current = null; setActivity('idle'); } }, [ownershipMatches]);
  useEffect(() => { if (result) resultHeading.current?.focus(); else if (review) reviewHeading.current?.focus(); }, [review, result]);
  const visibleItems = review?.items.slice(page * 10, page * 10 + 10) || [], pages = review ? Math.ceil(review.items.length / 10) : 0;
  return <dialog ref={dialog} className="modal product-bulk-editor" aria-labelledby="product-bulk-title" onKeyDownCapture={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); } }} onCancel={event => { event.preventDefault(); close(); }}>
    <div className="modal-top"><div><p className="eyebrow">YALNIZ SEÇİLİ ÜRÜNLER</p><h2 id="product-bulk-title">Seçili ürünleri toplu düzenle</h2><p className="muted">Kategori ve dört ayrı fiyat alanı. Yayın tercihleri bu işlemle değiştirilmez.</p></div><button type="button" className="button secondary" disabled={busy} onClick={close}>Kapat</button></div>
    {!ownershipMatches ? <div className="modal-content"><p role="alert">Bu pencerenin oturum veya ürün seçimi artık geçerli değil. Kapatıp güncel oturumdan yeniden açın.</p></div> : <>
      <div className="modal-content stack" aria-busy={busy}>
        {error && <p className="notice error" role="alert">{error}</p>}{notice && <p className="info-note" role="status">{notice}</p>}
        {blocked && <button type="button" className="button secondary" disabled={busy} onClick={() => void reloadJournal()}>Korunan kaydı yeniden oku</button>}
        {result ? <section className="bulk-edit-result"><h3 ref={resultHeading} tabIndex={-1}>Toplu düzenleme doğrulandı</h3><dl><div><dt>Güncellenen ürün</dt><dd>{result.updatedProducts}</dd></div><div><dt>Güncellenen varyant</dt><dd>{result.updatedVariants}</dd></div><div><dt>Kanal kuyruğuna eklenen iş</dt><dd>{result.channelJobsQueued}</dd></div></dl><p>Fiziksel stok ve yayın tercihleri değiştirilmedi. Kuyrukta iş bulunması kanalda yayımlandığı anlamına gelmez.</p><p className="muted small">İşlem: {result.operationId}</p></section> : pending ? <section className="bulk-edit-recovery"><h3>Korunan toplu işlem</h3><p>Önceki incelemedeki {pending.productCount} ürün / {pending.variantCount} varyant korunuyor. Bu penceredeki {selected?.length || 0} ürünlük yeni seçim eski işlemi değiştirmez.</p><p>Alanlar: {pending.changeFields.map(field => labels[field]).join(', ')}. Yeniden deneme, sunucudaki aynı dondurulmuş incelemeyi kullanır; yeni fiyat veya ürün göndermez.</p><details><summary>Önceki seçimin ürün kimlikleri</summary><ol>{pending.productIds.map(id => <li key={id}>{id}</li>)}</ol></details><p className="muted small">İnceleme süresi: {new Date(pending.expiresAt).toLocaleString('tr-TR')}</p>{pending.hold === 'conflict' && <p role="alert">İşlem anahtarı çatışması var. Yeniden gönderim kapalı; anahtar ve kayıtlı sonuç korunuyor.</p>}{!canRetry(pending) && <p role="alert">Önceki işlemin bütün alanları için güncel yetkiniz yok. Kayıtlı sonucu okuyabilirsiniz; yeniden gönderim kapalı.</p>}</section> : review ? <section className="bulk-edit-review"><h3 ref={reviewHeading} tabIndex={-1}>Dondurulmuş toplu değişiklik özeti</h3><p><strong>{review.count} seçili ürün / {review.items.reduce((sum, item) => sum + item.variants.length, 0)} varyant</strong>. Onay, yalnız bu kimlikleri kapsar; listedeki bütün ürünler seçilmiş sayılmaz.</p><p className="muted small">İnceleme süresi: {new Date(review.expiresAt).toLocaleString('tr-TR')}</p><ul className="bulk-edit-intent">{bulkChangeFields.filter(field => Object.hasOwn(review.changes, field)).map(field => <li key={field}><span>{labels[field]}</span><strong>{field === 'category' ? review.changes.category : money(review.changes[field]!)}</strong></li>)}</ul>
          <div className="bulk-edit-products">{visibleItems.map(product => <section className="bulk-edit-product" key={product.id}><button type="button" className="bulk-edit-product-toggle" aria-expanded={expanded === product.id} onClick={() => setExpanded(value => value === product.id ? null : product.id)}><span><strong>{product.name}</strong><small>{product.modelCode} · {product.variants.length} varyant · sürüm {product.version}</small></span><span>{expanded === product.id ? 'Fiyatları gizle' : 'Eski / yeni fiyatları göster'}</span></button><p>Kategori: <del>{product.beforeCategory}</del> → <strong>{product.category}</strong></p>{expanded === product.id && <div className="bulk-edit-table-scroll"><table><thead><tr><th>SKU / Barkod</th>{bulkChangeFields.filter(field => field !== 'category').map(field => <th key={field}>{labels[field]}<small>Eski → Yeni</small></th>)}</tr></thead><tbody>{product.variants.map(variant => <tr key={variant.id}><th>{variant.sku}<small>{variant.barcode} · sürüm {variant.version}</small></th>{bulkChangeFields.filter(field => field !== 'category').map(field => <td key={field}><span>{money(variant.before[field])}</span><strong>{money(variant.after[field])}</strong></td>)}</tr>)}</tbody></table></div>}</section>)}</div>
          {pages > 1 && <div className="bulk-edit-pagination"><button type="button" className="button secondary" disabled={busy || page === 0} onClick={() => { setPage(value => value - 1); setExpanded(null); }}>Önceki ürünler</button><span>Sayfa {page + 1} / {pages} · onay {review.count} seçili ürünün tamamını kapsar</span><button type="button" className="button secondary" disabled={busy || page + 1 >= pages} onClick={() => { setPage(value => value + 1); setExpanded(null); }}>Sonraki ürünler</button></div>}
          <label className="bulk-edit-confirm"><input type="checkbox" checked={reviewed} disabled={busy} onChange={event => setReviewed(event.target.checked)}/><span>Özetteki {review.count} seçili ürüne uygulanacak kategori ve fiyatları gözden geçirdim.</span></label>
        </section> : <form id="product-bulk-form" onSubmit={prepare}><p className="info-note">Açıkça seçtiğiniz {selected?.length || 0} ürün düzenlenir. Yalnız işaretlenen alanlar bütün seçili varyantlara uygulanır; işaretlenmeyen kanal fiyatları korunur. Stok ve yayın tercihleri değişmez.</p>{!selected?.length && <p role="status">Önce ürün listesinden düzenlemek istediğiniz ürünleri seçin. Korunan bir işlem varsa bu pencerede ayrıca görünür.</p>}<fieldset disabled={busy || blocked || !ready || !selected?.length}><legend>Değiştirilecek alanlar</legend><div className="bulk-edit-fields">{bulkChangeFields.map((field, index) => { const permitted = field === 'category' ? props.canEditCatalog : props.canEditPrice; return <div className="bulk-edit-field" key={field}><label className="bulk-edit-field-select"><input type="checkbox" checked={draft.enabled[field]} disabled={!permitted} onChange={event => setDraft(value => ({ ...value, enabled: { ...value.enabled, [field]: event.target.checked } }))}/><span>{labels[field]}</span></label><input ref={index === 0 ? firstInput : undefined} aria-label={labels[field]} value={draft[field]} disabled={!permitted || !draft.enabled[field]} required={draft.enabled[field]} maxLength={field === 'category' ? 200 : 24} inputMode={field === 'category' ? 'text' : 'decimal'} placeholder={field === 'category' ? 'Yeni kategori' : 'Örn. 1499,90'} onChange={event => setDraft(value => ({ ...value, [field]: event.target.value }))}/>{!permitted && <small>Bu alan için yetki gerekli.</small>}</div>; })}</div></fieldset></form>}
      </div>
      <div className="modal-footer">
        {result ? <button type="button" className="button primary" disabled={busy} onClick={close}>Tamam</button> : pending ? <><button type="button" className="button secondary" disabled={busy} onClick={() => void checkPending()}>Kayıtlı toplu işlem sonucunu kontrol et</button>{discardable && checked && ['expired', 'invalidated'].includes(pending.hold) ? <button type="button" className="button secondary" disabled={busy} onClick={discardExpired}>Geçersiz incelemeyi kapat</button> : <button type="button" className="button primary" disabled={busy || blocked || !checked || pending.hold === 'conflict' || !canRetry(pending)} onClick={() => void commit()}>{busy ? 'Kontrol ediliyor…' : 'Aynı toplu işlemi yeniden dene'}</button>}</> : review ? <><button type="button" className="button secondary" disabled={busy} onClick={() => { setReview(null); setReviewed(false); }}>Değişikliklere dön</button><button type="button" className="button primary" disabled={busy || blocked || !reviewed} onClick={() => void commit()}>{busy ? 'Kaydediliyor…' : `${review.count} seçili ürüne uygula`}</button></> : <button form="product-bulk-form" className="button primary" disabled={busy || blocked || !ready || !selected?.length || !props.canEditCatalog && !props.canEditPrice}>{busy ? 'İnceleniyor…' : 'Seçili değişiklikleri gözden geçir'}</button>}
      </div>
    </>}
  </dialog>;
}
