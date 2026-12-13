export function localRecoveryUrl(raw: unknown, currentOrigin: string): string {
  try {
    if (typeof raw !== 'string') throw new Error();
    const current = new URL(currentOrigin), target = new URL(raw);
    if (!['http:', 'https:'].includes(current.protocol) || !['localhost', '127.0.0.1'].includes(current.hostname)
      || target.protocol !== current.protocol || target.hostname !== 'localhost' || !/^[0-9]{4,5}$/.test(target.port)
      || Number(target.port) < 1024 || Number(target.port) > 65535 || target.username || target.password || target.pathname !== '/' || target.search || target.hash) throw new Error();
    return target.origin;
  } catch { throw new Error('Yerel kurtarma adresi doğrulanamadı.'); }
}
