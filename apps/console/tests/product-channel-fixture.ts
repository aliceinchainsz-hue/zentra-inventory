import type { ProductChannelDraft, ProductChannelVariant } from '../lib/product-channel-fields.ts';
import { blankProductChannelDraft } from '../lib/product-channel-fields.ts';
import type { TaxonomyEntry } from '../lib/taxonomy.ts';
export const channelVariants: ProductChannelVariant[] = [
  { key: 'a1111111-1111-4111-8111-111111111111', sku: 'SYNTHETIC-RED-S', barcode: 'SYNTHETIC-001', color: 'Kırmızı', size: 'S', origin: 'TR' },
  { key: 'b2222222-2222-4222-8222-222222222222', sku: 'SYNTHETIC-BLUE-M', barcode: 'SYNTHETIC-002', color: 'Mavi', size: 'M', origin: 'TR' },
];
export function channelEntries(at = new Date().toISOString()): TaxonomyEntry[] {
  const entry = (key: string, payload: unknown) => ({ key, payload, refreshedAt: at });
  return [
    entry('categories', { categories: [{ id: 1, name: 'SENTETİK Giyim', subCategories: [{ id: 10, name: 'SENTETİK Elbise', subCategories: [] }, { id: 20, name: 'SENTETİK Aksesuar', subCategories: [] }] }] }),
    entry('brands:0', { brands: [{ id: 200, name: 'SENTETİK Marka' }], size: 1000 }),
    entry('attributes:10', { categoryAttributes: [
      { attribute: { id: 11, name: 'Beden' }, required: true, allowCustom: false, allowMultipleAttributeValues: false, varianter: true },
      { attribute: { id: 12, name: 'Renk' }, required: true, allowCustom: false, allowMultipleAttributeValues: false, slicer: true },
      { attribute: { id: 13, name: 'Materyal' }, required: false, allowCustom: false, allowMultipleAttributeValues: true },
      { attribute: { id: 14, name: 'Açıklama özelliği' }, required: false, allowCustom: true, allowMultipleAttributeValues: false },
    ] }),
    entry('attributes:20', { categoryAttributes: [] }),
    entry('values:10:11:0', { content: [{ attributeValueId: 111, attributeValue: 'S' }, { attributeValueId: 112, attributeValue: 'M' }], totalPages: 1, size: 1000 }),
    entry('values:10:12:0', { content: [{ attributeValueId: 121, attributeValue: 'Kırmızı' }, { attributeValueId: 122, attributeValue: 'Mavi' }], totalPages: 1, size: 1000 }),
    entry('values:10:13:0', { content: [{ attributeValueId: 131, attributeValue: 'Pamuk' }, { attributeValueId: 132, attributeValue: 'İpek' }], totalPages: 1, size: 1000 }),
  ];
}
export function filledChannelDraft(): ProductChannelDraft {
  const draft = blankProductChannelDraft(channelVariants); draft.include = true; draft.categoryId = 10; draft.brandId = 200;
  for (const [index, variant] of channelVariants.entries()) draft.variants[variant.key].attributes = { 11: { mode: 'list', values: [111 + index], custom: '' }, 12: { mode: 'list', values: [121 + index], custom: '' } };
  return draft;
}
