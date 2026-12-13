import {exactBrandResponse,validBrandName,type BrandIdentity} from './brand-identity.js';
import { Buffer } from 'node:buffer';
import { asObject, parseBatchResult, parseProductStatus } from './batch.js';
import { fail, mapCreateProduct, requireBarcode, requireUniqueBarcodes, validPrice, validateCreateProducts } from './validation.js';
import { AmbiguousWriteError, TrendyolError, TrendyolValidationError } from './types.js';
import {validateContentUpdates} from './content.js';
import type {
  ApprovedContentUpdate, ArchiveInput, BatchAccepted, BatchResult, CategoryAttribute, CategoryNode,
  CreateProductInput, CreateReferenceData, InventoryInput, OrderStreamPage, OrderStreamQuery,
  PriceInput, ProductPageQuery, ProductStatus, ProviderPage, TrendyolServiceGroup, TrendyolSettings,
} from './types.js';

const BASES = Object.freeze({
  stage: 'https://stageapigw.trendyol.com',
  production: 'https://apigw.trendyol.com',
});

function positiveId(value: number): string {
  if (!Number.isSafeInteger(value) || value <= 0) fail('id', 'INVALID_ID', 'Pozitif sayısal kimlik gereklidir.');
  return String(value);
}

function pageNumber(value: number | undefined, fallback: number, max: number, min = 0): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < min || result > max) fail('page', 'PAGE_LIMIT', 'Sayfalama değeri izin verilen aralıkta değil.');
  return result;
}

function opaqueToken(value: string): string {
  if (typeof value !== 'string' || !value || value.length > 8192) fail('cursor', 'INVALID_CURSOR', 'Geçerli devam anahtarı gereklidir.');
  return value;
}

function parsePage<T>(value: unknown): ProviderPage<T> {
  const data = asObject(value);
  if (!Array.isArray(data.content)) throw new TrendyolError('INVALID_RESPONSE', 'Sağlayıcı liste yanıtı doğrulanamadı.');
  return data as unknown as ProviderPage<T>;
}

function retryAfter(response: Response): number | undefined {
  const value = response.headers.get('retry-after');
  if (!value) return undefined;
  const seconds = Number(value);
  const milliseconds = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(milliseconds) && milliseconds >= 0 ? Math.min(milliseconds, 3600000) : undefined;
}

/** No arbitrary URLs, redirects, retries or external writes are implicit. */
export class TrendyolClient {
  #settings: Readonly<TrendyolSettings>;
  #authorization: string;
  #sellerId: string;
  #transport: typeof fetch;
  #base: string;
  #destroyed = false;
  #writeScope?: {operations:Set<string>;barcodes:Set<string>;models:Set<string>;contents:Set<number>};

  constructor(settings: TrendyolSettings, transport: typeof fetch = globalThis.fetch) {
    const sellerId = String(settings.sellerId);
    const environment = settings.environment ?? 'stage';
    if (!/^[1-9]\d{0,18}$/.test(sellerId) || !settings.key || !settings.secret || settings.key.includes(':')
      || !Object.prototype.hasOwnProperty.call(BASES, environment) || typeof transport !== 'function'
      || (settings.timeoutMs !== undefined && (!Number.isFinite(settings.timeoutMs) || settings.timeoutMs < 1 || settings.timeoutMs > 120000))) {
      throw new TrendyolError('CONFIGURATION', 'Trendyol bağlantı ayarları geçersiz.');
    }
    this.#settings = Object.freeze({ ...settings, environment });
    this.#sellerId = sellerId;
    this.#authorization = `Basic ${Buffer.from(`${settings.key}:${settings.secret}`, 'utf8').toString('base64')}`;
    this.#base = BASES[environment];
    this.#transport = transport;
    if(settings.writeScope){const scope=settings.writeScope;this.#writeScope={operations:new Set(scope.operations),barcodes:new Set(scope.barcodes),models:new Set(scope.modelCodes??[]),contents:new Set(scope.contentIds??[])};}
  }

  #productPath(suffix: string): string {
    return `/integration/product/sellers/${this.#sellerId}/${suffix}`;
  }

  /** Release references to scoped credential strings when the vault callback ends. */
  destroy(): void {
    this.#authorization = '';
    this.#settings = Object.freeze({ ...this.#settings, key: '', secret: '' });
    this.#destroyed = true;
  }

  #assertWritesEnabled(operation?:string,body?:unknown): void {
    if (process.env.STORE_CLOSED_PREVIEW === 'true' || this.#settings.writesEnabled !== true || (this.#settings.environment === 'production' && (
      process.env.TRENDYOL_PRODUCTION_WRITES_ENABLED !== 'true' || process.env.TRENDYOL_PROVIDER_CONFIRMED !== 'true'
    ))) throw new TrendyolError('WRITES_DISABLED', 'Bu ortam için Trendyol yazma işlemleri etkinleştirilmedi.');
    if(this.#writeScope){const scope=this.#writeScope,items=asObject(body).items;
      if(!operation||!scope.operations.has(operation)||!Array.isArray(items)||!items.length||items.some(value=>{const item=asObject(value);return operation==='updateApprovedContent'?!scope.contents.has(Number(item.contentId)):!scope.barcodes.has(String(item.barcode))||operation==='createProducts'&&!scope.models.has(String(item.productMainId));}))
        throw new TrendyolError('WRITES_DISABLED','İstek onaylı yeni ürün kapsamının dışında; başka ürün değiştirilmedi.');
    }
  }

  async #request(
    method: 'GET' | 'POST' | 'PUT', path: string, group: TrendyolServiceGroup,
    operation: string, body?: unknown, query?: URLSearchParams, priceBarcodes?: readonly string[],
  ): Promise<unknown> {
    if (this.#destroyed) throw new TrendyolError('CONFIGURATION', 'Kanal erişim kapsamı kapandı.');
    if (process.env.STORE_CLOSED_PREVIEW === 'true') throw new TrendyolError('WRITES_DISABLED', 'Kapalı önizlemede dış kanal erişimi kapalı.');
    const write = method !== 'GET';
    if (write) this.#assertWritesEnabled(operation,body);
    await this.#settings.beforeRequest?.();
    await this.#settings.quotaGate?.acquire({ sellerId: this.#sellerId, group, operation,
      ...(priceBarcodes ? { priceBarcodes } : {}) });
    // Recheck after an asynchronous quota wait, so a disabled production gate takes effect.
    await this.#settings.beforeRequest?.();
    if (write) this.#assertWritesEnabled(operation,body);
    if (process.env.STORE_CLOSED_PREVIEW === 'true') throw new TrendyolError('WRITES_DISABLED', 'Kapalı önizlemede dış kanal erişimi kapalı.');
    const controller = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { timedOut = true; controller.abort(); reject(new Error('timeout')); }, this.#settings.timeoutMs ?? 15000);
    });
    try {
      const operationPromise = (async () => {
        const response = await this.#transport(`${this.#base}${path}${query?.size ? `?${query}` : ''}`, {
          method, redirect: 'error', signal: controller.signal, cache: 'no-store',
          headers: {
            Authorization: this.#authorization, 'User-Agent': `${this.#sellerId} - SelfIntegration`,
            Accept: 'application/json', 'Accept-Language': 'tr',
            ...(write ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        if (!response.ok) {
          // Do not consume or attach error response bodies: they can echo credentials or PII.
          if (write && (response.status >= 500 || response.status === 408)) throw new AmbiguousWriteError(response.status);
          const code = response.status === 401 ? 'AUTHENTICATION' : response.status === 403 ? 'FORBIDDEN'
            : response.status === 404 ? 'NOT_FOUND' : response.status === 429 ? 'RATE_LIMITED'
              : response.status >= 500 ? 'UPSTREAM_UNAVAILABLE' : 'UPSTREAM_REJECTED';
          throw new TrendyolError(code, 'Trendyol isteği tamamlanamadı.', response.status, retryAfter(response));
        }
        try { return await response.json() as unknown; }
        catch { throw write ? new AmbiguousWriteError(response.status) : new TrendyolError('INVALID_RESPONSE', 'Sağlayıcı yanıtı okunamadı.'); }
      })();
      return await Promise.race([operationPromise, timeout]);
    } catch (error) {
      if (error instanceof TrendyolError) throw error;
      if (write) throw new AmbiguousWriteError();
      throw new TrendyolError(timedOut ? 'READ_TIMEOUT' : 'NETWORK_ERROR', 'Trendyol okuma isteği tamamlanamadı.');
    } finally { if (timer) clearTimeout(timer); }
  }

  async #write(method: 'POST' | 'PUT', path: string, group: TrendyolServiceGroup, operation: string, items: readonly unknown[], priceBarcodes?: readonly string[]): Promise<BatchAccepted> {
    const data = asObject(await this.#request(method, path, group, operation, { items }, undefined, priceBarcodes));
    if (typeof data.batchRequestId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(data.batchRequestId)) throw new AmbiguousWriteError();
    return { batchRequestId: data.batchRequestId };
  }

  async getCategories(): Promise<{ categories: CategoryNode[] }> {
    const data = asObject(await this.#request('GET', '/integration/product/product-categories', 'productRead', 'getCategories'));
    if (!Array.isArray(data.categories)) throw new TrendyolError('INVALID_RESPONSE', 'Kategori yanıtı doğrulanamadı.');
    return { categories: data.categories as CategoryNode[] };
  }

  async getBrands(page = 0, size = 1000): Promise<{ brands: Array<{ id: number; name: string; luxe?: boolean }> }> {
    const query = new URLSearchParams({ page: String(pageNumber(page, 0, Number.MAX_SAFE_INTEGER)), size: String(pageNumber(size, 1000, 1000, 1)) });
    const data = asObject(await this.#request('GET', '/integration/product/brands', 'productRead', 'getBrands', undefined, query));
    if (!Array.isArray(data.brands)) throw new TrendyolError('INVALID_RESPONSE', 'Marka yanıtı doğrulanamadı.');
    return { brands: data.brands as Array<{ id: number; name: string; luxe?: boolean }> };
  }

  async getBrandByName(name: string): Promise<BrandIdentity> {
    if(!validBrandName(name)) fail('brandId','INVALID_BRAND_NAME','Tam resmî marka adı gereklidir.');
    const raw=await this.#request('GET','/integration/product/brands/by-name','productRead','getBrandByName',undefined,new URLSearchParams({name}));
    return exactBrandResponse(raw,name)[0];
  }

  async getAttributes(categoryId: number): Promise<{ id: number; categoryAttributes: CategoryAttribute[] }> {
    const data = asObject(await this.#request('GET', `/integration/product/categories/${positiveId(categoryId)}/attributes`, 'productRead', 'getAttributes'));
    if (data.id !== categoryId || !Array.isArray(data.categoryAttributes) || data.categoryAttributes.some(raw=>{const a=asObject(raw);return a.categoryId!==categoryId||!Number.isSafeInteger(asObject(a.attribute).id)||Number(asObject(a.attribute).id)<=0||typeof a.required!=='boolean'||typeof a.allowCustom!=='boolean'||typeof a.allowMultipleAttributeValues!=='boolean';})) throw new TrendyolError('INVALID_RESPONSE', 'Kategori özellik yanıtı doğrulanamadı.');
    return { id: categoryId, categoryAttributes: data.categoryAttributes as CategoryAttribute[] };
  }

  async getAttributeValues(categoryId: number, attributeId: number, page = 0, size = 1000): Promise<ProviderPage<{ attributeValueId: number; attributeValue: string }>> {
    const query = new URLSearchParams({ page: String(pageNumber(page, 0, 1000)), size: String(pageNumber(size, 1000, 1000, 1)) });
    return parsePage(await this.#request('GET', `/integration/product/categories/${positiveId(categoryId)}/attributes/${positiveId(attributeId)}/values`, 'productRead', 'getAttributeValues', undefined, query));
  }

  async createProducts(items: readonly CreateProductInput[], references: CreateReferenceData): Promise<BatchAccepted> {
    const issues = validateCreateProducts(items, references);
    if (issues.length) throw new TrendyolValidationError(issues);
    return this.#write('POST', this.#productPath('v2/products'), 'productWrite', 'createProducts', items.map(mapCreateProduct));
  }

  async updatePrices(items: readonly PriceInput[]): Promise<BatchAccepted> {
    requireUniqueBarcodes(items);
    if (items.some((item) => !validPrice(item.listPrice) || !validPrice(item.salePrice) || item.listPrice < item.salePrice)) {
      fail('items', 'INVALID_PRICE', 'Pozitif fiyatlar ve liste fiyatı ≥ satış fiyatı gereklidir.');
    }
    // Explicit selection prevents a stale quantity from sneaking into a price-only write.
    const mapped = items.map(({ barcode, listPrice, salePrice }) => ({ barcode, listPrice, salePrice }));
    return this.#write('POST', `/integration/inventory/sellers/${this.#sellerId}/products/price-and-inventory`, 'inventoryPriceWrite', 'updatePrices', mapped, mapped.map((item) => item.barcode));
  }

  async updateApprovedContent(items:readonly ApprovedContentUpdate[]):Promise<BatchAccepted>{
    validateContentUpdates(items);
    return this.#write('POST',this.#productPath('products/content-bulk-update'),'productWrite','updateApprovedContent',items.map(item=>({contentId:item.contentId,...('title'in item?{title:item.title}:{}),...('description'in item?{description:item.description}:{}),...('images'in item?{images:item.images!.map(({url})=>({url}))}:{})})));
  }

  async updateInventory(items: readonly InventoryInput[]): Promise<BatchAccepted> {
    requireUniqueBarcodes(items);
    if (items.some((item) => !Number.isSafeInteger(item.quantity) || item.quantity < 0 || item.quantity > 20000)) {
      fail('items', 'INVALID_QUANTITY', 'Satılabilir stok 0 ile 20000 arasında tam sayı olmalıdır.');
    }
    return this.#write('POST', `/integration/inventory/sellers/${this.#sellerId}/products/price-and-inventory`, 'inventoryPriceWrite', 'updateInventory', items.map(({ barcode, quantity }) => ({ barcode, quantity })));
  }

  async archiveProducts(items: readonly ArchiveInput[]): Promise<BatchAccepted> {
    requireUniqueBarcodes(items);
    if (items.some((item) => typeof item.archived !== 'boolean')) fail('items', 'INVALID_ARCHIVE_STATE', 'Arşiv durumu doğru/yanlış olmalıdır.');
    return this.#write('PUT', this.#productPath('products/archive-state'), 'productWrite', 'archiveProducts', items.map(({ barcode, archived }) => ({ barcode, archived })));
  }

  async getBatch(batchRequestId: string, expectedBarcodes?: readonly string[], expectedContentIds?:readonly number[]): Promise<BatchResult> {
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(batchRequestId)) fail('batchRequestId', 'INVALID_BATCH_ID', 'Toplu işlem kimliği geçersiz.');
    const result = parseBatchResult(await this.#request('GET', this.#productPath(`products/batch-requests/${encodeURIComponent(batchRequestId)}`), 'productRead', 'getBatch'), expectedBarcodes,expectedContentIds);
    if (result.batchRequestId !== batchRequestId) throw new TrendyolError('INVALID_RESPONSE', 'Toplu işlem kimliği yanıt ile eşleşmiyor.');
    return result;
  }

  async getProduct(barcode: string): Promise<ProductStatus> {
    requireBarcode(barcode);
    const result = parseProductStatus(await this.#request('GET', this.#productPath(`product/${encodeURIComponent(barcode)}`), 'productRead', 'getProduct'));
    if (result.barcode !== barcode) throw new TrendyolError('INVALID_RESPONSE', 'Ürün kimliği yanıt ile eşleşmiyor.');
    return result;
  }

  #productQuery(input: ProductPageQuery, approved: boolean): URLSearchParams {
    const size = pageNumber(input.size, approved ? 100 : 1000, approved ? 100 : 1000, 1);
    const page = pageNumber(input.page, 0, 10000);
    if (page * size > 10000 || (input.nextPageToken && input.page !== undefined)) fail('page', 'QUERY_WINDOW', 'Devam anahtarı ile sayfa numarası birlikte kullanılamaz; sorgu penceresini aşmayın.');
    const query = new URLSearchParams({ size: String(size) });
    if(input.productMainId!==undefined){if(typeof input.productMainId!=='string'||!input.productMainId.trim()||input.productMainId.length>40||/[\u0000-\u001f\u007f]/u.test(input.productMainId))fail('productMainId','INVALID_MODEL','Geçerli model kodu gerekli.');query.set('productMainId',input.productMainId);}
    if (input.nextPageToken) query.set('nextPageToken', opaqueToken(input.nextPageToken)); else query.set('page', String(page));
    if (input.barcodes) {
      if (input.barcodes.length < 1 || input.barcodes.length > 50) fail('barcodes', 'BARCODE_FILTER_LIMIT', 'Barkod filtresi 1 ile 50 arasında olmalıdır.');
      input.barcodes.forEach(requireBarcode);
      query.set('barcodes', input.barcodes.join(','));
    }
    if (input.status !== undefined) {
      const values = approved ? ['archived', 'blacklisted', 'locked', 'onSale', 'notOnSale'] : ['rejected', 'pendingApproval'];
      if (!values.includes(input.status)) fail('status', 'INVALID_STATUS', 'Bu liste için durum filtresi geçersiz.');
      query.set('status', input.status);
    }
    return query;
  }

  async getApprovedProducts(query: ProductPageQuery = {}): Promise<ProviderPage> {
    return parsePage(await this.#request('GET', this.#productPath('products/approved'), 'productRead', 'getApprovedProducts', undefined, this.#productQuery(query, true)));
  }

  async getUnapprovedProducts(query: ProductPageQuery = {}): Promise<ProviderPage> {
    return parsePage(await this.#request('GET', this.#productPath('products/unapproved'), 'productRead', 'getUnapprovedProducts', undefined, this.#productQuery(query, false)));
  }

  async getInventoryAndPrice(query: ProductPageQuery = {}): Promise<ProviderPage> {
    return parsePage(await this.#request('GET', this.#productPath('products/approved/inventory-and-price'), 'productRead', 'getInventoryAndPrice', undefined, this.#productQuery(query, true)));
  }

  async getUpdateAudits(contentId: number): Promise<ProviderPage> {
    return parsePage(await this.#request('GET', this.#productPath(`products/${positiveId(contentId)}/update-audits`), 'productRead', 'getUpdateAudits'));
  }

  async getOrdersStream(input: OrderStreamQuery = {}): Promise<OrderStreamPage> {
    const query = new URLSearchParams({ size: String(pageNumber(input.size, 50, 200, 1)) });
    if ((input.lastModifiedStartDate === undefined) !== (input.lastModifiedEndDate === undefined)) fail('dates', 'DATE_PAIR_REQUIRED', 'Başlangıç ve bitiş birlikte verilmelidir.');
    if (input.lastModifiedStartDate !== undefined && input.lastModifiedEndDate !== undefined) {
      const start = input.lastModifiedStartDate, end = input.lastModifiedEndDate;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end - start > 14 * 86400000) {
        fail('dates', 'DATE_WINDOW', 'Sipariş zaman aralığı en fazla 14 gün olmalıdır.');
      }
      query.set('lastModifiedStartDate', String(start)); query.set('lastModifiedEndDate', String(end));
    }
    if (input.nextCursor) query.set('nextCursor', opaqueToken(input.nextCursor));
    if (input.packageItemStatuses) {
      const statuses = ['Created', 'Picking', 'Invoiced', 'Shipped', 'Cancelled', 'Delivered', 'UnDelivered', 'Returned', 'AtCollectionPoint', 'UnPacked', 'UnSupplied', 'Awaiting', 'Verified'];
      if (input.packageItemStatuses.length === 0 || input.packageItemStatuses.some((status) => !statuses.includes(status))) fail('packageItemStatuses', 'INVALID_STATUS', 'Sipariş durum filtresi geçersiz.');
      query.set('packageItemStatuses', input.packageItemStatuses.join(','));
    }
    const data = asObject(await this.#request('GET', `/integration/order/sellers/${this.#sellerId}/orders/stream`, 'orderRead', 'getOrdersStream', undefined, query));
    if (!Array.isArray(data.content) || typeof data.hasMore !== 'boolean' || (data.hasMore && (typeof data.nextCursor !== 'string' || !data.nextCursor))) {
      throw new TrendyolError('INVALID_RESPONSE', 'Sipariş akış yanıtı doğrulanamadı.');
    }
    return { content: data.content as Record<string, unknown>[], hasMore: data.hasMore,
      nextCursor: typeof data.nextCursor === 'string' ? data.nextCursor : null,
      size: typeof data.size === 'number' ? data.size : data.content.length };
  }
}
