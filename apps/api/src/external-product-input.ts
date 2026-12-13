import { z } from 'zod';

const externalId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const revision=z.number().int().min(0).max(8640000000000000).nullish();
const opaque = z.string().min(1).max(100);
const attribute = z.object({ attributeId: externalId, attributeValue: z.string().max(100).nullish() });
const money = z.number().finite().nonnegative().max(1_000_000).refine(value => Math.abs(value * 100 - Math.round(value * 100)) < 0.00001);
const supplier = z.union([externalId, z.string().regex(/^[1-9][0-9]{0,18}$/)]);
const variant = z.object({
  variantId: externalId, supplierId: supplier,
  sellerModifiedDate:revision,
  barcode: z.string().min(1).max(40).regex(/^[\p{L}\p{N}._-]+$/u),
  stockCode: opaque.nullish(), attributes: z.array(attribute).max(500).default([]),
  stock: z.object({ quantity: z.number().int().min(0).max(1_000_000).nullish() }).nullish(),
  price: z.object({ salePrice: money.nullish(), listPrice: money.nullish(), priceSeenByCustomer: money.nullish() }).nullish(),
  origin: z.string().regex(/^[A-Z]{2}$/).nullish(), vatRate: z.union([z.literal(0),z.literal(1),z.literal(10),z.literal(20)]).nullish(),
});
const content = z.object({
  contentId: externalId, productMainId: z.string().min(1).max(40).nullish(),
  lastModifiedDate:revision,
  title: z.string().max(100).nullish(), description: z.string().max(30000).nullish(),
  brand: z.object({ id: externalId, name: z.string().max(100).nullish() }).nullish(),
  category: z.object({ id: externalId, name: z.string().max(200).nullish() }).nullish(),
  attributes: z.array(attribute).max(500).default([]), variants: z.array(variant).min(1).max(200),
});
const dimensions = z.object({ categoryId: externalId, colorAttributeId: externalId, sizeAttributeId: externalId }).strict()
  .refine(value => value.colorAttributeId !== value.sizeAttributeId);
export type CategoryDimensions = z.infer<typeof dimensions>;

function valueFor(attributes: z.infer<typeof attribute>[], id: number | undefined): string | null {
  if (!id) return null;
  const matches = attributes.filter(item => item.attributeId === id);
  return matches.length === 1 && matches[0]!.attributeValue?.trim() ? matches[0]!.attributeValue! : null;
}
const cents = (value: number | null | undefined) => value == null ? null : Math.round(value * 100);

/** Approved V2 content is grouped: color belongs to content, size to variant.
 * Category roles come only from explicitly verified taxonomy; names are not guessed.
 * No raw provider metadata, user email, customer data or credentials are retained.
 */
export function approvedDrafts(raw: unknown, sellerId: string, rules: CategoryDimensions[] = []) {
  const page = z.object({ content: z.array(content).max(100) }).parse(raw);
  const mapping = new Map<number, CategoryDimensions>();
  for (const rawRule of rules) {
    const rule = dimensions.parse(rawRule);
    if (mapping.has(rule.categoryId)) throw new Error('EXTERNAL_CATEGORY_RULE_CONFLICT');
    mapping.set(rule.categoryId,rule);
  }
  const result = page.content.flatMap(item => {
    const rule = item.category ? mapping.get(item.category.id) : undefined;
    return item.variants.map(v => {
      if (String(v.supplierId) !== sellerId) throw new Error('EXTERNAL_SELLER_MISMATCH');
      return {
        contentId: String(item.contentId), variantId: String(v.variantId), barcode: v.barcode,
        contentModifiedAt:item.lastModifiedDate??null,variantModifiedAt:v.sellerModifiedDate??null,
        modelCode: item.productMainId ?? null, stockCode: v.stockCode ?? null,
        title: item.title ?? null, description: item.description ?? null,
        brand: item.brand ? {id:item.brand.id,name:item.brand.name ?? null} : null,
        category: item.category ? {id:item.category.id,name:item.category.name ?? null} : null,
        color: valueFor(item.attributes,rule?.colorAttributeId), size: valueFor(v.attributes,rule?.sizeAttributeId),
        channelQuantity: v.stock?.quantity ?? null,
        salePriceCents: cents(v.price?.salePrice), listPriceCents: cents(v.price?.listPrice), customerPriceCents: cents(v.price?.priceSeenByCustomer),
        origin: v.origin ?? null, vatRate: v.vatRate ?? null,
      };
    });
  });
  if (result.length > 5000) throw new Error('EXTERNAL_PAGE_OPERATION_LIMIT');
  return result;
}
export type ExternalObservation = ReturnType<typeof approvedDrafts>[number];
