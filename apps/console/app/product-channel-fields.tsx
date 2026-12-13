'use client';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { buildProductChannelMappings, blankProductChannelDraft, productChannelDefaultAttribute, productChannelIdentity, productChannelIdentityMatches, productChannelReferences, productChannelValidationKey, readProductChannelTaxonomy, resetProductChannelVariant, validProductChannelDraft, type ProductChannelDraft, type ProductChannelValidation, type ProductChannelVariant } from '../lib/product-channel-fields';
import type { AttributeDraft, Choice, TaxonomyEntry } from '../lib/taxonomy';
import './product-channel-fields.css';

export type ProductChannelFieldsProps = { variants: ProductChannelVariant[]; value: ProductChannelDraft | null; onChange: (draft: ProductChannelDraft) => void; onValidated?: (validation: ProductChannelValidation) => void; disabled: boolean; isCurrent: () => boolean; onUnauthorized: () => void };
function CachedSelect({ label, choices, value, disabled, onChange }: { label: string; choices: Choice[]; value?: number; disabled: boolean; onChange: (id?: number) => void }) {
  const [query, setQuery] = useState(''), found = choices.filter(choice => choice.name.toLocaleLowerCase('tr-TR').includes(query.toLocaleLowerCase('tr-TR'))), visible = found.slice(0, 200), selected = choices.find(choice => choice.id === value);
  if (selected && !visible.some(choice => choice.id === selected.id)) visible.unshift(selected);
  return <div className="channel-field-select"><label><span>{label}</span><select aria-label={label} value={value ?? ''} disabled={disabled} onChange={event => onChange(event.target.value ? Number(event.target.value) : undefined)}><option value="">Sözlükten seçin</option>{value && !selected && <option value={value} disabled>Güncel sözlükte bulunamadı</option>}{visible.map(choice => <option value={choice.id} key={choice.id}>{choice.name}</option>)}</select></label>{choices.length > 20 && <input aria-label={`${label} seçeneklerinde ara`} placeholder="Sözlük seçeneklerinde ara" value={query} disabled={disabled} onChange={event => setQuery(event.target.value)}/>}<small>{found.length > 200 ? 'İlk 200 sonuç gösteriliyor; aramayı daraltın.' : `${found.length} sözlük seçeneği`}</small></div>;
}
function CachedValues({ label, choices, values, disabled, onChange }: { label: string; choices: Choice[]; values: number[]; disabled: boolean; onChange: (ids: number[]) => void }) {
  const [query, setQuery] = useState(''), found = choices.filter(choice => choice.name.toLocaleLowerCase('tr-TR').includes(query.toLocaleLowerCase('tr-TR'))), visible = found.slice(0, 100);
  for (const choice of choices.filter(choice => values.includes(choice.id))) if (!visible.some(item => item.id === choice.id)) visible.push(choice);
  return <div className="channel-field-multiple"><input aria-label={`${label} değerlerinde ara`} value={query} onChange={event => setQuery(event.target.value)} disabled={disabled} placeholder="Değerlerde ara"/><div role="group" aria-label={label}>{visible.map(choice => <label key={choice.id}><input type="checkbox" checked={values.includes(choice.id)} disabled={disabled} onChange={event => onChange(event.target.checked ? [...values, choice.id] : values.filter(value => value !== choice.id))}/><span>{choice.name}</span></label>)}</div><small>{values.length} seçili · {found.length > 100 ? 'İlk 100 sonuç; aramayı daraltın.' : `${found.length} seçenek`}</small></div>;
}

export function ProductChannelFields(props: ProductChannelFieldsProps) {
  const callbacks = useRef(props); callbacks.current = props;
  const [entries, setEntries] = useState<TaxonomyEntry[]>([]), [loading, setLoading] = useState(!!props.value?.include), [attempted, setAttempted] = useState(false), [error, setError] = useState(''), [activeKey, setActiveKey] = useState(props.variants[0]?.key || '');
  const mounted = useRef(false), generation = useRef(0), controller = useRef<AbortController | null>(null), flight = useRef(false);
  const draft = props.value === null ? blankProductChannelDraft(props.variants) : props.value, valid = validProductChannelDraft(draft), admitted = props.isCurrent();
  const refs = productChannelReferences(entries, valid ? draft.categoryId : undefined), core = !!refs.categories.length && !!refs.brands.choices?.length && (refs.brands.nextPage === null || refs.brands.exactIds.length>0);
  const selectableBrandIds=new Set(refs.brands.exactIds),brandChoices=(refs.brands.choices??[]).filter(brand=>refs.brands.nextPage===null||selectableBrandIds.has(brand.id));
  const active = props.variants.find(variant => variant.key === activeKey) || props.variants[0], row = active && valid ? draft.variants[active.key] : undefined, rowCurrent = !!active && !!row && productChannelIdentityMatches(row.identity, active);
  const locked = props.disabled || loading || !valid || !draft.include;
  const current = () => mounted.current && callbacks.current.isCurrent();
  function change(next: ProductChannelDraft) { if (current() && !callbacks.current.disabled) callbacks.current.onChange(next); }
  async function readCache() {
    if (!current() || flight.current) return; flight.current = true; const ticket = ++generation.current; controller.current = new AbortController(); setLoading(true); setAttempted(true); setError('');
    try { const value = await api<unknown>('/sync/taxonomy', { signal: controller.current.signal }); if (current() && ticket === generation.current) setEntries(readProductChannelTaxonomy(value)); }
    catch (failure) { if (current() && ticket === generation.current) { setEntries([]); if (failure instanceof ApiError && [401, 403].includes(failure.status)) callbacks.current.onUnauthorized(); else setError('Yerel Trendyol sözlükleri okunamadı. Girdiğiniz alanlar korunuyor; eşlemeyi eklemeden Inventory kaydı yapabilirsiniz.'); } }
    finally { if (ticket === generation.current) { flight.current = false; if (current()) setLoading(false); } }
  }
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; ++generation.current; controller.current?.abort(); flight.current = false; }; }, []);
  useEffect(() => { if (valid && draft.include && !attempted) void readCache(); }, [valid && draft.include]);
  useEffect(() => { if (!admitted) { ++generation.current; controller.current?.abort(); flight.current = false; setEntries([]); setLoading(false); setAttempted(false); } }, [admitted]);
  const validationKey = productChannelValidationKey(props.value, props.variants);
  const validation: ProductChannelValidation = { key: validationKey, mappings: null, message: '' };
  if (valid && (!draft.include || !loading && !error)) try { validation.mappings = buildProductChannelMappings(draft, entries, props.variants); validation.message = draft.include ? 'Yerel sözlük ve varyant alanları kontrol edildi. Bu, Trendyol bağlantısı veya yayın onayı değildir.' : 'Bu kayda kanal eşlemesi eklenmiyor.'; } catch (failure) { validation.message = failure instanceof Error ? failure.message : 'Trendyol alanları tamamlanmalı.'; }
  else validation.message = loading ? 'Yerel sözlük kontrolü sürüyor; eşleme henüz doğrulanmadı.' : 'Kanal sözlüğü veya taslak doğrulanamadı; eşleme hazır değil.';
  const mappingValid = validation.mappings !== null;
  useEffect(() => { if (current()) callbacks.current.onValidated?.(validation); }, [validationKey, entries, loading, error, admitted, valid, mappingValid, validation.message]);
  function changeAttribute(id: number, patch: Partial<AttributeDraft>, initial: AttributeDraft) {
    if (!active || !rowCurrent || !valid || !draft.include) return;
    const existing = row!.attributes[id] ?? initial;
    change({ ...draft, variants: { ...draft.variants, [active.key]: { identity: productChannelIdentity(active), attributes: { ...row!.attributes, [id]: { ...existing, ...patch } } } } });
  }
  function resetVariant() {
    if (!active || !valid) return;
    if (row && Object.values(row.attributes).some(value => value.values.length || value.custom) && !window.confirm('Yalnız bu varyantın saklanan kanal özellikleri sıfırlansın mı? Inventory ürünü veya stok değiştirilmez.')) return;
    change(resetProductChannelVariant(draft, active));
  }
  if (!admitted) return <section className="product-channel-fields" aria-label="Yeni ürün Trendyol özellikleri"><p role="status">Kanal alanları güncel oturumdan yeniden açılmalı.</p></section>;
  return <section className="product-channel-fields" aria-label="Yeni ürün Trendyol özellikleri">
    <div className="channel-fields-heading"><div><h3>Trendyol kategori ve varyant özellikleri</h3><p>Inventory kategorisi ile Trendyol alt kategorisi ayrı alanlardır. Sayısal kimlikler yalnız resmî sözlük seçeneklerinden seçilir.</p></div><button type="button" className="text-button" disabled={props.disabled || loading} onClick={() => void readCache()}>{loading ? 'Sözlük okunuyor…' : 'Yerel sözlüğü tekrar oku'}</button></div>
    {!valid ? <p role="alert">Saklanan kanal taslağı doğrulanamadı. Bu ürünün kanal alanlarını yeniden açın.</p> : <>
      <label className="channel-fields-include"><input type="checkbox" checked={draft.include} disabled={props.disabled || !draft.include && (loading || !core)} onChange={event => change({ ...draft, include: event.target.checked })}/><span>Trendyol özelliklerini bu ürün kaydına ekle</span></label>
      {!draft.include && <p className="info-note">Bu alanlar eklenmeden Inventory ve site kaydı yapılabilir. Trendyol için seçilmiş bir aktarım tercihi, eksik eşlemeyi tamamlanmış veya ürünü yayında yapmaz.</p>}
      {error && <p className="notice error" role="alert">{error}</p>}
      {!attempted && !loading && <p className="info-note">Trendyol alanlarını eklemek için önce yerel sözlüğü okuyun. Inventory ve site kaydı için sözlük okuma zorunlu değildir.</p>}
      {attempted && !loading && !core && <div className="channel-fields-missing" role="status"><strong>Güncel kategori ve marka sözlüğü henüz hazır değil.</strong><p>Bağlantı ayarlarından resmî sözlükleri yükledikten sonra burada yeniden okuyun. Bu ekran sağlayıcıya istek göndermez; örnek kimlik üretmez. Kanal alanlarını eklemeden Inventory kaydı yapabilirsiniz.</p></div>}
      <fieldset disabled={locked}><legend>Resmî kanal sınıflandırması</legend><div className="form-grid"><CachedSelect label="Trendyol alt kategorisi" choices={refs.categories} value={draft.categoryId} disabled={locked || !core} onChange={categoryId => { if (Object.values(draft.variants).some(row => Object.values(row.attributes).some(value => value.values.length || value.custom)) && !window.confirm('Kategori değişince bu kategoriye bağlı varyant özellikleri temizlenir. Devam etmek istiyor musunuz?')) return; change({ ...draft, categoryId, variants: Object.fromEntries(props.variants.map(variant => [variant.key, { identity: productChannelIdentity(variant), attributes: {} }])) }); }}/><CachedSelect label="Trendyol markası" choices={brandChoices} value={draft.brandId} disabled={locked || !core} onChange={brandId => change({ ...draft, brandId })}/></div>
        <label className="field"><span>Ürün desisi</span><input aria-label="Ürün desisi" inputMode="decimal" value={draft.dimensionalWeight} maxLength={24} onChange={event => change({ ...draft, dimensionalWeight: event.target.value })}/><small>İsteğe bağlıdır; taşıma veya paket miktarı uydurulmaz.</small></label>
        {draft.categoryId && refs.schema === null && <p className="channel-fields-missing">Seçili kategorinin güncel özellik şeması yüklenmemiş. Zorunlu alanlar bilinmeden eşleme hazır sayılamaz.</p>}
        {draft.categoryId && refs.schema !== null && <>
          <label className="field"><span>Özellik girilecek varyant</span><select aria-label="Özellik girilecek varyant" value={active?.key ?? ''} onChange={event => setActiveKey(event.target.value)}>{props.variants.map(variant => <option key={variant.key} value={variant.key}>{variant.sku || 'SKU girilmedi'} · {variant.color || 'Renk yok'} / {variant.size || 'Beden yok'} · {variant.barcode || 'Barkod yok'}</option>)}</select></label>
          {active && <div className="channel-fields-variant"><h4>{active.sku || 'Varyant'} · {active.color || 'Renk yok'} / {active.size || 'Beden yok'}</h4><p>Her varyantın renk/beden özellikleri ayrı seçilir. Inventory renginden, bedeninden veya başka varyanttan sözlük kimliği otomatik kopyalanmaz.</p>{!rowCurrent ? <div className="channel-fields-missing"><p>Bu varyantın SKU, barkod, renk veya bedeni değişti ya da yeni eklendi. Eski özellikler uygulanmaz.</p><button type="button" className="button secondary" onClick={resetVariant}>Bu varyantın özelliklerini yeniden incele</button></div> : <>
            {refs.schema.length === 0 ? <p>Bu kategoride ek varyant özelliği bulunmuyor.</p> : refs.schema.map(definition => {
              const id = definition.attribute.id, page = refs.valuePages[id], choices = page?.choices ?? null, initial = productChannelDefaultAttribute(definition, entries, draft.categoryId!), attribute = row!.attributes[id] ?? initial, label = definition.attribute.name;
              return <section className="channel-field-attribute" key={`${draft.categoryId}:${active.key}:${id}`}><h5>{label}{definition.required && <span> · Zorunlu</span>}{definition.varianter && <small>Varyant özelliği</small>}{definition.slicer && <small>Ayrı içerik özelliği</small>}</h5>{definition.allowCustom && <label className="field"><span>{label} değer biçimi</span><select aria-label={`${label} değer biçimi`} value={attribute.mode} onChange={event => changeAttribute(id, { mode: event.target.value as AttributeDraft['mode'] }, initial)}><option value="list">Sözlükten seç</option><option value="custom">Serbest değer yaz</option></select></label>}{attribute.mode === 'custom' && definition.allowCustom ? <label className="field"><span>{label}</span><input aria-label={label} value={attribute.custom} maxLength={500} onChange={event => changeAttribute(id, { mode: 'custom', custom: event.target.value }, initial)}/></label> : choices === null || page.nextPage !== null ? <p className="channel-fields-missing">{label} değer sözlüğünün bütün sayfaları henüz hazır değil. Ayarlardan yükleyip yerel sözlüğü yeniden okuyun.</p> : definition.allowMultipleAttributeValues ? <CachedValues label={label} choices={choices} values={attribute.values} disabled={locked} onChange={values => changeAttribute(id, { mode: 'list', values }, initial)}/> : <CachedSelect label={label} choices={choices} value={attribute.values[0]} disabled={locked} onChange={value => changeAttribute(id, { mode: 'list', values: value ? [value] : [] }, initial)}/>}</section>;
            })}
            <button type="button" className="text-button" onClick={resetVariant}>Bu varyantın kanal özelliklerini sıfırla</button>
          </>}</div>}
        </>}
      </fieldset>
      {draft.include && <p className="channel-fields-status" role="status">{validation.message}</p>}
    </>}
  </section>;
}
