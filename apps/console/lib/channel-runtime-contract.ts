export type ChannelOperation = 'binding' | 'runtime-authorize' | 'runtime-pause' | 'queue-pause' | 'queue-retry' | 'queue-cancel';
export type ChannelPending = { format: 'channel-operation-v1'; companyId: string; actorId: string; operation: ChannelOperation; key: string; body: Record<string, unknown>; requestHash: string };
export type RuntimeState = { environment: 'stage' | 'production'; sellerId: string; credentialsConfigured: boolean; authorized: boolean; readsEnabled: boolean; writesEnabled: boolean; ordersEnabled: boolean; paused: boolean; productionConfirmed: boolean; version: number; reason: string | null };
export type RuntimeStatus = { available: boolean; bindingRequired: boolean; configurationActionsAllowed: boolean; identity: { companyId: string; environment: 'stage' | 'production'; sellerId: string } | null; state: RuntimeState | null; queue: { paused: boolean; counts: Record<string, number>; heartbeat: string | null; lastSuccess: string | null } };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const object = (raw: unknown): Record<string, unknown> => { if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Kanal yanıtı doğrulanamadı.'); return raw as Record<string, unknown>; };
const bool = (v: unknown) => { if (typeof v !== 'boolean') throw new Error('Kanal durumu doğrulanamadı.'); return v; };
const integer = (v: unknown) => { if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new Error('Kanal sürümü doğrulanamadı.'); return v; };
const id = (v: unknown) => { if (typeof v !== 'string' || !uuid.test(v)) throw new Error('Kanal kimliği doğrulanamadı.'); return v.toLowerCase(); };
const environment = (v: unknown): 'stage' | 'production' => { if (v !== 'stage' && v !== 'production') throw new Error('Kanal ortamı doğrulanamadı.'); return v; };
const seller = (v: unknown) => { if (typeof v !== 'string' || !/^[1-9][0-9]{0,18}$/.test(v)) throw new Error('Satıcı kimliği doğrulanamadı.'); return v; };
export function runtimeStatus(raw: unknown, companyId: string): RuntimeStatus {
  const value = object(raw), available = bool(value.available), bindingRequired = bool(value.bindingRequired), queue = object(value.queue);
  const binding = value.identity === null ? null : object(value.identity);
  const identity = binding ? { companyId: id(binding.companyId), environment: environment(binding.environment), sellerId: seller(binding.sellerId) } : null;
  if (identity && identity.companyId !== id(companyId) || bindingRequired !== (identity === null)) throw new Error('Kanal firma bağı uyuşmuyor.');
  let state: RuntimeState | null = null;
  if (value.state !== null) {
    const row = object(value.state);
    state = { environment: environment(row.environment), sellerId: seller(row.sellerId), credentialsConfigured: bool(row.credentialsConfigured), authorized: bool(row.authorized), readsEnabled: bool(row.readsEnabled), writesEnabled: bool(row.writesEnabled), ordersEnabled: bool(row.ordersEnabled), paused: bool(row.paused), productionConfirmed: bool(row.productionConfirmed), version: integer(row.version), reason: row.reason === null ? null : typeof row.reason === 'string' ? row.reason : null };
    if (!identity || state.environment !== identity.environment || state.sellerId !== identity.sellerId) throw new Error('Kanal erişiminin hesap bağı uyuşmuyor.');
  }
  if (available !== (state !== null)) throw new Error('Kanal erişim durumu doğrulanamadı.');
  const counts = object(queue.counts); for (const count of Object.values(counts)) integer(count);
  const timestamp = (v: unknown) => v === null ? null : typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : (() => { throw new Error('Eşitleme zamanı doğrulanamadı.'); })();
  return { available, bindingRequired, configurationActionsAllowed: value.configurationActionsAllowed === undefined ? false : bool(value.configurationActionsAllowed), identity, state, queue: { paused: bool(queue.paused), counts: counts as Record<string, number>, heartbeat: timestamp(queue.heartbeat), lastSuccess: timestamp(queue.lastSuccess) } };
}
export function operationPath(operation: ChannelOperation): string {
  const paths = { binding: '/settings/trendyol/binding', 'runtime-authorize': '/settings/trendyol/runtime/authorize', 'runtime-pause': '/settings/trendyol/runtime/pause', 'queue-pause': '/sync/pause', 'queue-retry': '/sync/jobs/batch-retry', 'queue-cancel': '/sync/jobs/batch-cancel' };
  if (!Object.hasOwn(paths, operation)) throw new Error('Kanal işlemi geçersiz.'); return paths[operation];
}
function canonical(value: unknown): unknown { if (Array.isArray(value)) return value.map(canonical); if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a],[b]) => a.localeCompare(b)).map(([k,v]) => [k, canonical(v)])); return value; }
export async function operationHash(body: Record<string, unknown>): Promise<string> { return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(canonical(body))))), v => v.toString(16).padStart(2,'0')).join(''); }
export function operationBody(operation: ChannelOperation, raw: unknown): Record<string, unknown> {
  operationPath(operation); const body = object(raw);
  const exact = (keys: string[]) => { if (Object.keys(body).some(k => !keys.includes(k))) throw new Error('İşlem kaydı beklenmeyen alan içeriyor.'); };
  if (operation === 'binding') { exact(['version','environment','sellerId','reviewedPermanentBinding']); if (body.version !== 0 || body.reviewedPermanentBinding !== true) throw new Error('Kalıcı hesap bağı açıkça gözden geçirilmeli.'); environment(body.environment); seller(body.sellerId); }
  else if (operation === 'runtime-authorize') {
    exact(['version','readsEnabled','writesEnabled','ordersEnabled','cutoverAt','reviewedAccount','reviewedExternalAccess','reviewedLiveWrites','reviewedOrderStockEffects']); integer(body.version);
    for (const k of ['readsEnabled','writesEnabled','ordersEnabled','reviewedLiveWrites','reviewedOrderStockEffects']) bool(body[k]);
    if (body.reviewedAccount !== true || body.reviewedExternalAccess !== true || (body.writesEnabled || body.ordersEnabled) && !body.readsEnabled || body.writesEnabled && !body.reviewedLiveWrites || body.ordersEnabled && (!body.reviewedOrderStockEffects || !Number.isSafeInteger(body.cutoverAt) || Number(body.cutoverAt) < 0 || Number(body.cutoverAt) > Date.now())) throw new Error('Kanal erişim kapsamı ve stok kesimi açıkça gözden geçirilmeli.');
  } else if (operation === 'runtime-pause' || operation === 'queue-pause') { exact(['paused']); bool(body.paused); }
  else { exact(['ids']); if (!Array.isArray(body.ids) || !body.ids.length || body.ids.length > 500) throw new Error('Geçerli iş seçimi gerekli.'); const ids = body.ids.map(id); if (new Set(ids).size !== ids.length) throw new Error('Aynı iş iki kez seçilemez.'); }
  return body;
}
export function pendingOperation(raw: unknown, actorId: string, companyId: string): ChannelPending {
  const value = object(raw); if (value.format !== 'channel-operation-v1' || value.actorId !== id(actorId) || value.companyId !== id(companyId) || typeof value.requestHash !== 'string' || !/^[0-9a-f]{64}$/.test(value.requestHash)) throw new Error('Bekleyen kanal işlemi bu oturuma ait değil.');
  const operation = value.operation as ChannelOperation, body = operationBody(operation, value.body);
  return { format: 'channel-operation-v1', actorId: id(value.actorId), companyId: id(value.companyId), key: id(value.key), operation, body, requestHash: value.requestHash };
}
export function operationOutcome(raw: unknown, pending: ChannelPending): Record<string, unknown> {
  const result = object(raw), body = pending.body;
  if (result.providerContacted !== false) throw new Error('İşlem makbuzu doğrulanamadı.');
  if (pending.operation === 'binding') { if (result.version !== 1 || result.companyId !== pending.companyId || result.environment !== body.environment || result.sellerId !== body.sellerId || result.writesEnabled !== false || typeof result.restartRequired !== 'boolean' || typeof result.created !== 'boolean') throw new Error('Hesap bağı makbuzu uyuşmuyor.'); }
  else if (pending.operation === 'runtime-authorize') { if (result.version !== Number(body.version)+1 || result.authorized !== true || result.paused !== false) throw new Error('Kanal onayı makbuzu uyuşmuyor.'); }
  else if (pending.operation === 'runtime-pause' || pending.operation === 'queue-pause') { if (result.paused !== body.paused) throw new Error('Duraklatma makbuzu uyuşmuyor.'); }
  else {
    const ids = body.ids as string[], items = result.items;
    if (!Array.isArray(items) || result.requested !== ids.length || items.length !== ids.length || Number(result.accepted)+Number(result.rejected) !== ids.length || result.action !== (pending.operation === 'queue-retry' ? 'retry' : 'cancel') || result.recordsDeleted !== false) throw new Error('Toplu işlem makbuzu uyuşmuyor.');
    const observed = items.map(v => id(object(v).id)); if (new Set(observed).size !== ids.length || observed.some(v => !ids.includes(v))) throw new Error('Toplu işlem başka işlere ait.');
  }
  return result;
}
export function operationReceipt(raw: unknown, pending: ChannelPending): Record<string, unknown> | null {
  const value = object(raw); if (value.operation !== pending.operation || value.key !== pending.key || value.companyId !== pending.companyId) throw new Error('İşlem okumasının kimliği uyuşmuyor.');
  if (value.state === 'unconfirmed') return null;
  if (value.state !== 'committed' || value.requestHash !== pending.requestHash) throw new Error('İşlem okuması asıl niyetle uyuşmuyor.');
  return operationOutcome(value.result, pending);
}
