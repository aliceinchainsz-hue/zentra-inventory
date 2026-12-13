'use client';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../lib/api';
import {secureEntryOrigin} from '../lib/credential-entry';
import { operationBody, operationHash, operationOutcome, operationPath, operationReceipt, pendingOperation, type ChannelOperation, type ChannelPending } from '../lib/channel-runtime-contract';

export function useChannelOperation({ actorId, companyId, isCurrent, onUnauthorized, onChanged, onPendingChange }: { actorId: string; companyId: string; isCurrent: () => boolean; onUnauthorized: () => void; onChanged: () => void | Promise<void>; onPendingChange?: (pending: boolean) => void }) {
  const [pending, setPending] = useState<ChannelPending | null>(null), [busy, setBusy] = useState(false), [blocked, setBlocked] = useState(false), [message, setMessage] = useState('');
  const flight = useRef(false), mounted = useRef(false), abort = useRef<AbortController | null>(null);
  const callbacks = useRef({ isCurrent, onUnauthorized, onChanged }); callbacks.current = { isCurrent, onUnauthorized, onChanged };
  const storageKey = `inventory.channel-operation.${companyId}.${actorId}`;
  const owner = () => mounted.current && callbacks.current.isCurrent();
  useEffect(() => { onPendingChange?.(Boolean(pending) || blocked || busy); }, [pending, blocked, busy, onPendingChange]);
  useEffect(() => {
    mounted.current = true; setPending(null); setBlocked(false); setMessage('');
    try { const raw = sessionStorage.getItem(storageKey); if (raw) { setPending(pendingOperation(JSON.parse(raw), actorId, companyId)); setMessage('Önceki işlemin sonucunu salt okunur kontrol edin. Yeni işlem başlatılmadı.'); } }
    catch { setBlocked(true); setMessage('Bekleyen işlem kaydı doğrulanamadı. Yeni erişim veya kuyruk işlemi göndermeden yönetici incelemesi gerekli.'); }
    return () => { mounted.current = false; abort.current?.abort(); };
  }, [actorId, companyId, storageKey]);
  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (flight.current || !owner() || blocked) return; flight.current = true; setBusy(true); const controller = new AbortController(); abort.current = controller;
    try { await action(controller.signal); }
    catch (error) { if (!owner()) return; if (error instanceof ApiError && error.status === 401) { callbacks.current.onUnauthorized(); return; } setMessage(error instanceof Error ? error.message : 'İşlem doğrulanamadı. Bekleyen referans korunuyor.'); }
    finally { flight.current = false; if (owner()) setBusy(false); }
  }
  async function complete(value: ChannelPending, raw: unknown) {
    operationOutcome(raw, value); if (!owner()) return;
    const stored = sessionStorage.getItem(storageKey); if (!stored || pendingOperation(JSON.parse(stored), actorId, companyId).key !== value.key) throw new Error('İşlem kaydı değişti; yeni işlem göndermeyin.');
    sessionStorage.removeItem(storageKey); setPending(null); setMessage('Yerel işlem makbuzu doğrulandı. Kanalın dış sonucu ayrıca doğrulanır.'); await callbacks.current.onChanged();
  }
  const execute = (operation: ChannelOperation, raw: Record<string, unknown>) => run(async signal => {
    if(!secureEntryOrigin(process.env.NEXT_PUBLIC_API_URL??'/api',location.origin,window.isSecureContext))throw new Error('Kanal yapılandırması için aynı güvenli HTTPS adresini kullanın.');
    if (pending || sessionStorage.getItem(storageKey)) throw new Error('Önce bekleyen işlemin sonucunu kontrol edin.');
    const body = operationBody(operation, raw), requestHash = await operationHash(body); if (!owner()) return;
    if (sessionStorage.getItem(storageKey)) throw new Error('Başka bir kanal işlemi bekliyor.');
    const value: ChannelPending = { format: 'channel-operation-v1', actorId, companyId, operation, body, key: crypto.randomUUID(), requestHash };
    sessionStorage.setItem(storageKey, JSON.stringify(value)); setPending(value);
    const result = await api<unknown>(operationPath(operation), { method: 'POST', body, idempotencyKey: value.key, signal }); await complete(value, result);
  });
  const check = () => run(async signal => { if (!pending) return; const result = operationReceipt(await api<unknown>(`/settings/trendyol/operations/${pending.operation}/${pending.key}`, { signal }), pending); if (result) await complete(pending, result); else if (owner()) setMessage('İşlem henüz doğrulanmadı. Aynı niyet ve aynı anahtarla yeniden gönderebilirsiniz; yeni anahtar oluşturulmaz.'); });
  const retry = () => run(async signal => { if (!pending) return;if(!secureEntryOrigin(process.env.NEXT_PUBLIC_API_URL??'/api',location.origin,window.isSecureContext))throw new Error('Kanal yapılandırması için aynı güvenli HTTPS adresini kullanın.'); const result = await api<unknown>(operationPath(pending.operation), { method: 'POST', body: pending.body, idempotencyKey: pending.key, signal }); await complete(pending, result); });
  return { pending, busy, blocked, message, execute, check, retry, setMessage };
}
