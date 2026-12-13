/** A content job carries only the mutable fields explicitly changed/reviewed.
 * Product identity/taxonomy and untouched images are never inferred as updates. */
export const CONTENT_FIELDS = ['title', 'description', 'images'] as const;
export type ContentField = typeof CONTENT_FIELDS[number];
type Product = { name: unknown; description: unknown; images: unknown; trendyol_override?: unknown };
function effective(product: Product): Record<ContentField, unknown> {
 const override = product.trendyol_override && typeof product.trendyol_override === 'object' && !Array.isArray(product.trendyol_override) ? product.trendyol_override as Record<string, unknown> : {};
 return {title: override.title ?? product.name, description: override.description ?? product.description, images: override.images ?? product.images};
}
export function changedContentFields(before: Product, after: Product): ContentField[] {
 const a=effective(before),b=effective(after);
 return CONTENT_FIELDS.filter(field=>JSON.stringify(a[field])!==JSON.stringify(b[field]));
}
export function pendingContentFields(value: unknown): ContentField[] {
 if(!Array.isArray(value)||value.some(field=>!CONTENT_FIELDS.includes(field))||new Set(value).size!==value.length)throw new Error('Invalid reviewed content fields');
 return CONTENT_FIELDS.filter(field=>value.includes(field));
}
export function mergeContentFields(before: unknown, added: ContentField[]): ContentField[] {
 const existing=pendingContentFields(before);
 return CONTENT_FIELDS.filter(field=>existing.includes(field)||added.includes(field));
}
