import 'server-only';

import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { request as httpsRequest } from 'node:https';

export interface WebhookEndpoint { url: string; resolvedAddress: string; resolvedFamily: number }

const internal = new BlockList();
for (const [address, prefix] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16]] as const) {
  internal.addSubnet(address, prefix, 'ipv4');
}
internal.addSubnet('fc00::', 7, 'ipv6');
const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [['2001::', 32], ['2001:db8::', 32], ['2002::', 16]] as const) {
  blocked.addSubnet(address, prefix, 'ipv6');
}
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

export function webhookAddressAllowed(address: string, allowInternal: boolean): boolean {
  const family = isIP(address);
  if (!family) return false;
  const type = family === 4 ? 'ipv4' : 'ipv6';
  if (blocked.check(address, type)) return false;
  if (internal.check(address, type)) return allowInternal;
  return family === 4 || globalV6.check(address, 'ipv6');
}

export async function safeWebhookUrl(raw: string, direct = false): Promise<WebhookEndpoint> {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new Error('webhook target must use HTTPS without credentials or fragment');
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  // The trusted origin comes only from server configuration, never from a card or Host header.
  const publicUrl = new URL(process.env.WEACON_PUBLIC_URL?.trim() || 'http://127.0.0.1:4600/weacon');
  const allowInternal = direct && !isIP(hostname) && url.origin === publicUrl.origin;
  const addresses = isIP(hostname)
    ? [{ address: hostname, family: isIP(hostname) }]
    : await lookup(hostname, { all: true });
  if (!addresses.length || addresses.some((item) => !webhookAddressAllowed(item.address, allowInternal))) {
    throw new Error('webhook target resolves to a private or unsafe address');
  }
  const selected = addresses.find((item) => item.family === 4) ?? addresses[0];
  return { url: url.toString(), resolvedAddress: selected.address, resolvedFamily: selected.family };
}

export async function postWebhook(target: WebhookEndpoint, body: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(target.url, {
      method: 'POST', headers: { ...headers, 'content-length': Buffer.byteLength(body).toString() },
      family: target.resolvedFamily,
      lookup: (_hostname, _options, callback) => callback(null, target.resolvedAddress, target.resolvedFamily),
    }, (response) => {
      let bytes = 0;
      response.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 64 * 1024) req.destroy(new Error('webhook response exceeds 64 KiB'));
      });
      response.on('error', (error) => req.destroy(error));
      response.on('aborted', () => req.destroy(new Error('webhook response was aborted')));
      response.on('end', () => resolve(response.statusCode ?? 502));
    });
    const timeout = setTimeout(() => req.destroy(new Error('webhook request timed out')), 5_000);
    req.on('close', () => clearTimeout(timeout));
    req.on('error', reject);
    req.end(body);
  });
}
