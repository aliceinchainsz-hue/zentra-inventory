import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMappingAttributes, categoryAttributes, categoryChoices, pagedChoices, type CategoryAttribute } from '../lib/taxonomy.ts';

const schema: CategoryAttribute[] = [
  { attribute: { id: 10, name: 'Beden' }, required: true, allowCustom: false, allowMultipleAttributeValues: false, varianter: true },
  { attribute: { id: 20, name: 'Materyal' }, required: false, allowCustom: false, allowMultipleAttributeValues: true },
  { attribute: { id: 30, name: 'Model açıklaması' }, required: true, allowCustom: true, allowMultipleAttributeValues: false },
];
test('Kategori seçimi yalnız yapraklara izin verir; yolu gösterir', () => {
  assert.deepEqual(categoryChoices({ categories: [{ id: 1, name: 'Giyim', subCategories: [{ id: 2, name: 'Gömlek', subCategories: [] }] }] }), [{ id: 2, name: 'Giyim › Gömlek' }]);
});
test('Zorunlu, tekli, çoklu ve serbest değerler sözlüğe göre oluşturulur', () => {
  const result = buildMappingAttributes(schema, { 10: { mode: 'list', values: [100], custom: '' }, 20: { mode: 'list', values: [200, 201], custom: '' }, 30: { mode: 'custom', values: [], custom: 'Keten dokusu' } }, { 10: [{ id: 100, name: 'S' }], 20: [{ id: 200, name: 'Keten' }, { id: 201, name: 'Pamuk' }], 30: null });
  assert.deepEqual(result, [{ attributeId: 10, attributeValueId: 100 }, { attributeId: 20, attributeValueIds: [200, 201] }, { attributeId: 30, customAttributeValue: 'Keten dokusu' }]);
  assert.throws(() => buildMappingAttributes(schema, {}, {}), /Beden zorunludur/);
  assert.throws(() => buildMappingAttributes(schema, { 10: { mode: 'custom', custom: 'XXL', values: [] } }, {}), /serbest değer/);
  assert.throws(() => buildMappingAttributes(schema, { 10: { mode: 'list', custom: '', values: [999] } }, { 10: [{ id: 100, name: 'S' }] }), /güncel sözlükte/);
});
test('Eksik şema kuralı sessizce atılmaz', () => {
  assert.equal(categoryAttributes({ categoryAttributes: [{ attribute: { id: 1, name: 'Beden' }, required: true }] }), null);
});
test('Değer sözlüğü sayfaları birleştirilir ve atlanan sayfa fark edilir', () => {
  const entry = (page: number) => ({ key: `values:1:10:${page}`, refreshedAt: '2026-10-01T00:00:00Z', payload: { content: [{ attributeValueId: page + 100, attributeValue: `Beden ${page}` }], page, size: 1, totalPages: 3 } });
  const incomplete = pagedChoices([entry(0), entry(2)], 'values:1:10', 'values');
  assert.equal(incomplete.nextPage, 1); assert.equal(incomplete.choices?.length, 1);
  const complete = pagedChoices([entry(2), entry(0), entry(1)], 'values:1:10', 'values');
  assert.equal(complete.nextPage, null); assert.equal(complete.choices?.length, 3);
});
