'use client';

import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { dateTime, Product, statusText, Variant } from '../lib/domain';
import { AttributeDraft, buildMappingAttributes, categoryAttributes, categoryChoices, Choice, draftsFromMapping, Mapping, pagedChoices, selectableBrandPages, TaxonomyEntry } from '../lib/taxonomy';

type MappingResponse = { mapping: Mapping; externalIds: Record<string, unknown>; observedState: string };
const defaultDraft = (custom = false): AttributeDraft => ({ mode: custom ? 'custom' : 'list', values: [], custom: '' });

// Freeze opening defaults independently of later dictionary reads. Empty default
// entries and click order do not create changes; raw custom/desi text still does.
function openingDefaults(entries: TaxonomyEntry[]): Record<string, AttributeDraft['mode']> {
  const defaults: Record<string, AttributeDraft['mode']> = {};
  for (const entry of entries) {
    const category = /^attributes:(\d+)$/.exec(entry.key)?.[1];
    if (!category) continue;
    for (const definition of categoryAttributes(entry.payload) ?? []) {
      const choices = pagedChoices(entries, `values:${category}:${definition.attribute.id}`, 'values').choices;
      defaults[`${category}:${definition.attribute.id}`] = definition.allowCustom && !choices?.length ? 'custom' : 'list';
    }
  }
  return defaults;
}
function rawMappingDraft(mapping: Mapping, drafts: Record<number, AttributeDraft>, desi: string, defaults: Record<string, AttributeDraft['mode']>) {
  const attributes = Object.entries(drafts).sort(([a], [b]) => Number(a) - Number(b)).filter(([id, draft]) => draft.values.length || draft.custom !== '' || draft.mode !== (defaults[`${mapping.categoryId}:${id}`] ?? 'list')).map(([id, draft]) => [Number(id), draft.mode, [...draft.values].sort((a, b) => a - b), draft.custom]);
  return JSON.stringify({ category: mapping.categoryId ?? null, brand: mapping.brandId ?? null, desi, attributes });
}


function SearchableSelect({ label, choices, value, onChange, required, disabled, placeholder = 'Seçin' }: { label: string; choices: Choice[]; value: number | undefined; onChange: (value: number | undefined) => void; required?: boolean; disabled?: boolean; placeholder?: string }) {
  const [query, setQuery] = useState('');
  const matches = choices.filter(choice => choice.name.toLocaleLowerCase('tr').includes(query.toLocaleLowerCase('tr')));
  const visible = matches.slice(0, 200);
  const selected = choices.find(choice => choice.id === value);
  if (selected && !visible.some(choice => choice.id === value)) visible.unshift(selected);
  return <div className="field"><label><span>{label}{required ? ' *' : ''}</span><select aria-label={label} value={value ?? ''} required={required} disabled={disabled} onChange={event => onChange(event.target.value ? Number(event.target.value) : undefined)}><option value="">{placeholder}</option>{value && !selected && <option value={value} disabled>Güncel sözlükte yok · {value}</option>}{visible.map(choice => <option key={choice.id} value={choice.id}>{choice.name}</option>)}</select></label>{choices.length > 20 && <input className="dictionary-search" aria-label={`${label} seçeneklerinde ara`} placeholder="Seçeneklerde ara…" value={query} onChange={event => setQuery(event.target.value)} disabled={disabled}/>}<small>{matches.length > 200 ? `${matches.length} eşleşmenin ilk 200'ü. Aramayı daraltın.` : `${matches.length} seçenek`}</small></div>;
}

function MultiSelect({ label, choices, values, onChange, disabled }: { label: string; choices: Choice[]; values: number[]; onChange: (values: number[]) => void; disabled: boolean }) {
  const [query, setQuery] = useState('');
  const matches = choices.filter(choice => choice.name.toLocaleLowerCase('tr').includes(query.toLocaleLowerCase('tr')));
  const visible = matches.slice(0, 100);
  for (const choice of choices.filter(choice => values.includes(choice.id))) if (!visible.some(item => item.id === choice.id)) visible.unshift(choice);
  return <div className="multi-select"><input aria-label={`${label} değerlerinde ara`} placeholder="Değer ara…" value={query} onChange={event => setQuery(event.target.value)} disabled={disabled}/><div className="multi-select-options" role="group" aria-label={label}>{visible.map(choice => <label key={choice.id}><input type="checkbox" checked={values.includes(choice.id)} disabled={disabled} onChange={event => onChange(event.target.checked ? [...values, choice.id] : values.filter(value => value !== choice.id))}/><span>{choice.name}</span></label>)}</div><small>{values.length} seçim · {matches.length > 100 ? 'İlk 100 sonuç; daha fazla değer için arayın.' : `${matches.length} seçenek`}</small></div>;
}

export function TrendyolMappingDialog({ product, variant, configured, busy, error, isCurrent, onSessionExpired, onClose, onSave }: { product: Product; variant: Variant; configured: boolean; busy: boolean; error: string; isCurrent: () => boolean; onSessionExpired: () => void; onClose: () => void; onSave: (mapping: Mapping) => Promise<void> }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [entries, setEntries] = useState<TaxonomyEntry[]>([]);
  const [mapping, setMapping] = useState<Mapping>({});
  const [drafts, setDrafts] = useState<Record<number, AttributeDraft>>({});
  const [external, setExternal] = useState<MappingResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [localError, setLocalError] = useState('');
  const [notice, setNotice] = useState('');
  const [brandQuery,setBrandQuery]=useState('');
  const [desi, setDesi] = useState('');
  const mounted = useRef(false), submitting = useRef(false);
  const defaults = useRef<Record<string, AttributeDraft['mode']>>({});
  const initialRaw = useRef(rawMappingDraft({}, {}, '', {}));
  useEffect(() => { mounted.current = true; const element = dialog.current; element?.showModal(); return () => { mounted.current = false; element?.close(); }; }, []);
  const current = useCallback(() => mounted.current && isCurrent(), [isCurrent]);
  const reloadDictionaries = useCallback(async () => {
    if (!current()) return;
    setRefreshing(true); setLocalError('');
    try { const result = await api<{ items: TaxonomyEntry[] }>('/sync/taxonomy'); if (current()) setEntries(result.items); }
    catch (error) { if (!current()) return; if (error instanceof ApiError && error.status === 401) onSessionExpired(); else setLocalError(error instanceof Error ? error.message : 'Sözlükler okunamadı.'); }
    finally { if (current()) setRefreshing(false); }
  }, [current, onSessionExpired]);
  useEffect(() => {
    if (!current()) return;
    let cancelled = false;
    void Promise.all([api<MappingResponse>(`/variants/${variant.id}/trendyol-mapping`), api<{ items: TaxonomyEntry[] }>('/sync/taxonomy')]).then(([result, dictionaries]) => {
      if (cancelled || !current()) return;
      const opening = result.mapping ?? {}, openingDrafts = draftsFromMapping(opening.attributes), openingDesi = opening.dimensionalWeight?.toString() ?? '';
      defaults.current = openingDefaults(dictionaries.items);
      initialRaw.current = rawMappingDraft(opening, openingDrafts, openingDesi, defaults.current);
      setMapping(opening); setExternal(result); setEntries(dictionaries.items); setDrafts(openingDrafts); setDesi(openingDesi);
    }).catch(error => { if (cancelled || !current()) return; if (error instanceof ApiError && error.status === 401) onSessionExpired(); else setLocalError(error instanceof Error ? error.message : 'Eşleme bilgileri okunamadı.'); }).finally(() => { if (!cancelled && current()) setLoading(false); });
    return () => { cancelled = true; };
  }, [variant.id, current, onSessionExpired]);
  const entry = (key: string) => entries.find(item => item.key === key);
  const categoryEntry = entry('categories'); const brandPages = selectableBrandPages(entries);
  const categories = categoryChoices(categoryEntry?.payload); const brands = brandPages.choices ?? [];
  const attributeEntry = mapping.categoryId ? entry(`attributes:${mapping.categoryId}`) : undefined;
  const schema = categoryAttributes(attributeEntry?.payload);
  const valuePages = Object.fromEntries((schema ?? []).map(definition => [definition.attribute.id, pagedChoices(entries, `values:${mapping.categoryId}:${definition.attribute.id}`, 'values')]));
  const values = Object.fromEntries((schema ?? []).map(definition => [definition.attribute.id, valuePages[definition.attribute.id].choices]));
  const coreReady = !!categories.length && !!brands.length && schema !== null;
  async function requestRefresh(categoryId?: number, attributeId?: number, page = 0, forcePart?: 'categories' | 'brands' | 'brandName') {
    if (!current()) return;
    setRefreshing(true); setLocalError(''); setNotice('');
    try {
      const parts = forcePart ? [forcePart] : attributeId ? ['values'] : categoryId ? ['attributes'] : ['categories', 'brands'];
      let blocked = !configured;
      for (const part of parts) {
        if (!current()) return;
        const result = await api<{ blocked?: boolean; message?: string }>('/sync/taxonomy/refresh', { method: 'POST', body: { part, page, ...(part==='brandName'?{name:brandQuery.trim()}:{}), ...(categoryId ? { categoryId } : {}), ...(attributeId ? { attributeId } : {}) }, idempotencyKey: crypto.randomUUID() });
        if (!current()) return;
        blocked ||= result.blocked === true;
      }
      setNotice(blocked ? 'Trendyol bağlantısı kurulmadığı için sözlük yenilemesi bekliyor.' : 'Sözlük yenileme talebi kaydedildi. Tamamlandığında “Sözlüğü tekrar oku” ile güncel seçenekleri yükleyin.');
    } catch (error) { if (!current()) return; if (error instanceof ApiError && error.status === 401) onSessionExpired(); else setLocalError(error instanceof Error ? error.message : 'Sözlük yenileme talebi kaydedilemedi.'); }
    finally { if (current()) setRefreshing(false); }
  }
  function changeDraft(id: number, next: Partial<AttributeDraft>, defaultCustom = false) {
    setDrafts(current => ({ ...current, [id]: { ...(current[id] ?? defaultDraft(defaultCustom)), ...next } }));
  }
  function close() {
    if (busy || refreshing || submitting.current || !current()) return;
    if (rawMappingDraft(mapping, drafts, desi, defaults.current) !== initialRaw.current && !window.confirm('Kaydedilmemiş eşleme bilgileri var. Girilen bilgilerden vazgeçip pencereyi kapatmak istiyor musunuz? Korunan gönderim kaydı silinmez.')) return;
    if (!busy && !refreshing && !submitting.current && current()) onClose();
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (busy || loading || refreshing || submitting.current || !current()) return; submitting.current = true; setLocalError(''); setNotice('');
    try {
      if (!coreReady || !schema) throw new Error('Güncel kategori, marka ve kategori özellik sözlükleri yüklenmelidir.');
      if (!categories.some(item => item.id === mapping.categoryId)) throw new Error('Güncel sözlükten bir alt kategori seçin.');
      if (!brands.some(item => item.id === mapping.brandId)) throw new Error('Güncel sözlükten bir marka seçin.');
      const attributes = buildMappingAttributes(schema, drafts, values);
      const weight = desi === '' ? undefined : Number(desi.replace(',', '.'));
      if (weight !== undefined && (!Number.isFinite(weight) || weight < 0)) throw new Error('Desi sıfır veya pozitif bir sayı olmalı.');
      await onSave({ categoryId: mapping.categoryId, brandId: mapping.brandId, attributes, ...(weight === undefined ? {} : { dimensionalWeight: weight }) });
    } catch (error) { if (current()) setLocalError(error instanceof Error ? error.message : 'Eşleme kaydedilemedi.'); } finally { submitting.current = false; }
  }
  if (!isCurrent()) return null;
  return <dialog className="modal mapping-modal" ref={dialog} aria-labelledby="mapping-title" onCancel={event => { event.preventDefault(); close(); }}><div className="modal-top"><div><p className="eyebrow">KANAL EŞLEMESİ</p><h2 id="mapping-title">Trendyol ürün özellikleri</h2><p className="muted">{product.name} · {variant.sku} · {variant.barcode}</p></div><button className="icon-button" aria-label="Eşleme penceresini kapat" onClick={close} disabled={busy || refreshing}>✕</button></div><form onSubmit={submit}><div className="modal-content">
    {!configured && <div className="notice warning" role="status">Trendyol bağlantısı henüz kurulmadı. Resmî sözlükler yüklenmeden eşleme kaydedilemez. Bu ekran canlı mağazaya ürün göndermez.</div>}
    {loading ? <div className="inline-loading">Eşleme ve sözlükler yükleniyor…</div> : <>
      <div className="mapping-status"><span>Kanalda gözlenen durum: <strong>{statusText(external?.observedState ?? 'UNKNOWN')}</strong></span><button type="button" className="text-button" onClick={() => void reloadDictionaries()} disabled={refreshing}>{refreshing ? 'Okunuyor…' : 'Sözlüğü tekrar oku'}</button></div>
      {external && Object.keys(external.externalIds ?? {}).length > 0 && <dl className="external-ids">{Object.entries(external.externalIds).map(([key, value]) => <div key={key}><dt>{({ contentId: 'İçerik', variantId: 'Varyant', listingId: 'Listeleme' } as Record<string, string>)[key] ?? key}</dt><dd>{String(value ?? '—')}</dd></div>)}</dl>}
      <div className="dictionary-pagination"><label>Resmî marka adı (büyük/küçük harfe duyarlı)<input value={brandQuery} maxLength={150} disabled={refreshing||busy} onChange={e=>setBrandQuery(e.target.value)} /></label><button type="button" className="text-button" disabled={refreshing||busy||!brandQuery.trim()} onClick={()=>void requestRefresh(undefined,undefined,0,'brandName')}>Tam marka adını doğrula</button></div>
      {(!categoryEntry || !brandPages.choices) && <div className="dictionary-empty"><h3>Trendyol sözlüğü henüz yok.</h3><p>Kategori ve marka seçenekleri, bağlantı kurulduktan sonra resmî kaynaktan alınır. Örnek veya uydurma değerlerle ürün yayınlanmaz.</p><button type="button" className="button secondary small-button" onClick={() => void requestRefresh()} disabled={refreshing}>Kategori ve marka sözlüğünü yükle</button></div>}
      <div className="form-grid"><SearchableSelect label="Trendyol alt kategorisi" choices={categories} value={mapping.categoryId} onChange={categoryId => { setMapping(current => ({ ...current, categoryId, attributes: [] })); setDrafts({}); }} required disabled={!categories.length || busy}/><SearchableSelect label="Trendyol markası" choices={brands} value={mapping.brandId} onChange={brandId => setMapping(current => ({ ...current, brandId }))} required disabled={!brands.length || busy}/></div>
      {brandPages.choices && brandPages.nextPage !== null && <div className="dictionary-pagination"><span>Marka sözlüğünün tüm sayfaları henüz yüklenmedi.</span><button type="button" className="text-button" disabled={refreshing} onClick={() => void requestRefresh(undefined, undefined, brandPages.nextPage!, 'brands')}>Sonraki marka sayfasını yükle</button></div>}
      {mapping.categoryId && <div className="category-schema-section"><div className="section-heading"><div><h3>Kategoriye ait özellikler</h3><p className="muted small">{attributeEntry ? `Son sözlük: ${dateTime(attributeEntry.refreshedAt)}` : 'Kategori özellikleri henüz yüklenmedi.'}</p></div><button type="button" className="button secondary small-button" onClick={() => void requestRefresh(mapping.categoryId)} disabled={refreshing}>{schema ? 'Özellikleri yenile' : 'Özellikleri yükle'}</button></div>{schema === null ? <div className="info-note">Bu kategori için özellik şeması alınmadan zorunlu alanlar ve varyant kuralları doğrulanamaz.</div> : schema.length === 0 ? <p className="muted small">Bu kategorinin sözlüğünde ek özellik bulunmuyor.</p> : <div className="attributes-grid">{schema.map(definition => { const id = definition.attribute.id; const options = values[id]; const draft = drafts[id] ?? defaultDraft(definition.allowCustom && !options?.length); return <div className="attribute-card" key={id}><div className="attribute-title"><h4>{definition.attribute.name}{definition.required && <span className="required-marker"> *</span>}</h4><div>{definition.slicer && <span className="attribute-tag">Ayrı içerik</span>}{definition.varianter && <span className="attribute-tag">Varyant</span>}{!definition.required && <span className="attribute-tag">İsteğe bağlı</span>}</div></div>{definition.allowCustom && <label className="field"><span>Değer biçimi</span><select aria-label={`${definition.attribute.name} değer biçimi`} value={draft.mode} onChange={event => changeDraft(id, { mode: event.target.value as 'list' | 'custom' }, draft.mode === 'custom')} disabled={busy}><option value="list">Sözlükten seç</option><option value="custom">Serbest değer yaz</option></select></label>}{draft.mode === 'custom' && definition.allowCustom ? <label className="field"><span>{definition.attribute.name}{definition.required ? ' *' : ''}</span><input aria-label={definition.attribute.name} value={draft.custom} onChange={event => changeDraft(id, { mode: 'custom', custom: event.target.value })} required={definition.required} maxLength={500} disabled={busy} placeholder="Değer girin"/></label> : options === null ? <div className="dictionary-missing"><p>Bu özelliğin değer sözlüğü yüklenmedi.</p><button type="button" className="text-button" onClick={() => void requestRefresh(mapping.categoryId, id)} disabled={refreshing}>Değerleri yükle</button></div> : definition.allowMultipleAttributeValues ? <MultiSelect label={definition.attribute.name} choices={options} values={draft.values} onChange={selected => changeDraft(id, { mode: 'list', values: selected })} disabled={busy}/> : <SearchableSelect label={definition.attribute.name} choices={options} value={draft.values[0]} onChange={value => changeDraft(id, { mode: 'list', values: value ? [value] : [] })} required={definition.required} disabled={busy}/>} {draft.mode === "list" && options !== null && valuePages[id].nextPage !== null && <div className="dictionary-pagination"><span>Değer listesi tamamlanmadı.</span><button type="button" className="text-button" disabled={refreshing} onClick={() => void requestRefresh(mapping.categoryId, id, valuePages[id].nextPage!)}>Sonraki değerleri yükle</button></div>}</div>; })}</div>}</div>}
      <div className="form-grid mapping-extra"><label className="field"><span>Desi</span><input name="dimensionalWeight" inputMode="decimal" value={desi} onChange={event => setDesi(event.target.value)} placeholder="İsteğe bağlı" disabled={busy}/><small>Kanalın ürün için gerektirdiği durumda girin.</small></label></div>
      <div className="info-note">Eşleme yalnız bu varyanta kaydedilir. Aynı ürünün beden ve renk varyantları kendi özellik değerlerini taşımalıdır. Eşleme kaydı, yayınlama veya stok gönderimi değildir.</div>
    </>}
    {notice && <div className="notice neutral" role="status">{notice}</div>}{(localError || error) && <div className="notice error" role="alert">{localError || error}</div>}
    </div><div className="modal-footer"><button type="button" className="button secondary" onClick={close} disabled={busy || refreshing}>Vazgeç</button><button type="submit" className="button primary" disabled={busy || loading || refreshing || !coreReady}>{busy ? 'Kaydediliyor…' : 'Eşlemeyi kaydet'}</button></div></form></dialog>;
}
