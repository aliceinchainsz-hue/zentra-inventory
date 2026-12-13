import { csrfHeaders } from './api.ts';
export type Binding = { companyId: string; sellerId: string; environment: 'stage' | 'production' };
export type EntryStatus = { available: false; companyId: string } | (Binding & { available: true; configured: boolean; version: number; pending: boolean });
export type Challenge = Binding & { challengeId: string; expiresAt: string; version: number;action:'store'|'revoke' };
export type EntryReceipt = Binding & { challengeId: string; version: number;action:'store'|'revoke'; configured: boolean; writesEnabled: false; providerContacted: false };
const uuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const version = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const object = (v: unknown): Record<string, unknown> => { if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('INVALID_ENTRY_REPLY'); return v as Record<string, unknown>; };
const same = (v: Record<string, unknown>, b: Binding) => v.companyId === b.companyId && v.sellerId === b.sellerId && v.environment === b.environment;
export function entryStatus(raw: unknown, companyId: string): EntryStatus {
  const v = object(raw); if (!uuid(companyId) || v.companyId !== companyId) throw new Error('INVALID_ENTRY_REPLY');
  if (v.available === false && v.reason === 'SECURE_ENTRY_NOT_CONFIGURED') return { available: false, companyId };
  if (v.available !== true || typeof v.sellerId !== 'string' || !/^[1-9][0-9]{0,18}$/.test(v.sellerId) || !['stage','production'].includes(String(v.environment)) || typeof v.configured !== 'boolean' || !version(v.version) || typeof v.pending !== 'boolean' || v.writesEnabled !== false || v.providerContacted !== false) throw new Error('INVALID_ENTRY_REPLY');
  return { available: true, companyId, sellerId: v.sellerId, environment: v.environment as Binding['environment'], configured: v.configured, version: v.version, pending: v.pending };
}
export function entryChallenge(raw: unknown, b: Binding & { version: number;action?:'store'|'revoke' }): Challenge {
  const v = object(raw), remaining = typeof v.expiresAt === 'string' ? Date.parse(v.expiresAt) - Date.now() : NaN;
  if (!same(v, b) || !uuid(v.challengeId) || v.version !== b.version || v.action!==(b.action??'store') || !(remaining > 0 && remaining <= 300_000)) throw new Error('INVALID_ENTRY_REPLY');
  return { companyId:b.companyId,sellerId:b.sellerId,environment:b.environment,version:b.version,action:b.action??'store', challengeId: v.challengeId, expiresAt: v.expiresAt as string };
}
export function entryReceipt(raw: unknown, c: Challenge): EntryReceipt {
  const v = object(raw);
  if (!uuid(c.companyId) || !uuid(c.challengeId) || !/^[1-9][0-9]{0,18}$/.test(c.sellerId) || !['stage','production'].includes(c.environment) || !version(c.version) || !['store','revoke'].includes(c.action) || !Number.isFinite(Date.parse(c.expiresAt)) || !same(v, c) || v.challengeId !== c.challengeId || v.version !== c.version + 1 || v.action!==c.action || v.configured !== (c.action==='store') || v.writesEnabled !== false || v.providerContacted !== false) throw new Error('INVALID_ENTRY_REPLY');
  return { companyId: c.companyId, sellerId: c.sellerId, environment: c.environment, challengeId: c.challengeId, version: c.version + 1,action:c.action, configured: c.action==='store', writesEnabled: false, providerContacted: false };
}
export function secureEntryOrigin(base: string, origin: string, secureContext: boolean): boolean {
  try { const target = new URL(base, origin), page = new URL(origin); return secureContext && page.protocol === 'https:' && target.protocol === 'https:' && target.origin === page.origin && !target.username && !target.password && !target.search && !target.hash && target.pathname === '/api'; } catch { return false; }
}
export class EntryRequestError extends Error { readonly status:number;constructor(status: number) { super('CREDENTIAL_ENTRY_REQUEST_FAILED');this.status=status; } }
// Never use the generic API error text for secret requests. Do not retain bodies,
// log responses, follow redirects or persist secrets in a mutation journal.
export async function entryRequest(path: string, body?: unknown, signal?: AbortSignal, fetcher: typeof fetch = fetch) {
  const base = process.env.NEXT_PUBLIC_API_URL ?? '/api';
  if (!secureEntryOrigin(base, location.origin, window.isSecureContext)) throw new EntryRequestError(0);
  const controller = new AbortController(), abort = () => controller.abort(), timer = setTimeout(abort, 15_000);
  signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort();
  try {
    const response = await fetcher(new URL(`${base}/settings/trendyol/credential-entry${path}`, location.origin), { method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal, headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json', ...csrfHeaders() }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!response.ok) throw new EntryRequestError(response.status);
    return await response.json();
  } catch (error) { throw new EntryRequestError(error instanceof EntryRequestError ? error.status : 0); }
  finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}
