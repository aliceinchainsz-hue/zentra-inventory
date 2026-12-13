import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

export const LIMITS = Object.freeze({ manifestBytes: 4 * 1024 * 1024, mediaBytes: 10 * 1024 * 1024, products: 2000, variants: 20000, media: 20000, capacityBytes: 512 * 1024 * 1024, clockSkewSeconds: 300 });
export const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export const HEX = /^[a-f0-9]{64}$/;
export const MEDIA_PATH = /^\/images\/([a-f0-9]{64})\.(png|jpg)$/;
export class ReplicaError extends Error { constructor(code, status = 400) { super(code); this.code = code; this.status = status; } }
export const fail = (code, status) => { throw new ReplicaError(code, status); };
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export function exact(value, keys) { return object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)); }
const integer = (value, minimum, maximum = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= minimum && value <= maximum;
export const hasUnsafeText = (value, multiline = false) => [...value].some(character => { const code = character.codePointAt(0); return code < 32 && (!multiline || ![9, 10, 13].includes(code)) || code === 127 || code >= 0x202a && code <= 0x202e || code >= 0x2066 && code <= 0x2069; });
const text = (value, maximum, allowEmpty = false) => typeof value === 'string' && value.length <= maximum && (allowEmpty || value.trim().length > 0) && !hasUnsafeText(value);
const description = value => typeof value === 'string' && value.length <= 30000 && !hasUnsafeText(value, true);
export const isoDate = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
export function canonicalBytes(value) {
  const sorted = entry => Array.isArray(entry) ? entry.map(sorted) : object(entry) ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, sorted(entry[key])])) : entry;
  return Buffer.from(JSON.stringify(sorted(value)), 'utf8');
}
export function binding(value) { if (!exact(value, ['companyId', 'publicationId']) || !UUID.test(value.companyId) || !UUID.test(value.publicationId)) fail('BINDING_INVALID'); return value; }
export function publicOrigin(raw) {
  if (typeof raw !== 'string' || raw.length > 2048) fail('PUBLIC_ORIGIN_INVALID');
  let url; try { url = new URL(raw); } catch { fail('PUBLIC_ORIGIN_INVALID'); }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/' || url.port || isIP(host) || host.includes(':') || !host.includes('.') || /\.(?:localhost|local|internal|invalid|test|onion)$/.test(host)) fail('PUBLIC_ORIGIN_INVALID');
  return url.origin; // Syntax only. Ownership, DNS, TLS and reachability require a later approved deployment check.
}
export const mediaPath = media => `/images/${media.sha256}.${media.mime === 'image/png' ? 'png' : 'jpg'}`;
export function validateManifest(value, expectedBinding, now = Date.now(), { historical = false } = {}) {
  binding(expectedBinding);
  if (!exact(value, ['format', 'companyId', 'publicationId', 'revision', 'generatedAt', 'contact', 'products', 'media']) || value.format !== 'zentra-public-catalog-v1' || value.companyId !== expectedBinding.companyId || value.publicationId !== expectedBinding.publicationId || !integer(value.revision, 1) || !isoDate(value.generatedAt) || !historical && Date.parse(value.generatedAt) > now + 60000) fail('MANIFEST_INVALID');
  if (!(exact(value.contact, ['mode']) && value.contact.mode === 'disabled') && !(exact(value.contact, ['mode', 'number']) && value.contact.mode === 'whatsapp' && typeof value.contact.number === 'string' && /^[1-9][0-9]{7,14}$/.test(value.contact.number))) fail('CONTACT_INVALID');
  if (!Array.isArray(value.products) || value.products.length > LIMITS.products || !Array.isArray(value.media) || value.media.length > LIMITS.media) fail('MANIFEST_LIMIT');
  const media = new Map(), productIds = new Set(), variantIds = new Set(); let count = 0;
  for (const item of value.media) {
    if (!exact(item, ['sha256', 'mime', 'bytes']) || !HEX.test(item.sha256) || !['image/png', 'image/jpeg'].includes(item.mime) || !integer(item.bytes, 1, LIMITS.mediaBytes) || media.has(item.sha256)) fail('MEDIA_DESCRIPTOR_INVALID');
    media.set(item.sha256, item);
  }
  for (const product of value.products) {
    if (!exact(product, ['id', 'name', 'description', 'brand', 'category', 'modelCode', 'images', 'status', 'websitePublished', 'variants']) || !UUID.test(product.id) || productIds.has(product.id) || product.status !== 'active' || product.websitePublished !== true || !text(product.name, 100) || !description(product.description) || !text(product.brand, 100, true) || !text(product.category, 200, true) || !text(product.modelCode, 40) || !Array.isArray(product.images) || product.images.length > 8 || new Set(product.images).size !== product.images.length || !Array.isArray(product.variants) || !product.variants.length || product.variants.length > 200) fail('PUBLIC_PRODUCT_INVALID');
    productIds.add(product.id);
    for (const path of product.images) {
      const match = typeof path === 'string' && MEDIA_PATH.exec(path), descriptor = match && media.get(match[1]);
      if (!descriptor || mediaPath(descriptor) !== path) fail('PRODUCT_MEDIA_UNDECLARED');
    }
    for (const variant of product.variants) {
      if (!exact(variant, ['id', 'sku', 'barcode', 'options', 'priceCents', 'listPriceCents', 'vatRate', 'origin', 'available']) || !UUID.test(variant.id) || variantIds.has(variant.id) || !text(variant.sku, 100) || !text(variant.barcode, 40) || !object(variant.options) || Object.keys(variant.options).length > 20 || Object.keys(variant.options).some(key => !text(key, 40)) || Object.values(variant.options).some(value => !text(value, 100, true)) || !integer(variant.priceCents, 1) || !integer(variant.listPriceCents, variant.priceCents) || typeof variant.vatRate !== 'number' || ![0, 1, 10, 20].includes(variant.vatRate) || !/^[A-Z]{2}$/.test(variant.origin) || !integer(variant.available, 0)) fail('PUBLIC_VARIANT_INVALID');
      variantIds.add(variant.id); if (++count > LIMITS.variants) fail('MANIFEST_LIMIT');
    }
  }
  return value;
}
export function parseManifest(bytes, expectedBinding, now, options) {
  if (!Buffer.isBuffer(bytes) || bytes.length > LIMITS.manifestBytes) fail('MANIFEST_LIMIT', 413);
  let value; try { value = JSON.parse(bytes.toString('utf8')); } catch { fail('MANIFEST_JSON_INVALID'); }
  validateManifest(value, expectedBinding, now, options);
  if (!canonicalBytes(value).equals(bytes)) fail('MANIFEST_NOT_CANONICAL');
  return value;
}
export function signatureInput({ method, path, companyId, publicationId, timestamp, digest, bytes }) {
  return ['ZENTRA-PUBLIC-SITE-V1', method, path, companyId, publicationId, String(timestamp), digest, String(bytes)].join('\n');
}
export function hmacSigner(secret) {
  if (!Buffer.isBuffer(secret) || secret.length < 32 || secret.length > 4096) fail('SIGNING_KEY_INVALID');
  const key = Buffer.from(secret); let closed = false;
  const sign = message => { if (closed) fail('SIGNER_CLOSED'); return createHmac('sha256', key).update(message).digest('hex'); };
  sign.destroy = () => { closed = true; key.fill(0); }; return sign;
}
export async function signedHeaders({ method, path, body, scope, signer, now = Date.now() }) {
  binding(scope); const digest = sha256(body), timestamp = Math.floor(now / 1000);
  const signature = await signer(signatureInput({ method, path, ...scope, timestamp, digest, bytes: body.length }));
  if (typeof signature !== 'string' || !HEX.test(signature)) fail('SIGNER_RESULT_INVALID');
  return { 'X-Zentra-Company-Id': scope.companyId, 'X-Zentra-Publication-Id': scope.publicationId, 'X-Zentra-Timestamp': String(timestamp), 'X-Zentra-Content-SHA256': digest, Authorization: `ZENTRA-HMAC-SHA256 ${signature}`, 'Content-Length': String(body.length) };
}
export function authenticate({ method, path, headers, bytes, scope, signer, now }) {
  const timestamp = headers['x-zentra-timestamp'], digest = headers['x-zentra-content-sha256'], auth = headers.authorization;
  if (headers['x-zentra-company-id'] !== scope.companyId || headers['x-zentra-publication-id'] !== scope.publicationId || typeof timestamp !== 'string' || !/^[0-9]{1,13}$/.test(timestamp) || !Number.isSafeInteger(Number(timestamp)) || Math.abs(Math.floor(now / 1000) - Number(timestamp)) > LIMITS.clockSkewSeconds || typeof digest !== 'string' || !HEX.test(digest) || typeof auth !== 'string' || !/^ZENTRA-HMAC-SHA256 [a-f0-9]{64}$/.test(auth)) fail('INGEST_UNAUTHORIZED', 401);
  const expected = signer(signatureInput({ method, path, ...scope, timestamp, digest, bytes }));
  if (typeof expected !== 'string' || !HEX.test(expected) || !timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(auth.slice(15), 'hex'))) fail('INGEST_UNAUTHORIZED', 401);
  return digest;
}
function crc32(bytes) { let crc = 0xffffffff; for (const byte of bytes) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); } return (crc ^ 0xffffffff) >>> 0; }
export function validateImage(bytes, mime) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > LIMITS.mediaBytes) fail('MEDIA_LIMIT', 413);
  const dimensions = (width, height) => { if (!integer(width, 1, 12000) || !integer(height, 1, 12000) || width * height > 24000000) fail('MEDIA_DIMENSIONS_INVALID'); };
  if (mime === 'image/png') {
    if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) fail('MEDIA_FORMAT_INVALID');
    let offset = 8, first = true, data = false, ended = false;
    while (offset + 12 <= bytes.length) {
      const length = bytes.readUInt32BE(offset), end = offset + length + 12;
      if (end > bytes.length) fail('MEDIA_FORMAT_INVALID');
      const type = bytes.toString('ascii', offset + 4, offset + 8);
      if (!/^[A-Za-z]{4}$/.test(type) || bytes.readUInt32BE(end - 4) !== crc32(bytes.subarray(offset + 4, end - 4))) fail('MEDIA_FORMAT_INVALID');
      if (first) { if (type !== 'IHDR' || length !== 13) fail('MEDIA_FORMAT_INVALID'); dimensions(bytes.readUInt32BE(offset + 8), bytes.readUInt32BE(offset + 12)); const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] }; if (!depths[bytes[offset + 17]]?.includes(bytes[offset + 16]) || bytes[offset + 18] !== 0 || bytes[offset + 19] !== 0 || ![0, 1].includes(bytes[offset + 20])) fail('MEDIA_FORMAT_INVALID'); }
      else if (type === 'IHDR') fail('MEDIA_FORMAT_INVALID');
      if (type === 'IDAT' && length > 0) data = true;
      if (type === 'IEND') { if (length !== 0 || end !== bytes.length) fail('MEDIA_FORMAT_INVALID'); ended = true; }
      offset = end; first = false;
    }
    if (!ended || !data || offset !== bytes.length) fail('MEDIA_FORMAT_INVALID');
  } else if (mime === 'image/jpeg') {
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) fail('MEDIA_FORMAT_INVALID');
    let offset = 2, frame = false, scan = false;
    while (offset < bytes.length - 2) {
      if (bytes[offset++] !== 0xff) fail('MEDIA_FORMAT_INVALID');
      while (bytes[offset] === 0xff) offset++;
      const marker = bytes[offset++];
      if (scan && (marker === 0 || marker >= 0xd0 && marker <= 0xd7)) continue;
      if (marker === 0xd9) break;
      if (offset + 2 > bytes.length) fail('MEDIA_FORMAT_INVALID');
      const size = bytes.readUInt16BE(offset); if (size < 2 || offset + size > bytes.length - 2) fail('MEDIA_FORMAT_INVALID');
      if ([0xc0, 0xc1, 0xc2].includes(marker)) { if (size < 8 || ![8, 12].includes(bytes[offset + 2]) || !integer(bytes[offset + 7], 1, 4) || size !== 8 + 3 * bytes[offset + 7]) fail('MEDIA_FORMAT_INVALID'); dimensions(bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)); frame = true; }
      if (marker === 0xda && (!frame || size < 6 || !integer(bytes[offset + 2], 1, 4) || size !== 6 + 2 * bytes[offset + 2])) fail('MEDIA_FORMAT_INVALID');
      offset += size;
      if (marker === 0xda) { scan = true; while (offset < bytes.length - 2 && (bytes[offset] !== 0xff || bytes[offset + 1] === 0 || bytes[offset + 1] >= 0xd0 && bytes[offset + 1] <= 0xd7)) offset += bytes[offset] === 0xff ? 2 : 1; }
    }
    if (!frame || !scan || offset !== bytes.length - 2) fail('MEDIA_FORMAT_INVALID');
  } else fail('MEDIA_FORMAT_INVALID');
  return true; // Structural bounds only; this service does not decode/re-encode user photos.
}
