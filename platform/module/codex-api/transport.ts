import { isIP } from 'node:net';

/** Validate literal addresses when saving a direct provider URL. */
export function publicAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224
      || a === 100 && b >= 64 && b <= 127 || a === 169 && b === 254
      || a === 172 && b >= 16 && b <= 31 || a === 192 && (b === 168 || b === 0 || b === 2 || b === 88 && c === 99)
      || a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)
      || a === 203 && b === 0 && c === 113);
  }
  if (isIP(address) !== 6) return false;
  const normalized = new URL(`https://[${address}]`).hostname;
  return /^\[[23][0-9a-f]{3}:/i.test(normalized)
    && !/^\[2001:(?:[0-9a-f]{1,2}:|1[0-9a-f]{2}:|db8:)/i.test(normalized)
    && !/^\[(?:2002|3ffe|3fff):/i.test(normalized);
}

export function normalizeBaseUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048) throw new Error('Base URL 无效');
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
    || url.port && url.port !== '443') throw new Error('Base URL 必须为无凭据、查询参数的 HTTPS 地址（443）');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || isIP(host) && !publicAddress(host)) throw new Error('不允许访问本机或保留网络地址');
  return url.href.replace(/\/+$/, '');
}
