import { TrendyolValidationError } from './types.js';
import type { CategoryNode, CreateProductInput, CreateReferenceData, ValidationIssue } from './types.js';
import { publicHttpsImage } from './public-images.js';

export function validBarcode(value: unknown): value is string {
  return typeof value === 'string' && /^[\p{L}\p{N}_.-]{1,40}$/u.test(value) && value !== '.' && value !== '..';
}

export function requireBarcode(value: unknown): asserts value is string {
  if (!validBarcode(value)) fail('barcode', 'INVALID_BARCODE', 'Barkod biçimi geçersiz.');
}

export function fail(field: string, code: string, message: string): never {
  throw new TrendyolValidationError([{ field, code, message }]);
}

export function requireItems(items: readonly unknown[]): void {
  if (!Array.isArray(items) || items.length < 1 || items.length > 1000) {
    fail('items', 'ITEM_LIMIT', 'İstek 1 ile 1000 arasında öğe içermelidir.');
  }
}

export function requireUniqueBarcodes(items: readonly { barcode: string }[]): void {
  requireItems(items);
  const seen = new Set<string>();
  for (const item of items) {
    requireBarcode(item?.barcode);
    if (seen.has(item.barcode)) fail('items', 'DUPLICATE_BARCODE', 'Aynı istekte tekrarlanan barkod bulunamaz.');
    seen.add(item.barcode);
  }
}

export function validPrice(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function findCategory(nodes: readonly CategoryNode[], id: number): CategoryNode | undefined {
  for (const node of nodes) {
    if (node.id === id) return node;
    const child = findCategory(node.subCategories ?? [], id);
    if (child) return child;
  }
  return undefined;
}

export function validateCreateProducts(items: readonly CreateProductInput[], refs: CreateReferenceData): ValidationIssue[] {
  requireUniqueBarcodes(items);
  if (!refs || !Array.isArray(refs.categories) || !Array.isArray(refs.brandIds) || !refs.attributesByCategory || !refs.valuesByAttribute) {
    fail('references', 'MISSING_REFERENCES', 'Güncel kategori, marka ve özellik sözlükleri gereklidir.');
  }
  const issues: ValidationIssue[] = [];
  const add = (field: string, code: string, message: string) => issues.push({ field, code, message });
  items.forEach((product, index) => {
    const field = `items[${index}]`;
    const text = (key: 'productMainId' | 'stockCode' | 'title' | 'description', max: number) => {
      if (typeof product[key] !== 'string' || !product[key].trim() || product[key].length > max) {
        add(`${field}.${key}`, 'INVALID_TEXT', 'Alan boş olamaz veya uzunluk sınırını aşamaz.');
      }
    };
    text('productMainId', 40); text('stockCode', 100); text('title', 100); text('description', 30000);
    if (!refs.brandIds.includes(product.brandId)) add(`${field}.brandId`, 'UNKNOWN_BRAND', 'Marka güncel sözlükte bulunamadı.');
    const category = findCategory(refs.categories, product.categoryId);
    if (!category || !Array.isArray(category.subCategories) || category.subCategories.length !== 0) {
      add(`${field}.categoryId`, 'LEAF_CATEGORY_REQUIRED', 'Güncel kategori ağacından bir alt kategori seçilmelidir.');
    }
    if (!validPrice(product.listPrice) || !validPrice(product.salePrice) || product.listPrice < product.salePrice) {
      add(`${field}.salePrice`, 'INVALID_PRICE', 'Pozitif fiyatlar ve liste fiyatı ≥ satış fiyatı gereklidir.');
    }
    if (![0, 1, 10, 20].includes(product.vatRate)) add(`${field}.vatRate`, 'INVALID_VAT', 'Desteklenen KDV oranlarından biri gereklidir.');
    if (typeof product.origin !== 'string' || !/^[A-Z]{2}$/.test(product.origin)) {
      add(`${field}.origin`, 'INVALID_ORIGIN', 'İki harfli menşei kodu gereklidir.');
    }
    if (product.dimensionalWeight !== undefined && (!Number.isFinite(product.dimensionalWeight) || product.dimensionalWeight < 0)) {
      add(`${field}.dimensionalWeight`, 'INVALID_WEIGHT', 'Desi negatif olamaz.');
    }
    for (const key of ['shipmentAddressId', 'returningAddressId'] as const) {
      if (product[key] !== undefined && (!Number.isSafeInteger(product[key]) || product[key]! <= 0)) {
        add(`${field}.${key}`, 'INVALID_ADDRESS_ID', 'Pozitif adres kimliği gereklidir.');
      }
    }
    if (product.deliveryOption && ![0, 1].includes(product.deliveryOption.deliveryDuration)) {
      add(`${field}.deliveryOption`, 'INVALID_DELIVERY', 'Teslimat süresi 0 veya 1 olmalıdır.');
    }
    if (!Array.isArray(product.images) || product.images.length < 1 || product.images.length > 8) {
      add(`${field}.images`, 'IMAGE_LIMIT', '1 ile 8 arasında HTTPS görsel gereklidir.');
    } else {
      product.images.forEach((image, imageIndex) => {
        if (!publicHttpsImage(image?.url)) add(`${field}.images[${imageIndex}]`, 'INVALID_IMAGE_URL', 'Trendyol için dışarıdan erişilebilir HTTPS görsel gerekir; localhost, yerel dosya ve özel ağ adresleri gönderilemez.');
      });
    }
    const schema = refs.attributesByCategory[product.categoryId];
    if (!Array.isArray(schema)) {
      add(`${field}.attributes`, 'MISSING_CATEGORY_SCHEMA', 'Kategori özellik sözlüğü yüklenmelidir.');
      return;
    }
    if (!Array.isArray(product.attributes)) {
      add(`${field}.attributes`, 'MISSING_ATTRIBUTES', 'Kategori özellikleri gereklidir.');
      return;
    }
    const seen = new Set<number>();
    for (const attr of product.attributes) {
      const attrField = `${field}.attributes`;
      if (!attr || typeof attr !== 'object') {
        add(attrField, 'INVALID_ATTRIBUTE', 'Özellik kaydı geçersiz.');
        continue;
      }
      const definition = schema.find((entry) => entry.attribute.id === attr.attributeId);
      if (seen.has(attr.attributeId)) add(attrField, 'DUPLICATE_ATTRIBUTE', 'Aynı özellik tekrarlanamaz.');
      seen.add(attr.attributeId);
      if (!definition) { add(attrField, 'UNKNOWN_ATTRIBUTE', 'Özellik kategori sözlüğünde bulunamadı.'); continue; }
      const modes = Number(attr.customAttributeValue !== undefined) + Number(attr.attributeValueId !== undefined) + Number(attr.attributeValueIds !== undefined);
      if (modes !== 1) { add(attrField, 'ATTRIBUTE_VALUE_SHAPE', 'Özellik için tek bir değer biçimi seçilmelidir.'); continue; }
      if (attr.customAttributeValue !== undefined) {
        if (!definition.allowCustom || typeof attr.customAttributeValue !== 'string' || !attr.customAttributeValue.trim()) {
          add(attrField, 'CUSTOM_VALUE_NOT_ALLOWED', 'Bu özellik için geçerli bir serbest değer kullanılamaz.');
        }
        if (attr.attributeId === 47 && typeof attr.customAttributeValue === 'string' && attr.customAttributeValue.length > 50) add(attrField, 'COLOR_TOO_LONG', 'Renk değeri 50 karakteri aşamaz.');
        continue;
      }
      const ids = attr.attributeValueIds ?? [attr.attributeValueId!];
      if (!Array.isArray(ids) || ids.length === 0 || ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
        add(attrField, 'INVALID_ATTRIBUTE_VALUES', 'Özellik değerleri pozitif kimliklerden oluşmalıdır.');
        continue;
      }
      if (ids.length > 1 && !definition.allowMultipleAttributeValues) add(attrField, 'MULTIPLE_VALUES_NOT_ALLOWED', 'Özellik birden fazla değer kabul etmiyor.');
      if (new Set(ids).size !== ids.length) add(attrField, 'DUPLICATE_ATTRIBUTE_VALUE', 'Özellik değerleri tekrarlanamaz.');
      const allowed = refs.valuesByAttribute[`${product.categoryId}:${attr.attributeId}`];
      if (!allowed) add(attrField, 'MISSING_ATTRIBUTE_VALUES', 'Özelliğin güncel değer sözlüğü yüklenmelidir.');
      else if (ids.some((id) => !allowed.includes(id))) add(attrField, 'UNKNOWN_ATTRIBUTE_VALUE', 'Özellik değeri güncel sözlükte bulunamadı.');
    }
    if (schema.some((entry) => entry.required && !seen.has(entry.attribute.id))) {
      add(`${field}.attributes`, 'REQUIRED_ATTRIBUTE_MISSING', 'Zorunlu kategori özelliği eksik.');
    }
  });
  return issues;
}

/** Initial catalog submission intentionally has zero sellable quantity. */
export function mapCreateProduct(input: CreateProductInput): Record<string, unknown> {
  const mapped: Record<string, unknown> = {
    barcode: input.barcode, productMainId: input.productMainId, stockCode: input.stockCode,
    title: input.title, description: input.description, brandId: input.brandId,
    categoryId: input.categoryId, origin: input.origin, quantity: 0,
    listPrice: input.listPrice, salePrice: input.salePrice, vatRate: input.vatRate,
    images: input.images.map(({ url }) => ({ url })),
    attributes: input.attributes.map((attr) => ({
      attributeId: attr.attributeId,
      ...(attr.attributeValueId === undefined ? {} : { attributeValueId: attr.attributeValueId }),
      ...(attr.attributeValueIds === undefined ? {} : { attributeValueIds: [...attr.attributeValueIds] }),
      ...(attr.customAttributeValue === undefined ? {} : { customAttributeValue: attr.customAttributeValue }),
    })),
  };
  for (const key of ['dimensionalWeight', 'shipmentAddressId', 'returningAddressId'] as const) {
    if (input[key] !== undefined) mapped[key] = input[key];
  }
  if (input.deliveryOption) mapped.deliveryOption = { deliveryDuration: input.deliveryOption.deliveryDuration };
  return mapped;
}
