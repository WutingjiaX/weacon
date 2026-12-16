import 'server-only';
import http from 'node:http';

/**
 * Weacon → agent 出站请求的代理感知封装。
 *
 * 这里只针对「明文 http:// + JSON body」这一种固定形态做代理转发：命中代理时
 * 用「绝对 URI 请求行」把请求发给 HTTP 代理服务器（RFC 7230 §5.3.2，代理对
 * origin-form 之外接受 absolute-form），代理再转发到目标。未命中代理（无
 * HTTP_PROXY 或目标在 NO_PROXY 内）时回退到原生 fetch，行为不变。
 *
 * 仅供服务端 Weacon → agent 这一跳使用，不是通用代理 fetch。
 */

export interface ProxyFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /** 超时（毫秒）。到点后 abort 并抛错。 */
  timeoutMs?: number;
}

export interface ProxyFetchResult {
  ok: boolean;
  status: number;
  /** 已按 UTF-8 解码的响应体文本。 */
  text: string;
}

/** 解析 HTTP 代理地址（http:// 目标用 HTTP_PROXY，大小写都认）。 */
function proxyUrlFor(): string | undefined {
  return process.env.HTTP_PROXY || process.env.http_proxy || undefined;
}

/**
 * Convert a dotted IPv4 address into an unsigned 32-bit integer. Returns null
 * for hostnames, IPv6 literals, and malformed IPv4-like strings.
 */
function ipv4ToInt(host: string): number | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const byte = Number(part);
    if (!Number.isInteger(byte) || byte < 0 || byte > 255) return null;
    n = (n << 8) + byte;
  }
  return n >>> 0;
}

function inCidr(ip: number, cidr: string): boolean {
  const [baseRaw, bitsRaw] = cidr.split('/');
  if (!baseRaw || !bitsRaw) return false;
  const base = ipv4ToInt(baseRaw);
  const bits = Number(bitsRaw);
  if (base == null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ip & mask) === (base & mask);
}

function isPrivateIpv4(host: string): boolean {
  const ip = ipv4ToInt(host);
  if (ip == null) return false;
  return inCidr(ip, '10.0.0.0/8') || inCidr(ip, '172.16.0.0/12') || inCidr(ip, '192.168.0.0/16');
}

/**
 * 目标 host 是否命中 NO_PROXY，命中则不走代理。
 * 支持逗号分隔列表，条目可为精确 host、`.suffix` 或 `suffix` 后缀、`*`，以及 IPv4 CIDR。
 * Weacon agent 通常跑在 RFC1918 内网地址上，这类目标默认直连，避免被环境 HTTP 代理
 * 拒绝（常见表现：平台 action 返回 403，但直连 agent 是通的）。
 */
function bypassProxy(host: string): boolean {
  if (isPrivateIpv4(host)) return true;
  const noProxy = process.env.NO_PROXY || process.env.no_proxy || '';
  if (!noProxy.trim()) return false;
  const target = host.toLowerCase();
  const targetIp = ipv4ToInt(target);
  for (const raw of noProxy.split(',')) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    if (targetIp != null && entry.includes('/') && inCidr(targetIp, entry)) return true;
    const suffix = entry.startsWith('.') ? entry.slice(1) : entry;
    if (target === suffix || target.endsWith('.' + suffix)) return true;
  }
  return false;
}

/**
 * 走 HTTP 代理转发一个明文 http:// 请求（绝对-URI 请求行）。
 */
function fetchViaProxy(
  proxyUrl: string,
  targetUrl: URL,
  opts: ProxyFetchOptions,
): Promise<ProxyFetchResult> {
  const proxy = new URL(proxyUrl);
  const headers: Record<string, string> = {
    // 代理需要 Host 指向真实目标，而非代理自己。
    host: targetUrl.host,
    ...(opts.headers ?? {}),
  };
  if (opts.body != null) {
    headers['content-length'] = String(Buffer.byteLength(opts.body));
  }
  headers['connection'] = 'close';

  return new Promise<ProxyFetchResult>((resolve, reject) => {
    const req = http.request(
      {
        host: proxy.hostname,
        port: proxy.port || 80,
        method: opts.method ?? 'GET',
        // absolute-form request-target：让代理转发到目标。
        path: targetUrl.toString(),
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c as Buffer));
        res.on('end', () =>
          resolve({
            ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      req.setTimeout(opts.timeoutMs, () => req.destroy(new Error(`proxy request timed out after ${opts.timeoutMs}ms`)));
    }
    req.on('error', reject);
    if (opts.body != null) req.write(opts.body);
    req.end();
  });
}

/**
 * 代理感知的 fetch：http:// 目标且命中 HTTP_PROXY（且不在 NO_PROXY）时走代理，
 * 否则回退到原生 fetch。返回统一的 { ok, status, text }。
 */
export async function proxyAwareFetch(
  rawUrl: string,
  opts: ProxyFetchOptions = {},
): Promise<ProxyFetchResult> {
  const url = new URL(rawUrl);
  const proxyUrl = proxyUrlFor();

  // 仅对明文 http 目标走手写代理转发；https 或无代理时用原生 fetch。
  if (url.protocol === 'http:' && proxyUrl && !bypassProxy(url.hostname)) {
    return fetchViaProxy(proxyUrl, url, opts);
  }

  const controller = new AbortController();
  const timer = opts.timeoutMs && opts.timeoutMs > 0
    ? setTimeout(() => controller.abort(new Error(`request timed out after ${opts.timeoutMs}ms`)), opts.timeoutMs)
    : undefined;
  try {
    const res = await fetch(rawUrl, {
      method: opts.method,
      headers: opts.headers,
      body: opts.body,
      signal: controller.signal,
    });
    return { ok: res.ok, status: res.status, text: await res.text() };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
