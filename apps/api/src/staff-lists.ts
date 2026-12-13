import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { Db, canonicalUuid, hash, type Tx } from './db.js';
import type { Actor } from './auth.js';
import { productDto, productQuery } from './catalog.js';
import { available } from './inventory.js';
import {PublicSiteStatusService} from './public-site-status.js';

type Resource = 'products' | 'orders' | 'movements' | 'audit' | 'issues' | 'stock' | 'orders-review';
type StockState = 'all' | 'unavailable' | 'suspended' | 'deficit';
type Position = { id: string; createdAt: string };
type StockAttention = { unavailable: boolean; suspended: boolean; deficit: boolean };
type Fact = Position & { searchValues?: string[]; stock?: StockAttention; orderStatus?: string };
export type StockSummary = { variants: number; unavailable: number; suspended: number; deficit: number };
export type OrderReviewSummary = { sales: number; statuses: Array<{ status: string; count: number }> };
export type StockItem = Position & {
  productId: string; productName: string; productStatus: 'draft' | 'active' | 'archived';
  sku: string; barcode: string; options: Record<string, string>;
  balance: number; reserved: number; safety: number; allocated: number; suspended: boolean;
  available: number; capacityGap: number;
};
export type StaffPage<T, Summary = StockSummary> = { items: T[]; total: number; pageCursor: string; nextCursor: string | null; asOf: string; summary?: Summary };

// Keep the six PostgreSQL fractional digits. Date/JSON's millisecond conversion loses ties.
const timestamp = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/).refine(value => {
  const date = new Date(value);
  return Number(value.slice(0, 4)) > 0 && Number.isFinite(date.getTime()) && date.toISOString() === `${value.slice(0, 23)}Z`;
});
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const cursorSchema = z.object({
  v: z.literal(1), resource: z.enum(['products', 'orders', 'movements', 'audit', 'issues', 'stock', 'orders-review']),
  scope: digest, asOf: timestamp, revision: digest,
  after: z.object({ id: z.string().uuid().refine(value => value === canonicalUuid(value)), createdAt: timestamp }).strict().nullable(),
}).strict();
type Cursor = z.infer<typeof cursorSchema>;
const common = {
  limit: z.string().regex(/^[1-9][0-9]{0,2}$/).transform(Number).refine(value => value <= 100).default(100),
  cursor: z.string().min(1).max(1024).optional(),
};
// Existing ledger writer codes; unknown historical kinds remain visible without a kind filter.
const movementKinds = ['opening', 'adjustment', 'allocation_hold', 'receipt_in', 'web_reserve', 'web_release', 'web_expire', 'website_sale', 'trendyol_sale','manual_sale','stocktake','damage','loss','sample','return_inspected'] as const;
const movementBoundary = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/).refine(value => {
  const date = new Date(value);
  return Number(value.slice(0, 4)) > 0 && Number.isFinite(date.getTime()) && date.toISOString() === value;
});
const querySchemas = {
  products: z.object({ ...common, search: z.string().max(200).default(''),color:z.string().max(100).optional(),size:z.string().max(100).optional(),stock:z.enum(['all','zero','critical','available']).optional(),channel:z.enum(['all','inventory','website','trendyol','both']).optional(),missing:z.enum(['all','photo','price','barcode','required']).optional(),archived:z.enum(['all','active','archived']).optional() }).strict(),
  orders: z.object({ ...common, search: z.string().max(200).default('') }).strict(),
  'orders-review': z.object({ ...common, search: z.string().max(200).default(''), status: z.string().max(200).optional() }).strict(),
  stock: z.object({ ...common, search: z.string().max(200).default(''), state: z.enum(['all', 'unavailable', 'suspended', 'deficit']).default('all') }).strict(),
  movements: z.object({ ...common, variantId: z.string().uuid().transform(canonicalUuid).optional(), from: movementBoundary.optional(), until: movementBoundary.optional(), kind: z.enum(movementKinds).optional() }).strict().refine(query => !query.from || !query.until || query.until >= query.from, { message: 'Bitiş başlangıçtan önce olamaz.', path: ['until'] }),
  audit: z.object(common).strict(), issues: z.object(common).strict(),
};
type Query = { limit: number; cursor?: string; search?: string; variantId?: string; state?: StockState; status?: string; from?: string; until?: string; kind?: typeof movementKinds[number];color?:string;size?:string;stock?:'all'|'zero'|'critical'|'available';channel?:'all'|'inventory'|'website'|'trendyol'|'both';missing?:'all'|'photo'|'price'|'barcode'|'required';archived?:'all'|'active'|'archived' };
const timeSql = (column: string) => `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const invalidCursor = () => new BadRequestException('Liste sayfası geçersiz. Listeyi yenileyin.');
const changedList = () => new ConflictException({ message: 'Liste eşleşmeleri değişti. Güncel kayıtlar için listeyi yenileyin.', code: 'STAFF_LIST_CHANGED' });

function scope(resource: Resource, query: Query, actor: Actor, asOf: string) {
  // Preserve the original digest for an unfiltered movement cursor.
  const movementFilters = resource === 'movements' && (query.from !== undefined || query.until !== undefined || query.kind !== undefined)
    ? { movementFilters: { from: query.from ?? null, until: query.until ?? null, kind: query.kind ?? null } } : {};
  const productFilters=resource==='products'&&['color','size','stock','channel','missing','archived'].some(key=>query[key as keyof Query]!==undefined)?{productFilters:{color:query.color??'',size:query.size??'',stock:query.stock??'all',channel:query.channel??'all',missing:query.missing??'all',archived:query.archived??'all'}}:{};
  return hash(JSON.stringify({ resource, actorId: canonicalUuid(actor.id), role: actor.role, limit: query.limit, search: query.search ?? null, variantId: query.variantId ?? null, asOf, ...(resource === 'stock' ? { state: query.state } : {}), ...(resource === 'orders-review' ? { status: query.status ?? null } : {}), ...movementFilters,...productFilters }));
}
function decodeCursor(encoded: string, resource: Resource, query: Query, actor: Actor): Cursor {
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw invalidCursor();
  try {
    const bytes = Buffer.from(encoded, 'base64url');
    if (bytes.toString('base64url') !== encoded) throw invalidCursor();
    const value = cursorSchema.parse(JSON.parse(bytes.toString('utf8')));
    if (value.resource !== resource || value.scope !== scope(resource, query, actor, value.asOf) || (value.after && value.after.createdAt > value.asOf)) throw invalidCursor();
    return value;
  } catch { throw invalidCursor(); }
}
function matches(fact: Fact, search: string) {
  const needle = search.toLocaleLowerCase('tr');
  // These are literal substrings, including %, _, whitespace and opaque SKU/barcode values.
  return !search || (fact.searchValues ?? []).some(value => value.toLocaleLowerCase('tr').includes(needle));
}

const stockUnavailable = () => new ConflictException('Stok listesi için varyant stok bilgileri eksik veya geçersiz.');
function stockBalance(row: Record<string, unknown>) {
  if (typeof row.id !== 'string' || row.stockId !== row.id || typeof row.suspended !== 'boolean'
    || !Number.isInteger(row.balance) || Number(row.balance) < -2147483648 || Number(row.balance) > 2147483647
    || ['reserved', 'safety', 'allocated'].some(key => !Number.isInteger(row[key]) || Number(row[key]) < 0 || Number(row[key]) > 2147483647)) throw stockUnavailable();
  return { balance: row.balance as number, reserved: row.reserved as number, safety: row.safety as number, allocated: row.allocated as number, suspended: row.suspended };
}
function stockAttention(row: Record<string, unknown>): StockAttention {
  const balance = stockBalance(row);
  // JS integer arithmetic avoids PostgreSQL int32 overflow for valid large balances.
  return { unavailable: available(balance) === 0, suspended: balance.suspended, deficit: balance.balance - balance.reserved - balance.safety - balance.allocated < 0 };
}
function stockSummary(facts: Fact[]): StockSummary {
  return facts.reduce((summary, fact) => {
    if (!fact.stock) throw stockUnavailable();
    summary.variants++;
    for (const state of ['unavailable', 'suspended', 'deficit'] as const) if (fact.stock[state]) summary[state]++;
    return summary;
  }, { variants: 0, unavailable: 0, suspended: 0, deficit: 0 });
}
function orderReviewSummary(facts: Fact[]): OrderReviewSummary {
  const counts = new Map<string, number>();
  for (const fact of facts) {
    if (typeof fact.orderStatus !== 'string') throw new ConflictException('Satış listesi için kaydedilmiş durum bilgisi doğrulanamadı.');
    counts.set(fact.orderStatus, (counts.get(fact.orderStatus) ?? 0) + 1);
  }
  // Raw status strings remain distinct, including blank/prototype-looking/unknown codes.
  const statuses = [...counts].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([status, count]) => ({ status, count }));
  return { sales: facts.length, statuses };
}
function stockItem(row: Record<string, unknown>): StockItem {
  const balance = stockBalance(row);
  if (!z.string().uuid().safeParse(row.id).success || !z.string().uuid().safeParse(row.productId).success
    || typeof row.productName !== 'string' || !['draft', 'active', 'archived'].includes(String(row.productStatus))
    || typeof row.sku !== 'string' || typeof row.barcode !== 'string' || !timestamp.safeParse(row.createdAt).success
    || !z.record(z.string(), z.string()).safeParse(row.options).success) throw stockUnavailable();
  return { id: row.id as string, productId: row.productId as string, productName: row.productName, productStatus: row.productStatus as StockItem['productStatus'],
    sku: row.sku, barcode: row.barcode, options: row.options as Record<string, string>, ...balance,
    available: available(balance), capacityGap: Math.max(0, balance.reserved + balance.safety + balance.allocated - balance.balance), createdAt: row.createdAt as string };
}

@Injectable()
export class StaffListsService {
  constructor(@Inject(Db) private readonly db: Db) {}
  products(raw: unknown, actor: Actor) { return this.read('products', raw, actor); }
  orders(raw: unknown, actor: Actor) { return this.read('orders', raw, actor); }
  orderReview(raw: unknown, actor: Actor) { return this.read('orders-review', raw, actor); }
  movements(raw: unknown, actor: Actor) { return this.read('movements', raw, actor); }
  audit(raw: unknown, actor: Actor) { return this.read('audit', raw, actor); }
  issues(raw: unknown, actor: Actor) { return this.read('issues', raw, actor); }
  stock(raw: unknown, actor: Actor) { return this.read('stock', raw, actor); }

  private read(resource: 'orders-review', raw: unknown, actor: Actor): Promise<StaffPage<Record<string, unknown>, OrderReviewSummary>>;
  private read(resource: Exclude<Resource, 'orders-review'>, raw: unknown, actor: Actor): Promise<StaffPage<Record<string, unknown>>>;
  private async read(resource: Resource, raw: unknown, actor: Actor): Promise<StaffPage<Record<string, unknown>, StockSummary | OrderReviewSummary>> {
    if (!actor || !['admin', 'operator'].includes(actor.role) || (resource === 'audit' && actor.role !== 'admin')) throw new ForbiddenException('Bu liste için yetkiniz yok.');
    const query: Query = querySchemas[resource].parse(raw);
    const cursor = query.cursor ? decodeCursor(query.cursor, resource, query, actor) : null;
    return this.db.tx(async c => {
      await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const now = (await c.query<{ value: string }>(`SELECT ${timeSql('clock_timestamp()')} AS value`)).rows[0]!.value;
      if (cursor && cursor.asOf > now) throw invalidCursor();
      const asOf = cursor?.asOf ?? now;
      const expectedScope = scope(resource, query, actor, asOf);
      // Scan identifiers and search metadata only. Full product/stock/order/audit payloads
      // are loaded for the bounded page below, within this same read-only snapshot.
      const matchedFacts = (await this.facts(c, resource, query, asOf)).filter(fact => matches(fact, query.search ?? ''));
      const summary = resource === 'stock' ? stockSummary(matchedFacts) : resource === 'orders-review' ? orderReviewSummary(matchedFacts) : undefined;
      const facts = resource === 'stock' ? matchedFacts.filter(fact => query.state === 'all' || fact.stock![query.state!]) : resource === 'orders-review' && query.status !== undefined ? matchedFacts.filter(fact => fact.orderStatus === query.status) : matchedFacts;
      facts.sort((a, b) => a.createdAt === b.createdAt ? (a.id < b.id ? 1 : a.id > b.id ? -1 : 0) : (a.createdAt < b.createdAt ? 1 : -1));
      // Match membership, not mutable stock/price/version/status: paging must survive
      // ordinary warehouse work while asking for a restart when search membership changes.
      const revision = hash(JSON.stringify(facts.map(fact => [fact.id, fact.createdAt])));
      if (cursor && cursor.revision !== revision) throw changedList();
      let start = 0;
      const after = cursor?.after;
      if (after) {
        const anchor = facts.findIndex(fact => fact.id === after.id && fact.createdAt === after.createdAt);
        if (anchor < 0) throw invalidCursor();
        start = anchor + 1;
      }
      const page = facts.slice(start, start + query.limit), last = page.at(-1);
      const items = await this.items(c, resource, page.map(fact => fact.id));
      const encode = (after: Position | null) => Buffer.from(JSON.stringify({
        v: 1, resource, scope: expectedScope, asOf, revision, after,
      } satisfies Cursor)).toString('base64url');
      // Page one needs an opaque token too: Previous must not mint a new cohort.
      const pageCursor = query.cursor ?? encode(null);
      const nextCursor = last && start + page.length < facts.length ? encode({ id: last.id, createdAt: last.createdAt }) : null;
      return { items, total: facts.length, pageCursor, nextCursor, asOf, ...(summary ? { summary } : {}) };
    });
  }

  private async facts(c: Tx, resource: Resource, query: Query, asOf: string): Promise<Fact[]> {
    if (resource === 'stock') {
      // Each variant owns its stock/search membership, including draft/archived products.
      // LEFT JOIN preserves missing balances so integrity failures cannot look like zero stock.
      const result = await c.query(`SELECT v.id,${timeSql('v.created_at')} AS "createdAt",b.variant_id AS "stockId",b.balance,b.reserved,b.safety,b.allocated,b.suspended${query.search ? ',p.name,p.brand,p.category,v.sku,v.barcode' : ''}
        FROM variants v JOIN products p ON p.id=v.product_id LEFT JOIN inventory_balances b ON b.variant_id=v.id WHERE v.created_at<=$1::timestamptz`, [asOf]);
      return result.rows.map(row => ({ id: row.id, createdAt: row.createdAt, stock: stockAttention(row), ...(query.search ? { searchValues: [row.name, row.brand, row.category, row.sku, row.barcode] } : {}) }));
    }
    if (resource === 'products') {
      const filters:string[]=[];const parameters:unknown[]=[asOf];
      const bind=(value:unknown)=>{parameters.push(value);return '$'+parameters.length;};
      if(query.color||query.size||query.stock&&query.stock!=='all'){
       const variantConditions:string[]=['fv.product_id=p.id'];
       const option=(kind:'color'|'size')=>`COALESCE((SELECT value FROM jsonb_each_text(fv.options) WHERE lower(key) IN ('${kind}','${kind==='color'?'renk':'beden'}') ORDER BY key LIMIT 1),'')`;
       if(query.color)variantConditions.push(`${option('color')}=${bind(query.color)}`);
       if(query.size)variantConditions.push(`${option('size')}=${bind(query.size)}`);
       const available="CASE WHEN fb.suspended THEN 0 ELSE greatest(0,fb.balance-fb.reserved-fb.safety-fb.allocated) END";
       if(query.stock==='zero')variantConditions.push(`(${available})=0`);
       if(query.stock==='available')variantConditions.push(`(${available})>0`);
       if(query.stock==='critical')variantConditions.push(`(${available})<=coalesce(fd.critical_quantity,0)`);
       filters.push(`EXISTS(SELECT 1 FROM variants fv JOIN inventory_balances fb ON fb.variant_id=fv.id LEFT JOIN inventory_variant_details fd ON fd.variant_id=fv.id WHERE ${variantConditions.join(' AND ')})`);
      }
      if(query.channel==='inventory')filters.push('NOT p.website_published AND NOT p.trendyol_desired');
      if(query.channel==='website')filters.push('p.website_published');
      if(query.channel==='trendyol')filters.push('p.trendyol_desired');
      if(query.channel==='both')filters.push('p.website_published AND p.trendyol_desired');
      if(query.missing==='photo')filters.push("jsonb_array_length(p.images)=0");
      if(query.missing==='price')filters.push('EXISTS(SELECT 1 FROM variants mv WHERE mv.product_id=p.id AND (mv.price_cents<=0 OR mv.trendyol_price_cents<=0))');
      if(query.missing==='barcode')filters.push("EXISTS(SELECT 1 FROM variants mv WHERE mv.product_id=p.id AND btrim(mv.barcode)='')");
      if(query.missing==='required')filters.push("(btrim(p.name)='' OR btrim(p.brand)='' OR btrim(p.category)='' OR btrim(p.model_code)='' OR NOT EXISTS(SELECT 1 FROM variants mv WHERE mv.product_id=p.id))");
      if(query.archived==='active')filters.push('NOT p.inventory_archived');
      if(query.archived==='archived')filters.push('p.inventory_archived');
      const result = await c.query(`SELECT p.id,${timeSql('p.created_at')} AS "createdAt"${query.search ? `,
        p.name,p.brand,p.category,p.model_code,COALESCE((SELECT jsonb_agg(jsonb_build_array(v.sku,v.barcode)) FROM variants v WHERE v.product_id=p.id),'[]') AS variants` : ''}
        FROM products p WHERE p.created_at<=$1::timestamptz${filters.length?' AND '+filters.join(' AND '):''}`, parameters);
      return result.rows.map(row => ({ id: row.id, createdAt: row.createdAt, ...(query.search ? { searchValues: [row.name,row.model_code??'', row.brand, row.category, ...(row.variants as string[][]).flat()] } : {}) }));
    }
    if (resource === 'orders') {
      const result = await c.query(`SELECT s.id,${timeSql('s.created_at')} AS "createdAt"${query.search ? ',s.channel,s.external_id,e.order_number' : ''}
        FROM sales s ${query.search ? 'LEFT JOIN external_orders e ON e.sale_id=s.id' : ''} WHERE s.created_at<=$1::timestamptz`, [asOf]);
      return result.rows.map(row => ({ id: row.id, createdAt: row.createdAt, ...(query.search ? { searchValues: [row.id, row.channel, row.external_id, row.order_number].filter((value): value is string => typeof value === 'string') } : {}) }));
    }
    if (resource === 'orders-review') {
      const result = await c.query(`SELECT s.id,s.status,${timeSql('s.created_at')} AS "createdAt"${query.search ? ',s.channel,s.external_id,e.order_number' : ''}
        FROM sales s ${query.search ? 'LEFT JOIN external_orders e ON e.sale_id=s.id' : ''} WHERE s.created_at<=$1::timestamptz`, [asOf]);
      return result.rows.map(row => ({ id: row.id, createdAt: row.createdAt, orderStatus: row.status, ...(query.search ? { searchValues: [row.id, row.channel, row.external_id, row.order_number].filter((value): value is string => typeof value === 'string') } : {}) }));
    }
    if (resource === 'movements') return (await c.query<Fact>(`SELECT id,${timeSql('created_at')} AS "createdAt" FROM inventory_movements
      WHERE created_at<=$1::timestamptz AND ($2::uuid IS NULL OR variant_id=$2)
        AND ($3::timestamptz IS NULL OR created_at>=$3::timestamptz)
        AND ($4::timestamptz IS NULL OR created_at<$4::timestamptz)
        AND ($5::text IS NULL OR kind=$5::text)`, [asOf, query.variantId ?? null, query.from ?? null, query.until ?? null, query.kind ?? null])).rows;
    if (resource === 'audit') return (await c.query<Fact>(`SELECT id,${timeSql('created_at')} AS "createdAt" FROM audit_logs WHERE created_at<=$1::timestamptz`, [asOf])).rows;
    return (await c.query<Fact>(`SELECT id,${timeSql('created_at')} AS "createdAt" FROM stock_issues WHERE resolved_at IS NULL AND created_at<=$1::timestamptz`, [asOf])).rows;
  }

  private async items(c: Tx, resource: Resource, ids: string[]): Promise<Record<string, unknown>[]> {
    if (!ids.length) return [];
    if (resource === 'stock') {
      const rows = (await c.query(`SELECT v.id,v.product_id AS "productId",p.name AS "productName",p.status AS "productStatus",v.sku,v.barcode,v.options,
        b.variant_id AS "stockId",b.balance,b.reserved,b.safety,b.allocated,b.suspended,${timeSql('v.created_at')} AS "createdAt"
        FROM variants v JOIN products p ON p.id=v.product_id LEFT JOIN inventory_balances b ON b.variant_id=v.id WHERE v.id=ANY($1::uuid[])`, [ids])).rows.map(stockItem);
      const byId = new Map(rows.map(row => [row.id, row]));
      return ids.map(id => { const row = byId.get(id); if (!row) throw stockUnavailable(); return row; });
    }
    let items: Record<string, unknown>[];
    if (resource === 'products') {
      items = (await c.query(`${productQuery} WHERE p.id=ANY($1::uuid[]) GROUP BY p.id`, [ids])).rows.map(productDto);
      const statuses=await new PublicSiteStatusService(this.db).forProducts(items.map(item=>({id:String(item.id),websitePublished:Boolean(item.websitePublished)})));
      items=items.map(item=>({...item,publicSiteStatus:statuses.get(String(item.id))}));
    }
    else if (resource === 'orders' || resource === 'orders-review') items = (await c.query(`SELECT s.id,s.channel,s.manual_source,s.external_id,s.status,s.total_cents,s.expires_at,s.created_at,s.updated_at,e.seller_id,e.order_number
      FROM sales s LEFT JOIN external_orders e ON e.sale_id=s.id WHERE s.id=ANY($1::uuid[])`, [ids])).rows.map(row => ({ id: row.id, channel: row.channel, manualSource:row.manual_source??null,externalId: row.external_id, orderNumber: row.order_number ?? null, sellerId: row.seller_id ?? null, status: row.status, totalCents: row.channel === 'website' ? row.total_cents : null, expiresAt: row.expires_at, createdAt: row.created_at, updatedAt: row.updated_at }));
    else if (resource === 'movements') items = (await c.query(`SELECT m.id,m.variant_id,m.kind,m.delta,m.reserved_delta,m.allocated_delta,m.balance_after,m.reference,m.reason,m.created_at,v.sku,p.name AS product_name
      FROM inventory_movements m JOIN variants v ON v.id=m.variant_id JOIN products p ON p.id=v.product_id WHERE m.id=ANY($1::uuid[])`, [ids])).rows.map(row => ({ id: row.id, variantId: row.variant_id, sku: row.sku, productName: row.product_name, kind: row.kind, delta: row.delta, reservedDelta: row.reserved_delta, allocatedDelta: row.allocated_delta, balanceAfter: row.balance_after, reference: row.reference, reason: row.reason, createdAt: row.created_at }));
    else if (resource === 'audit') items = (await c.query(`SELECT a.id,a.action,a.entity_id AS "entityId",a.detail,a.created_at AS "createdAt",u.name AS "actorName"
      FROM audit_logs a LEFT JOIN users u ON u.id=a.actor_id WHERE a.id=ANY($1::uuid[])`, [ids])).rows;
    else items = (await c.query(`SELECT i.id,i.variant_id,i.reference,i.kind,i.detail,i.resolved_at,i.created_at,v.product_id AS "productId",v.sku,p.name AS "productName"
      FROM stock_issues i LEFT JOIN variants v ON v.id=i.variant_id LEFT JOIN products p ON p.id=v.product_id WHERE i.id=ANY($1::uuid[])`, [ids])).rows;
    const byId = new Map(items.map(item => [String(item.id), item]));
    return ids.map(id => byId.get(id)!);
  }
}
