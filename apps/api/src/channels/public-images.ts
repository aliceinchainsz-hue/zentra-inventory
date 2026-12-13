import { isIP } from 'node:net';

/** Reject known non-public destinations before asking the provider to fetch an
 * image. A syntactically public hostname is not a proof of DNS, TLS or hosting
 * availability; the separately approved external readback must verify that.
 */
export function publicHttpsImage(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value), host = url.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || !host) return false;
    if (host === 'localhost' || ['.localhost', '.local', '.internal', '.invalid', '.test', '.onion'].some(suffix => host.endsWith(suffix))) return false;
    if (isIP(host) === 4) {
      const [a, b, c] = host.split('.').map(Number);
      if (a === 0 || a === 10 || a === 127 || a >= 224 || a === 100 && b >= 64 && b <= 127 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 || a === 192 && (b === 168 || b === 0 && (c === 0 || c === 2)) || a === 198 && (b === 18 || b === 19 || b === 51 && c === 100) || a === 203 && b === 0 && c === 113) return false;
    } else if (isIP(host) === 6) {
      // Public DNS names remain supported for IPv6 hosts. Literal IPv6 addresses
      // are not accepted because mapped/transition private ranges are ambiguous.
      return false;
    } else if (!host.includes('.')) return false;
    return true;
  } catch { return false; }
}
