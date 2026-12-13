import { buildMappingAttributes, categoryAttributes, categoryChoices, pagedChoices, selectableBrandPages, type AttributeDraft, type CategoryAttribute, type Mapping, type TaxonomyEntry } from './taxonomy.ts';

export type ProductChannelVariant = { key: string; sku: string; barcode: string; color: string; size: string; origin: string };
export type ProductChannelIdentity = Omit<ProductChannelVariant, 'key'>;
export type ProductChannelVariantDraft = { identity: ProductChannelIdentity; attributes: Record<number, AttributeDraft> };
export type ProductChannelDraft = { format: 'zentra-product-channel-draft-v1'; include: boolean; categoryId?: number; brandId?: number; dimensionalWeight: string; variants: Record<string, ProductChannelVariantDraft> };
export type ProductChannelValidation = { key: string; mappings: Record<string, Mapping> | null; message: string };
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const identityFields = ['sku', 'barcode', 'color', 'size', 'origin'] as const;
const identityLimits = { sku: 100, barcode: 40, color: 100, size: 100, origin: 2 };
const exact = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
export const productChannelIdentity = (variant: ProductChannelVariant): ProductChannelIdentity => Object.fromEntries(identityFields.map(key => [key, variant[key]])) as ProductChannelIdentity;
export const productChannelIdentityMatches = (stored: ProductChannelIdentity, current: ProductChannelVariant) => identityFields.every(key => stored[key] === current[key]);
export function productChannelValidationKey(value: ProductChannelDraft | null, variants: ProductChannelVariant[]): string {
  return JSON.stringify({ draft: value, variants: variants.map(variant => ({ key: variant.key, ...productChannelIdentity(variant) })) });
}
export function blankProductChannelDraft(variants: ProductChannelVariant[]): ProductChannelDraft {
  return { format: 'zentra-product-channel-draft-v1', include: false, dimensionalWeight: '', variants: Object.fromEntries(variants.map(variant => [variant.key, { identity: productChannelIdentity(variant), attributes: {} }])) };
}
export function validProductChannelDraft(value: unknown): value is ProductChannelDraft {
  if (!record(value) || !['format', 'include', 'dimensionalWeight', 'variants'].every(key => Object.hasOwn(value, key)) || Object.keys(value).some(key => !['format', 'include', 'categoryId', 'brandId', 'dimensionalWeight', 'variants'].includes(key)) || value.format !== 'zentra-product-channel-draft-v1' || typeof value.include !== 'boolean' || typeof value.dimensionalWeight !== 'string' || value.dimensionalWeight.length > 24 || !record(value.variants) || Object.keys(value.variants).length > 200 || value.categoryId !== undefined && !positive(value.categoryId) || value.brandId !== undefined && !positive(value.brandId)) return false;
  return Object.entries(value.variants).every(([key, row]) => {
    if (!uuid.test(key) || !record(row) || !exact(row, ['identity', 'attributes']) || !record(row.identity) || !record(row.attributes) || Object.keys(row.attributes).length > 100) return false;
    const identity = row.identity;
    if (!exact(identity, [...identityFields]) || identityFields.some(field => typeof identity[field] !== 'string' || (identity[field] as string).length > identityLimits[field])) return false;
    return Object.entries(row.attributes).every(([id, raw]) => /^[1-9]\d*$/.test(id) && positive(Number(id)) && record(raw) && exact(raw, ['mode', 'values', 'custom']) && ['list', 'custom'].includes(String(raw.mode)) && Array.isArray(raw.values) && raw.values.length <= 1000 && raw.values.every(positive) && new Set(raw.values).size === raw.values.length && typeof raw.custom === 'string' && raw.custom.length <= 500);
  });
}

/** Accept only the API's account-scoped public DTO. Private cache prefixes are
 * never guessed or stripped in this client. Dictionaries are never persisted. */
export function readProductChannelTaxonomy(value: unknown): TaxonomyEntry[] {
  if (!record(value) || !Array.isArray(value.items)) throw new Error('Yerel Trendyol sözlükleri doğrulanamadı.');
  const seen = new Set<string>();
  return value.items.map(raw => {
    if (!record(raw) || typeof raw.key !== 'string' || !/^(?:categories|brands(?::\d+)?|brand-name:[^\s:]{1,1400}|attributes:[1-9]\d*|values:[1-9]\d*:[1-9]\d*(?::\d+)?)$/.test(raw.key) || seen.has(raw.key) || typeof raw.refreshedAt !== 'string' || !Number.isFinite(Date.parse(raw.refreshedAt)) || !Object.hasOwn(raw, 'payload')) throw new Error('Yerel Trendyol sözlük yanıtı doğrulanamadı.');
    seen.add(raw.key); return { key: raw.key, payload: raw.payload, refreshedAt: raw.refreshedAt };
  });
}
export function freshProductChannelEntries(entries: TaxonomyEntry[], now = Date.now()) {
  return entries.filter(entry => { const at = Date.parse(entry.refreshedAt); return Number.isFinite(at) && at <= now + 60000 && at > now - 7 * 24 * 60 * 60 * 1000; });
}
export function productChannelReferences(entries: TaxonomyEntry[], categoryId?: number, now = Date.now()) {
  const fresh = freshProductChannelEntries(entries, now), rawCategories = categoryChoices(fresh.find(entry => entry.key === 'categories')?.payload), rawBrands = selectableBrandPages(fresh);
  const validChoices = (choices: { id: number; name: string }[]) => choices.every(choice => positive(choice.id) && choice.name.trim().length > 0);
  const categories = validChoices(rawCategories) && new Set(rawCategories.map(category => category.id)).size === rawCategories.length ? rawCategories : [];
  const brands = rawBrands.choices && !validChoices(rawBrands.choices) ? { choices: null, nextPage: 0, exactIds: [] as number[] } : rawBrands;
  const schemaEntry = categoryId ? fresh.find(entry => entry.key === `attributes:${categoryId}`) : undefined;
  const rawSchema = categoryAttributes(schemaEntry?.payload), schema = rawSchema && rawSchema.every(definition => positive(definition.attribute.id) && definition.attribute.name.trim().length > 0) && new Set(rawSchema.map(definition => definition.attribute.id)).size === rawSchema.length ? rawSchema : null;
  const valuePages = Object.fromEntries((schema ?? []).map(definition => { const page = pagedChoices(fresh, `values:${categoryId}:${definition.attribute.id}`, 'values'); return [definition.attribute.id, page.choices && !validChoices(page.choices) ? { choices: null, nextPage: 0 } : page]; })) as Record<number, ReturnType<typeof pagedChoices>>;
  return { categories, brands, schema, schemaEntry, valuePages };
}
export function productChannelDefaultAttribute(definition: CategoryAttribute, entries: TaxonomyEntry[], categoryId: number): AttributeDraft {
  const choices = pagedChoices(freshProductChannelEntries(entries), `values:${categoryId}:${definition.attribute.id}`, 'values').choices;
  return { mode: definition.allowCustom && !choices?.length ? 'custom' : 'list', values: [], custom: '' };
}
export function resetProductChannelVariant(draft: ProductChannelDraft, variant: ProductChannelVariant): ProductChannelDraft {
  return { ...draft, variants: { ...draft.variants, [variant.key]: { identity: productChannelIdentity(variant), attributes: {} } } };
}
export function buildProductChannelMappings(value: ProductChannelDraft | null, entries: TaxonomyEntry[], variants: ProductChannelVariant[], now = Date.now()): Record<string, Mapping> {
  if (value === null || validProductChannelDraft(value) && !value.include) return {};
  if (!validProductChannelDraft(value)) throw new Error('Saklanan Trendyol alanları doğrulanamadı; yeni kayıt gönderilmedi.');
  if (variants.length < 1 || variants.length > 200 || new Set(variants.map(variant => variant.key)).size !== variants.length || variants.some(variant => !uuid.test(variant.key))) throw new Error('Varyant kapsamı doğrulanamadı.');
  const refs = productChannelReferences(entries, value.categoryId, now);
  if (!refs.categories.length || !refs.brands.choices?.length || (refs.brands.nextPage !== null && !refs.brands.exactIds.includes(value.brandId ?? -1))) throw new Error('Güncel sözlükler gerekli: kategori ve tamamlanmış marka listesi veya seçilen marka için tam ad doğrulaması. Eşlemeyi eklemeden Inventory kaydı yapabilirsiniz.');
  if (!refs.categories.some(category => category.id === value.categoryId)) throw new Error('Trendyol için resmî sözlükten bir alt kategori seçin.');
  if (!refs.brands.choices.some(brand => brand.id === value.brandId)) throw new Error('Trendyol için resmî sözlükten bir marka seçin.');
  if (refs.schema === null || refs.schema.some(definition => !positive(definition.attribute.id)) || new Set(refs.schema.map(definition => definition.attribute.id)).size !== refs.schema.length) throw new Error('Seçili kategorinin güncel özellik sözlüğü gerekli.');
  const schema: CategoryAttribute[] = refs.schema;
  const desi = value.dimensionalWeight.trim(); let dimensionalWeight: number | undefined;
  if (desi) { if (!/^\d+(?:[.,]\d+)?$/.test(desi)) throw new Error('Desi sıfır veya pozitif bir sayı olmalı.'); dimensionalWeight = Number(desi.replace(',', '.')); if (!Number.isFinite(dimensionalWeight) || dimensionalWeight > 10000) throw new Error('Desi 0–10000 aralığında olmalı.'); }
  const mappings: Record<string, Mapping> = {};
  for (const variant of variants) {
    const raw = value.variants[variant.key];
    if (!raw || !productChannelIdentityMatches(raw.identity, variant)) throw new Error(`${variant.sku || 'Varyant'}: SKU, barkod, renk veya beden değişti. Bu varyantın kanal özelliklerini yeniden inceleyin.`);
    if (Object.keys(raw.attributes).some(id => !schema.some(definition => definition.attribute.id === Number(id)))) throw new Error(`${variant.sku || 'Varyant'}: Kategoriye ait olmayan eski özellikler var; bu varyantın özelliklerini yeniden inceleyin.`);
    if (Object.values(raw.attributes).some(attribute => attribute.mode === 'list' && attribute.values.length > 100)) throw new Error(`${variant.sku || 'Varyant'}: Bir kanal özelliği en fazla 100 seçili değer taşıyabilir.`);
    const values: Record<number, { id: number; name: string }[] | null> = {};
    for (const definition of schema) {
      const id = definition.attribute.id, draft = raw.attributes[id], selected = draft?.mode === 'list' && !!draft.values.length;
      const needsValues = !definition.allowCustom && definition.required || selected;
      const page = refs.valuePages[id];
      if (needsValues && (!page?.choices || page.nextPage !== null)) throw new Error(`${definition.attribute.name}: Değer sözlüğünün bütün sayfaları yüklenmeli.`);
      values[id] = page?.choices ?? null;
    }
    let attributes: ReturnType<typeof buildMappingAttributes>;
    try { attributes = buildMappingAttributes(schema, raw.attributes, values); } catch (failure) { throw new Error(`${variant.sku || 'Varyant'}: ${failure instanceof Error ? failure.message : 'Özellikleri tamamlayın.'}`); }
    if (attributes.length > 100) throw new Error('Bir varyant en fazla 100 kanal özelliği taşıyabilir.');
    mappings[variant.key] = { categoryId: value.categoryId, brandId: value.brandId, attributes, ...(dimensionalWeight === undefined ? {} : { dimensionalWeight }) };
  }
  return mappings;
}
