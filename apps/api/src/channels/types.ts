export type TrendyolEnvironment = 'stage' | 'production';
export type TrendyolServiceGroup = 'productRead' | 'productWrite' | 'inventoryPriceWrite' | 'orderRead';

/** The scheduler must share each seller's budget across all workers/endpoints. */
export interface TrendyolQuotaGate {
  acquire(request: {
    sellerId: string;
    group: TrendyolServiceGroup;
    operation: string;
    priceBarcodes?: readonly string[];
  }): Promise<void>;
}

export interface TrendyolSettings {
  sellerId: string | number;
  key: string;
  secret: string;
  environment?: TrendyolEnvironment;
  writesEnabled: boolean;
  /** Composition may revoke a scoped capability during a quota wait. */
  beforeRequest?: () => Promise<void>;
  timeoutMs?: number;
  quotaGate?: TrendyolQuotaGate;
  /** A cohort worker cannot write another product even if it has account credentials. */
  writeScope?: {operations:readonly string[];barcodes:readonly string[];modelCodes?:readonly string[];contentIds?:readonly number[];beforeWrite?:()=>Promise<void>};
}

export interface CategoryNode {
  id: number;
  name: string;
  subCategories: CategoryNode[];
}

export interface CategoryAttribute {
  attribute: { id: number; name: string };
  required: boolean;
  allowCustom: boolean;
  allowMultipleAttributeValues: boolean;
  slicer?: boolean;
  varianter?: boolean;
}

export interface ProductAttribute {
  attributeId: number;
  attributeValueId?: number;
  attributeValueIds?: number[];
  customAttributeValue?: string;
}

export interface CreateProductInput {
  barcode: string;
  productMainId: string;
  stockCode: string;
  title: string;
  description: string;
  brandId: number;
  categoryId: number;
  origin: string;
  listPrice: number;
  salePrice: number;
  vatRate: number;
  images: Array<{ url: string }>;
  attributes: ProductAttribute[];
  dimensionalWeight?: number;
  shipmentAddressId?: number;
  returningAddressId?: number;
  deliveryOption?: { deliveryDuration: 0 | 1 };
}

/** Complete, current category dictionaries, fetched for the selected category. */
export interface CreateReferenceData {
  categories: readonly CategoryNode[];
  brandIds: readonly number[];
  brands?: readonly {id:number;name:string}[];
  attributesByCategory: Readonly<Record<number, readonly CategoryAttribute[]>>;
  /** Keys have the form categoryId:attributeId; values contain all allowed IDs. */
  valuesByAttribute: Readonly<Record<string, readonly number[]>>;
}

export interface ValidationIssue { field: string; code: string; message: string }
export interface PriceInput { barcode: string; listPrice: number; salePrice: number }
export interface InventoryInput { barcode: string; quantity: number }
export interface ArchiveInput { barcode: string; archived: boolean }
export interface BatchAccepted { batchRequestId: string }
export interface ApprovedContentUpdate { contentId:number;title?:string;description?:string;images?:Array<{url:string}> }
export interface ApprovedContentObservation { contentId:number;title?:string;description?:string;images?:string[] }
export type BatchItemState = 'SUCCESS' | 'FAILED' | 'IN_PROGRESS' | 'UNKNOWN';
export type BatchState = 'SUCCEEDED' | 'PARTIALLY_FAILED' | 'FAILED' | 'PENDING' | 'UNKNOWN';
export interface BatchItemResult {
  barcode: string | null;
  contentId?: number | null;
  state: BatchItemState;
  /** Provider text is deliberately not exposed: it can contain input/PII. */
  failureReasons: string[];
}
export interface BatchResult {
  batchRequestId: string;
  state: BatchState;
  terminal: boolean;
  status: 'IN_PROGRESS' | 'COMPLETED' | null;
  items: BatchItemResult[];
  failedItemCount: number;
  itemCount: number;
}

export type ListingState = 'UNKNOWN' | 'PENDING_APPROVAL' | 'REJECTED' | 'ARCHIVED'
  | 'BLOCKED' | 'LOCKED' | 'ON_SALE' | 'NOT_ON_SALE' | 'APPROVED';
export interface ProductStatus {
  barcode: string;
  approved: boolean | null;
  archived: boolean | null;
  contentId: number | null;
  listingId: string | null;
  state: ListingState;
}

export interface ProductPageQuery {
  productMainId?: string;
  page?: number;
  size?: number;
  nextPageToken?: string;
  barcodes?: readonly string[];
  status?: string;
}

export interface ProviderPage<T = Record<string, unknown>> {
  content: T[];
  page?: number;
  size?: number;
  totalPages?: number;
  totalElements?: number;
  nextPageToken?: string;
}

export interface OrderStreamQuery {
  lastModifiedStartDate?: number;
  lastModifiedEndDate?: number;
  nextCursor?: string;
  size?: number;
  packageItemStatuses?: readonly string[];
}

export interface OrderStreamPage {
  /** This payload contains customer data. Never put it into logs or public responses. */
  content: Record<string, unknown>[];
  hasMore: boolean;
  nextCursor: string | null;
  size: number;
}

export type TrendyolErrorCode = 'CONFIGURATION' | 'WRITES_DISABLED' | 'VALIDATION'
  | 'AUTHENTICATION' | 'FORBIDDEN' | 'NOT_FOUND' | 'RATE_LIMITED' | 'UPSTREAM_REJECTED'
  | 'UPSTREAM_UNAVAILABLE' | 'NETWORK_ERROR' | 'READ_TIMEOUT' | 'INVALID_RESPONSE'
  | 'AMBIGUOUS_WRITE';

export class TrendyolError extends Error {
  readonly name: string = 'TrendyolError';
  constructor(
    public readonly code: TrendyolErrorCode,
    message: string,
    public readonly httpStatus?: number,
    public readonly retryAfterMs?: number,
  ) { super(message); }
}

export class AmbiguousWriteError extends TrendyolError {
  readonly name: string = 'AmbiguousWriteError';
  readonly outcomeUncertain = true;
  constructor(httpStatus?: number) {
    super('AMBIGUOUS_WRITE', 'Sağlayıcı yazma sonucunu doğrulayamadık; tekrar göndermeden önce uzlaştırın.', httpStatus);
  }
}

export class TrendyolValidationError extends TrendyolError {
  readonly name: string = 'TrendyolValidationError';
  constructor(public readonly issues: readonly ValidationIssue[]) {
    super('VALIDATION', 'Trendyol isteği yerel doğrulamadan geçemedi.');
  }
}
