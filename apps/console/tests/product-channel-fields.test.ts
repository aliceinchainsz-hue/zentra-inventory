import test from 'node:test';
import assert from 'node:assert/strict';
import { blankProductChannelDraft, buildProductChannelMappings, productChannelValidationKey, readProductChannelTaxonomy, resetProductChannelVariant, validProductChannelDraft } from '../lib/product-channel-fields.ts';
import { channelEntries, channelVariants, filledChannelDraft } from './product-channel-fixture.ts';

test('optional channel fields never block Inventory/website-only save when not included', () => {
  assert.deepEqual(buildProductChannelMappings(null, [], channelVariants), {}); assert.deepEqual(buildProductChannelMappings(blankProductChannelDraft(channelVariants), [], channelVariants), {});
  const included = filledChannelDraft(); assert.throws(() => buildProductChannelMappings(included, [], channelVariants), /sözlük/);
});
test('only normalized account-scoped taxonomy DTOs are accepted; private prefixes are not guessed', () => {
  const entries = channelEntries(); assert.deepEqual(readProductChannelTaxonomy({ items: entries }), entries);
  assert.throws(() => readProductChannelTaxonomy({ items: [{ cache_key: 'trendyol:stage:private-seller:categories', payload: {}, refreshed_at: new Date().toISOString() }] }));
  assert.throws(() => readProductChannelTaxonomy({ items: [...entries, entries[0]] }));
});
test('current dictionary choices produce distinct per-variant attributes without inferring color/size IDs', () => {
  const mappings = buildProductChannelMappings(filledChannelDraft(), channelEntries(), channelVariants);
  assert.deepEqual(mappings[channelVariants[0].key], { categoryId: 10, brandId: 200, attributes: [{ attributeId: 11, attributeValueId: 111 }, { attributeId: 12, attributeValueId: 121 }] });
  assert.deepEqual(mappings[channelVariants[1].key].attributes, [{ attributeId: 11, attributeValueId: 112 }, { attributeId: 12, attributeValueId: 122 }]);
  const blank = blankProductChannelDraft(channelVariants); blank.include = true; blank.categoryId = 10; blank.brandId = 200; assert.throws(() => buildProductChannelMappings(blank, channelEntries(), channelVariants), /Beden zorunludur/);
});
test('SKU/barcode/color/size/origin changes invalidate only the corresponding stored identity', () => {
  for (const field of ['sku', 'barcode', 'color', 'size', 'origin'] as const) { const variants = channelVariants.map(variant => ({ ...variant })); variants[1][field] = field === 'origin' ? 'GB' : 'Changed'; assert.throws(() => buildProductChannelMappings(filledChannelDraft(), channelEntries(), variants), /değişti/); }
});
test('explicit variant reset preserves the other row and does not mutate the old draft', () => {
  const original = filledChannelDraft(), old = JSON.stringify(original), reset = resetProductChannelVariant(original, { ...channelVariants[1], color: 'Yeni renk' });
  assert.deepEqual(reset.variants[channelVariants[0].key], original.variants[channelVariants[0].key]); assert.deepEqual(reset.variants[channelVariants[1].key].attributes, {}); assert.equal(JSON.stringify(original), old);
});
test('leaf category and selected brand must exist; category changes cannot reuse foreign attributes', () => {
  for (const patch of [{ categoryId: 1 }, { categoryId: 999 }, { brandId: 999 }]) assert.throws(() => buildProductChannelMappings({ ...filledChannelDraft(), ...patch }, channelEntries(), channelVariants));
  assert.throws(() => buildProductChannelMappings({ ...filledChannelDraft(), categoryId: 20 }, channelEntries(), channelVariants), /Kategoriye ait olmayan/);
});
test('stale or incomplete required references cannot be called ready', () => {
  assert.throws(() => buildProductChannelMappings(filledChannelDraft(), channelEntries(new Date(Date.now() - 8 * 86400000).toISOString()), channelVariants), /sözlük/);
  const missing = channelEntries().filter(entry => entry.key !== 'attributes:10'); assert.throws(() => buildProductChannelMappings(filledChannelDraft(), missing, channelVariants), /özellik sözlüğü/);
  const partial = channelEntries(); const page = partial.find(entry => entry.key === 'values:10:11:0')!; (page.payload as { totalPages: number }).totalPages = 2; assert.throws(() => buildProductChannelMappings(filledChannelDraft(), partial, channelVariants), /bütün sayfaları/);
  const brands = channelEntries(); (brands.find(entry => entry.key === 'brands:0')!.payload as { size: number }).size = 1; assert.throws(() => buildProductChannelMappings(filledChannelDraft(), brands, channelVariants), /tamamlanmış/);
});
test('enum IDs must exist and optional multi/custom values obey the official schema', () => {
  const draft = filledChannelDraft(), row = draft.variants[channelVariants[0].key]; row.attributes[13] = { mode: 'list', values: [131, 132], custom: '' }; row.attributes[14] = { mode: 'custom', values: [], custom: '  Sentetik doku  ' };
  const mapping = buildProductChannelMappings(draft, channelEntries(), channelVariants)[channelVariants[0].key]; assert.deepEqual(mapping.attributes?.slice(2), [{ attributeId: 13, attributeValueIds: [131, 132] }, { attributeId: 14, customAttributeValue: 'Sentetik doku' }]);
  row.attributes[11].values = [999]; assert.throws(() => buildProductChannelMappings(draft, channelEntries(), channelVariants), /sözlükte/);
});
test('unknown/duplicate raw attributes and invented IDs cannot be persisted as valid draft', () => {
  const draft = filledChannelDraft(); draft.variants[channelVariants[0].key].attributes[11].values = [111, 111]; assert.equal(validProductChannelDraft(draft), false);
  const extra = filledChannelDraft(); extra.variants[channelVariants[0].key].attributes[999] = { mode: 'custom', values: [], custom: 'unknown' }; assert.throws(() => buildProductChannelMappings(extra, channelEntries(), channelVariants), /Kategoriye ait olmayan/);
  assert.equal(validProductChannelDraft({ ...filledChannelDraft(), dictionary: channelEntries() }), false);
});
test('optional desi is never fabricated and only an explicit finite nonnegative value is included', () => {
  const draft = filledChannelDraft(); assert.equal(Object.hasOwn(buildProductChannelMappings(draft, channelEntries(), channelVariants)[channelVariants[0].key], 'dimensionalWeight'), false);
  draft.dimensionalWeight = '2,5'; assert.equal(buildProductChannelMappings(draft, channelEntries(), channelVariants)[channelVariants[0].key].dimensionalWeight, 2.5);
  for (const value of ['-1', 'Infinity', '1e3', '10000.1']) assert.throws(() => buildProductChannelMappings({ ...draft, dimensionalWeight: value }, channelEntries(), channelVariants));
});
test('bad cached IDs are rejected instead of becoming selectable/fake ready values', () => {
  const entries = channelEntries(), schema = entries.find(entry => entry.key === 'attributes:10')!; (schema.payload as { categoryAttributes: { attribute: { id: number } }[] }).categoryAttributes[0].attribute.id = 0;
  assert.throws(() => buildProductChannelMappings(filledChannelDraft(), entries, channelVariants), /özellik sözlüğü/);
});
test('transient validation cannot authorize a changed raw draft or current variant identity', () => {
  const draft = filledChannelDraft(), key = productChannelValidationKey(draft, channelVariants);
  assert.notEqual(key, productChannelValidationKey({ ...draft, brandId: 999 }, channelVariants));
  assert.notEqual(key, productChannelValidationKey(draft, channelVariants.map((variant, index) => index ? { ...variant, color: 'Başka renk' } : variant)));
  assert.equal(key, productChannelValidationKey(draft, channelVariants.map(variant => ({ ...variant }))));
});

test('large multi-selection remains recoverable raw input but cannot exceed the create DTO limit', () => {
  const draft = filledChannelDraft(); draft.variants[channelVariants[0].key].attributes[13] = { mode: 'list', values: Array.from({ length: 101 }, (_, index) => 1000 + index), custom: '' };
  assert.equal(validProductChannelDraft(draft), true); assert.throws(() => buildProductChannelMappings(draft, channelEntries(), channelVariants), /en fazla 100/);
});
