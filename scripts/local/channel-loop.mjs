/** Own no ports or subprocesses. The API lifetime owns this bounded loop.
 * A missing/default-off capability performs no provider operation or mutation.
 */
export function startChannelLoop({ runtime, orders, sync, interval = 5000 }) {
  if (!runtime || !orders || !sync || !Number.isSafeInteger(interval) || interval < 5000) throw new Error('CHANNEL_LOOP_CONFIGURATION_INVALID');
  let stopping = false, timer, wake;
  const done = (async () => {
    while (!stopping) {
      try {
        const state = await runtime.status();
        if (!stopping && state.ordersEnabled) await orders.tick();
        if (!stopping && state.readsEnabled) await sync.tick();
      } catch {
        // No raw transport error, provider payload, credential or customer data.
        process.stderr.write('Kanal döngüsü tamamlanamadı; erişim ve kuyruk durumunu kontrol edin.\n');
      }
      if (!stopping) await new Promise(resolve => { wake = resolve; timer = setTimeout(resolve, interval); });
    }
  })();
  return { async stop() { stopping = true; clearTimeout(timer); wake?.(); await done; } };
}
