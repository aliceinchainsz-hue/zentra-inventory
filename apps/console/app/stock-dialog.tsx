'use client';

// Movement table and the legacy stock / allocation / safety / price dialog.
import { FormEvent, useEffect, useRef, useState } from 'react';
import { dateTime, Movement, Product, statusText, toCents, toInteger, Variant } from '../lib/domain';
import { receiptHistoryId } from '../lib/receipt-history';
import { Empty, Field, Modal } from './page-ui';

export function MovementTable({ items, onOpenOrder, onOpenReceipt, scrollRegionLabel }: { items: Movement[]; onOpenOrder?: (id: string) => void; onOpenReceipt?: (id: string, trigger: HTMLElement) => void; scrollRegionLabel?: string }) {
  if (items.length === 0) return <Empty title="Henüz stok hareketi yok." description="İlk stok girişi, satış veya düzeltme sonrasında hareketler burada görünür."/>;
  return <div className="table-scroll" role={scrollRegionLabel ? 'region' : undefined} aria-label={scrollRegionLabel} tabIndex={scrollRegionLabel ? 0 : undefined}><table><thead><tr><th>Ürün / SKU</th><th>Hareket</th><th>Değişim</th><th>Son bakiye</th><th>Referans</th><th>Açıklama</th><th>Zaman</th></tr></thead><tbody>{items.map(item => <tr key={item.id}><td><strong>{item.productName}</strong><small>{item.sku}</small></td><td>{statusText(item.kind)}</td><td className={item.delta > 0 ? 'success-text' : item.delta < 0 ? 'danger-text' : ''}>{item.delta > 0 ? '+' : ''}{item.delta}{!!item.reservedDelta && <small>Web rezervasyon: {item.reservedDelta > 0 ? '+' : ''}{item.reservedDelta}</small>}{!!item.allocatedDelta && <small>Tahsis: {item.allocatedDelta > 0 ? '+' : ''}{item.allocatedDelta}</small>}</td><td>{item.balanceAfter}</td><td>{item.kind === 'receipt_in' && receiptHistoryId(item.reference) && onOpenReceipt ? <button type="button" className="text-button mono" aria-label={`Mal kabulü geçmişini aç: ${item.reference}`} onClick={event => onOpenReceipt(item.reference!, event.currentTarget)}>{item.reference}</button> : item.reference && onOpenOrder && ['web_reserve', 'web_release', 'web_expire', 'website_sale'].includes(item.kind) ? <button className="text-button mono" onClick={() => onOpenOrder(item.reference!)}>{item.reference}</button> : <small className="mono">{item.reference || '—'}</small>}</td><td className="reason-cell">{item.reason || '—'}</td><td className="nowrap">{dateTime(item.createdAt)}</td></tr>)}</tbody></table></div>;
}
export function StockDialog({ product, variant, mode, onClose, onSave, busy, error, isCurrent }: { isCurrent: () => boolean; product: Product; variant: Variant; mode: 'adjust' | 'allocate' | 'safety' | 'price'; onClose: () => void; onSave: (body: unknown) => Promise<void>; busy: boolean; error: string }) {
  const [localError, setLocalError] = useState('');
  const formRef = useRef<HTMLFormElement>(null), initialRaw = useRef<string | null>(null), mounted = useRef(false), submitting = useRef(false);
  const rawDraft = () => JSON.stringify(formRef.current ? [...new FormData(formRef.current).entries()] : []);
  useEffect(() => { mounted.current = true; initialRaw.current = rawDraft(); return () => { mounted.current = false; }; }, []);
  function close() {
    if (busy || submitting.current || !mounted.current || !isCurrent() || initialRaw.current === null) return;
    if (rawDraft() !== initialRaw.current && !window.confirm('Kaydedilmemiş stok bilgileri var. Girilen bilgilerden vazgeçip pencereyi kapatmak istiyor musunuz? Korunan gönderim kaydı silinmez.')) return;
    if (!busy && !submitting.current && mounted.current && isCurrent()) onClose();
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (busy || submitting.current || !mounted.current || !isCurrent()) return; submitting.current = true; setLocalError(''); const form = new FormData(event.currentTarget);
    try {
      if (mode === 'price') {
        const priceCents = toCents(String(form.get('price'))); const listPriceCents = form.get('listPrice') ? toCents(String(form.get('listPrice'))) : null;
        if (listPriceCents !== null && listPriceCents < priceCents) throw new Error('Liste fiyatı satış fiyatından düşük olamaz.');
        await onSave({ priceCents, listPriceCents: listPriceCents ?? priceCents, version: variant.version });
      } else {
        const value = toInteger(String(form.get('quantity')), mode === 'adjust');
        if (mode === 'adjust' && value === 0) throw new Error('Değişim sıfır olamaz.');
        const reason = String(form.get('reason')).trim(); if (reason.length < 5) throw new Error('İşlemin nedenini en az beş karakterle açıklayın.');
        await onSave({ [mode === 'adjust' ? 'delta' : 'quantity']: value, reason });
      }
    } catch (error) { if (mounted.current && isCurrent()) setLocalError(error instanceof Error ? error.message : 'Bilgileri kontrol edin.'); } finally { submitting.current = false; }
  }
  return <Modal title={mode === 'price' ? 'Fiyatı düzenle' : mode === 'adjust' ? 'Stok düzeltmesi' : mode === 'safety' ? 'Güvenlik payını düzenle' : 'Trendyol kapasitesi ayır'} description={`${product.name} · ${variant.sku} · ${variant.barcode}`} onClose={close} busy={busy}><form ref={formRef} onSubmit={submit}><div className="modal-content stack"><div className="mini-stats"><span>Merkezi bakiye <strong>{variant.balance}</strong></span><span>Trendyol tahsisi <strong>{variant.allocated}</strong></span><span>Web kullanılabilir <strong>{variant.available}</strong></span></div>{mode === 'price' ? <div className="form-grid"><Field label="Satış fiyatı (₺)"><input disabled={busy} name="price" required inputMode="decimal" defaultValue={(variant.priceCents / 100).toFixed(2)} autoFocus/></Field><Field label="Liste fiyatı (₺)"><input disabled={busy} name="listPrice" inputMode="decimal" defaultValue={variant.listPriceCents ? (variant.listPriceCents / 100).toFixed(2) : ''}/></Field></div> : <><Field label={mode === 'adjust' ? 'Değişim adedi' : mode === 'safety' ? 'Güvenlik payı' : 'Yeni toplam tahsis'} hint={mode === 'adjust' ? 'Giriş için pozitif, çıkış için negatif miktar. Örnek: 5 veya -2.' : mode === 'safety' ? 'Satışa açılmayacak yeni toplam adet.' : 'Ek miktarı değil, Trendyol için ayrılacak yeni toplam kapasiteyi girin.'}><input disabled={busy} name="quantity" required inputMode={mode === 'adjust' ? 'text' : 'numeric'} defaultValue={mode === 'allocate' ? variant.allocated : mode === 'safety' ? variant.safety : ''} placeholder={mode === 'adjust' ? '+ / − adet' : '0'} autoFocus/></Field><Field label="İşlem nedeni *"><textarea disabled={busy} name="reason" required minLength={5} maxLength={500} rows={3} placeholder="Örn. Yeni ürün girişi, sayım düzeltmesi…"/></Field><div className="info-note">{mode === 'adjust' ? 'Hareket geçmişi silinmez. Bu değişiklik kullanıcı hesabınız ve açıklamanızla kaydedilir.' : mode === 'safety' ? 'Güvenlik payı artışı mevcut rezervasyon veya tahsis kapasitesini tüketemez. Var olan açığı azaltan düşüşler kabul edilir; açık stok sorunları ayrıca incelenip kapatılır.' : 'Bu test aşamasında kapasite merkezde ayrılır. Trendyol mağazasına canlı stok gönderilmez. Belirsiz dış işlemler varsa tahsis azaltımı sunucu tarafından engellenebilir.'}</div></>}{(localError || error) && <div className="notice error" role="alert">{localError || error}</div>}</div><div className="modal-footer"><button type="button" className="button secondary" onClick={close} disabled={busy}>Vazgeç</button><button className="button primary" disabled={busy}>{busy ? 'Kaydediliyor…' : 'Kaydet'}</button></div></form></Modal>;
}
