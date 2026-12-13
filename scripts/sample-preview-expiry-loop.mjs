export function createExpirationLoop({ inspect, expire, close, onExpired = () => {}, intervalMs = 5000 }) {
  if ([inspect, expire, close, onExpired].some(value => typeof value !== 'function') || !Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > 60000) throw new Error('Invalid expiration loop contract.');
  let stopped = false, timer, wake;
  const completion = (async () => {
    try {
      while (!stopped) {
        await inspect();
        if (stopped) break;
        const expired = await expire();
        if (expired) onExpired(expired);
        if (!stopped) await new Promise(resolve => {
          wake = () => { clearTimeout(timer); wake = undefined; resolve(); };
          timer = setTimeout(wake, intervalMs);
        });
      }
    } finally { clearTimeout(timer); await close(); }
  })();
  // Attach a rejection observer immediately; callers still receive the original failure.
  completion.catch(() => {});
  return { completion, async shutdown() { stopped = true; clearTimeout(timer); wake?.(); await completion; } };
}
