import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { Db, canonicalUuid, hash, type Tx } from './db.js';
import {managedCatalogFilter} from './managed-channel-policy.js';

type Sort = 'featured' | 'price-asc' | 'price-desc' | 'name-asc' | 'name-desc';
type VariantFact = { id: string; options: Record<string, string>; priceCents: number; available: number; version: number; inventoryVersion: number | null; suspended: boolean | null };
type ProductFact = { id: string; name: string; brand: string; category: string; modelCode: string; createdAt: string; version: number; variants: VariantFact[] };
export type PublicVariant = { id: string; sku: string; barcode: string; options: Record<string, string>; priceCents: number; listPriceCents: number; vatRate: number; origin: string; available: number };
export type PublicProduct = { id: string; name: string; description: string; brand: string; category: string; modelCode: string; images: string[]; status: 'active'; websitePublished: true; variants: PublicVariant[] };
export type DiscoveryPage = { items: PublicProduct[]; total: number; facets: { categories: string[]; sizes: string[]; colors: string[] }; nextCursor: string | null; revision: string };
type Filters = { q: string; category: string; size: string; color: string; inStock: boolean; sort: Sort };

const unsafeText = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u;
const inputText = (length: number) => z.string().max(length).refine(value => !unsafeText.test(value));
const discoveryInput = z.object({
  q: inputText(200).optional(), category: inputText(200).optional(), size: inputText(100).optional(), color: inputText(100).optional(),
  inStock: z.enum(['0', '1']).optional(), sort: z.enum(['featured', 'price-asc', 'price-desc', 'name-asc', 'name-desc']).optional(),
  limit: z.string().regex(/^[1-9][0-9]{0,2}$/).refine(value => Number(value) <= 100).optional(),
  cursor: z.string().min(1).max(1024).optional(),
}).strict();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const cursorInput = z.object({ v: z.literal(1), resource: z.literal('store-discovery'), scope: digest, revision: digest, lastId: z.string().uuid() }).strict();
type Cursor = z.infer<typeof cursorInput>;
const collator = new Intl.Collator('tr-TR', { sensitivity: 'base', numeric: true });
const normalized = (value: string) => value.normalize('NFC');
const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

// Preserve Object.entries(JSONB options) alias precedence from the existing
// public DTO. In particular an empty first alias never falls back to another.
function optionValue(variant: VariantFact, option: 'size' | 'color') {
  const aliases = option === 'size' ? ['size', 'beden'] : ['color', 'renk'];
  return Object.entries(variant.options).find(([key]) => aliases.includes(key.toLocaleLowerCase('tr-TR')))?.[1];
}
function matchingVariants(product: ProductFact, filters: Filters) {
  return product.variants.filter(variant => (!filters.size || normalized(optionValue(variant, 'size') || '') === filters.size)
    && (!filters.color || normalized(optionValue(variant, 'color') || '') === filters.color) && (!filters.inStock || variant.available > 0));
}
function featuredOrder(a: ProductFact, b: ProductFact) {
  // UTC fixed-width strings preserve PostgreSQL microseconds that Date loses.
  return compareText(b.createdAt, a.createdAt) || compareText(b.id, a.id);
}
function decodeCursor(raw: string, scope: string): Cursor {
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(raw)) throw new Error();
    const bytes = Buffer.from(raw, 'base64url');
    if (bytes.toString('base64url') !== raw) throw new Error();
    const cursor = cursorInput.parse(JSON.parse(bytes.toString('utf8')));
    if (cursor.scope !== scope || cursor.lastId !== canonicalUuid(cursor.lastId)) throw new Error();
    return cursor;
  } catch { throw new BadRequestException('Katalog sayfa bilgisi geçersiz; filtreleri yeniden açın.'); }
}

// This scans only published discovery facts, not full descriptions/images or
// private balance columns. O(published variants) is a deliberate current-scale
// tradeoff for exact NFC/Turkish numeric collation without assuming a DB ICU
// extension. Count, facets, revision and the bounded DTO page share one snapshot.
const factsQuery = `SELECT p.id,COALESCE(p.website_override->>'title',p.name) AS name,p.brand,p.category,p.model_code AS "modelCode",p.version,
 to_char(p.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt",
 COALESCE(jsonb_agg(jsonb_build_object('id',v.id,'options',v.options,'priceCents',v.price_cents,'version',v.version,
 'inventoryVersion',b.version,'suspended',b.suspended,
 'available',CASE WHEN b.suspended THEN 0 ELSE greatest(0,b.balance-b.reserved-b.safety-b.allocated) END)
 ORDER BY v.id) FILTER(WHERE v.id IS NOT NULL),'[]') AS variants
 FROM products p LEFT JOIN variants v ON v.product_id=p.id LEFT JOIN inventory_balances b ON b.variant_id=v.id
 WHERE p.website_published=true AND p.status='active' /*MANAGED_SCOPE*/ GROUP BY p.id ORDER BY p.id`;

// A SQL allowlist is also the external projection: session/user/order/channel
// fields, raw inventory components and internal versions never enter the DTO.
const publicProjection = `SELECT p.id,COALESCE(p.website_override->>'title',p.name) AS name,COALESCE(p.website_override->>'description',p.description) AS description,p.brand,p.category,p.model_code AS "modelCode",COALESCE(p.website_override->'images',p.images) AS images,p.status,
 p.website_published AS "websitePublished",COALESCE(jsonb_agg(jsonb_build_object(
 'id',v.id,'sku',v.sku,'barcode',v.barcode,'options',v.options,'priceCents',v.price_cents,
 'listPriceCents',v.list_price_cents,'vatRate',v.vat_rate,'origin',v.origin,
 'available',CASE WHEN b.suspended THEN 0 ELSE greatest(0,b.balance-b.reserved-b.safety-b.allocated) END)
 ORDER BY v.sku,v.id) FILTER(WHERE v.id IS NOT NULL),'[]') AS variants
 FROM products p LEFT JOIN variants v ON v.product_id=p.id LEFT JOIN inventory_balances b ON b.variant_id=v.id
 WHERE p.website_published=true AND p.status='active' /*MANAGED_SCOPE*/`;

@Injectable()
export class PublicDiscoveryService {
  constructor(@Inject(Db) private readonly db: Db) {}
  private read<T>(run: (client: Tx) => Promise<T>) {
    return this.db.tx(async client => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      return run(client);
    });
  }
  async discover(raw: unknown): Promise<DiscoveryPage> {
    const parsed = discoveryInput.safeParse(raw);
    if (!parsed.success) throw new BadRequestException('Katalog filtreleri veya sayfa sınırı geçersiz.');
    const input = parsed.data;
    const filters: Filters = { q: normalized(input.q ?? '').trim().toLocaleLowerCase('tr-TR'), category: normalized(input.category ?? ''),
      size: normalized(input.size ?? ''), color: normalized(input.color ?? ''), inStock: input.inStock === '1', sort: input.sort ?? 'featured' };
    const scope = hash(JSON.stringify(filters)), cursor = input.cursor ? decodeCursor(input.cursor, scope) : null;
    const limit = Number(input.limit ?? 24);
    return this.read(async client => {
      const facts = (await client.query(factsQuery.replace('/*MANAGED_SCOPE*/',managedCatalogFilter()))).rows as ProductFact[];
      const revision = hash(JSON.stringify(['store-discovery-v1', facts]));
      if (cursor && cursor.revision !== revision) throw new ConflictException({ message: 'Katalog değişti. Ürün listesini ilk sayfadan yenileyin.', code: 'CATALOG_CHANGED' });
      const unique = (values: Array<string | undefined>) => [...new Set(values.filter((value): value is string => !!value))].sort((a, b) => collator.compare(a, b) || compareText(a, b));
      const facets = { categories: unique(facts.map(product => product.category)), sizes: unique(facts.flatMap(product => product.variants.map(variant => optionValue(variant, 'size')))),
        colors: unique(facts.flatMap(product => product.variants.map(variant => optionValue(variant, 'color')))) };
      const matches = facts.flatMap(product => {
        if (filters.category && normalized(product.category) !== filters.category) return [];
        if (!normalized(`${product.name} ${product.brand} ${product.category} ${product.modelCode}`).toLocaleLowerCase('tr-TR').includes(filters.q)) return [];
        const variants = matchingVariants(product, filters);
        if (!variants.length) return [];
        const prices = variants.map(variant => variant.priceCents).filter(price => Number.isSafeInteger(price) && price >= 0);
        return [{ product, price: prices.length ? Math.min(...prices) : null }];
      });
      matches.sort((a, b) => {
        let primary = 0;
        if (filters.sort === 'name-asc' || filters.sort === 'name-desc') primary = collator.compare(a.product.name, b.product.name) * (filters.sort === 'name-desc' ? -1 : 1);
        if (filters.sort === 'price-asc' || filters.sort === 'price-desc') primary = a.price === null || b.price === null
          ? a.price === b.price ? 0 : a.price === null ? 1 : -1 : (a.price - b.price) * (filters.sort === 'price-desc' ? -1 : 1);
        return primary || featuredOrder(a.product, b.product);
      });
      const anchor = cursor ? matches.findIndex(match => match.product.id === cursor.lastId) : -1;
      if (cursor && anchor < 0) throw new BadRequestException('Katalog sayfa başlangıcı geçersiz.');
      const page = matches.slice(anchor + 1, anchor + 1 + limit), ids = page.map(match => match.product.id);
      const rows = ids.length ? (await client.query(`${publicProjection.replace('/*MANAGED_SCOPE*/',managedCatalogFilter())} AND p.id=ANY($1::uuid[]) GROUP BY p.id`, [ids])).rows as PublicProduct[] : [];
      const products = new Map(rows.map(product => [product.id, product]));
      const items = ids.map(id => products.get(id)!);
      const nextCursor = anchor + 1 + page.length < matches.length ? Buffer.from(JSON.stringify({ v: 1, resource: 'store-discovery', scope, revision, lastId: ids[ids.length - 1] } satisfies Cursor)).toString('base64url') : null;
      return { items, total: matches.length, facets, nextCursor, revision };
    });
  }
  async detail(rawId: string): Promise<{ item: PublicProduct }> {
    const parsed = z.string().uuid().safeParse(rawId);
    if (!parsed.success) throw new BadRequestException('Ürün kimliği geçersiz.');
    return this.read(async client => {
      const result = await client.query(`${publicProjection.replace('/*MANAGED_SCOPE*/',managedCatalogFilter())} AND p.id=$1 GROUP BY p.id`, [canonicalUuid(parsed.data)]);
      if (!result.rowCount) throw new NotFoundException('Ürün bulunamadı.');
      return { item: result.rows[0] as PublicProduct };
    });
  }
  async cartProducts(raw: unknown): Promise<{ items: PublicProduct[] }> {
    const parsed = z.object({ variantIds: z.string().min(1).max(30 * 37) }).strict().safeParse(raw);
    if (!parsed.success) throw new BadRequestException('Sepet ürün kimlikleri geçersiz.');
    const parts = parsed.data.variantIds.split(',');
    if (parts.length > 30 || parts.some(value => !z.string().uuid().safeParse(value).success)) throw new BadRequestException('Sepet en fazla 30 geçerli varyant kimliği içerebilir.');
    const ids = [...new Set(parts.map(canonicalUuid))];
    return this.read(async client => ({ items: (await client.query(`${publicProjection.replace('/*MANAGED_SCOPE*/',managedCatalogFilter())}
      AND EXISTS(SELECT 1 FROM variants selected WHERE selected.product_id=p.id AND selected.id=ANY($1::uuid[])) GROUP BY p.id ORDER BY p.id`, [ids])).rows as PublicProduct[] }));
  }
}
