// Turns a failed API response into a Turkish message for the console. Readable server messages are kept as
// they are (the API already answers in Turkish and components translate known codes from ApiError.code).
// Framework defaults in English, empty bodies and raw machine codes become a status-based message; a raw
// code is kept as a short detail so support can still trace it.
const RAW_CODE = /^[A-Z][A-Z0-9_]{2,}$/;
const FRAMEWORK_DEFAULTS = new Set([
  'bad request', 'unauthorized', 'forbidden', 'forbidden resource', 'not found', 'conflict', 'payload too large',
  'unprocessable entity', 'too many requests', 'throttlerexception: too many requests', 'internal server error',
  'bad gateway', 'service unavailable', 'gateway timeout',
]);

export function statusMessage(status: number): string {
  if (status === 400) return 'İstek geçersiz. Alanları kontrol edip yeniden deneyin.';
  if (status === 401) return 'Oturumunuz sona erdi. Yeniden giriş yapın.';
  if (status === 403) return 'Bu işlem için yetkiniz yok.';
  if (status === 404) return 'İstenen kayıt bulunamadı.';
  if (status === 409) return 'Kayıt başka bir işlemle değişti. Güncel bilgiyi yenileyip yeniden deneyin.';
  if (status === 413) return 'Gönderilen veri çok büyük.';
  if (status === 429) return 'Çok fazla istek gönderildi. Biraz bekleyip yeniden deneyin.';
  if (status >= 500) return 'Sunucu işlemi tamamlayamadı. Sonucu kontrol edip gerekirse yeniden deneyin.';
  return 'İşlem tamamlanamadı.';
}

/** Message for a non-2xx response body. fallback replaces the generic text when the caller has a better one. */
export function apiErrorMessage(status: number, body: unknown, fallback?: string): string {
  const raw = body && typeof body === 'object' ? (body as { message?: unknown }).message : undefined;
  const text = typeof raw === 'string' ? raw.trim() : Array.isArray(raw) ? raw.filter(v => typeof v === 'string').join(' · ').trim() : '';
  const generic = fallback ?? statusMessage(status);
  if (!text || FRAMEWORK_DEFAULTS.has(text.toLowerCase())) return generic;
  if (RAW_CODE.test(text)) return generic + ' (Kod: ' + text + ')';
  return text;
}
