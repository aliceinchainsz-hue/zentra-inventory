// Store only hashes and operation keys. Never persist form bodies or credentials.
const storageKey = 'zentra.console.operations.v1';
type Entry = { key: string };
type Entries = Record<string, Entry>;
const volatile = new Map<string, Entry>();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isRecoverableMutation = (path: string) => path === '/products' || /^\/(?:products\/[^/]+\/(?:publish|archive|variants)|inventory\/[^/]+\/(?:adjust|allocate|safety))$/.test(path);
function readEntries(): Entries {
  const raw = sessionStorage.getItem(storageKey);
  if (!raw) return {};
  const entries: unknown = JSON.parse(raw);
  if (!entries || typeof entries !== 'object' || Array.isArray(entries) || Object.entries(entries).some(([signature, value]) => !/^[a-f0-9]{64}$/.test(signature) || !value || typeof value !== 'object' || !('key' in value) || typeof value.key !== 'string' || !uuid.test(value.key))) throw new Error('İşlem kurtarma kaydı okunamadı. Yeni stok işlemi göndermeden önce son hareketleri kontrol edin.');
  return entries as Entries;
}
export async function operationSignature(actorId: string, method: string, path: string, body: unknown) {
  const variantPath=/^\/products\/([^/]+)\/variants$/.exec(path);
  if(method==='POST'&&variantPath&&body&&typeof body==='object'&&!Array.isArray(body)){
    const {version:_version,...intent}=body as Record<string,unknown>;
    const canonical=(value:unknown):unknown=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,item])=>[key,canonical(item)])):value;
    body=canonical(intent);
    if(uuid.test(actorId))actorId=actorId.toLowerCase();
    if(uuid.test(variantPath[1]))path=`/products/${variantPath[1].toLowerCase()}/variants`;
  }
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([actorId, method, path, body])));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}
export function operationKey(signature: string, recoverable: boolean) {
  if (!recoverable) {
    const entry = volatile.get(signature) ?? { key: crypto.randomUUID() };
    volatile.set(signature, entry);
    return entry.key;
  }
  try {
    const entries = readEntries();
    const entry = entries[signature] ?? { key: crypto.randomUUID() };
    entries[signature] = entry;
    // Persist before dispatch. If storage is unavailable no mutation is sent.
    sessionStorage.setItem(storageKey, JSON.stringify(entries));
    return entry.key;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('İşlem kurtarma')) throw error;
    throw new Error('Güvenli işlem kaydı tarayıcıda saklanamadı; işlem gönderilmedi. Bu site için oturum depolamasını etkinleştirip yeniden deneyin.');
  }
}
export function completeOperation(signature: string, recoverable: boolean) {
  volatile.delete(signature);
  if (!recoverable) return;
  const entries = readEntries();
  delete entries[signature];
  sessionStorage.setItem(storageKey, JSON.stringify(entries));
}
