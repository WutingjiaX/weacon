import os from 'node:os';
import { isIPv4 } from 'node:net';
import { lookup } from 'node:dns/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { waitForCloudIdeEndpoint } from './cloud-ide.js';

const exec = promisify(execFile);
const VIRTUAL_INTERFACE = /^(?:docker|br-|veth|cni|flannel|virbr|podman|kube|lxc)/i;
export interface IpCandidate { name: string; address: string }

export function ipv4Candidates(ifaces = os.networkInterfaces()): IpCandidate[] {
  return Object.entries(ifaces).flatMap(([name, entries]) => (entries ?? [])
    .filter((entry) => entry.family === 'IPv4' && !entry.internal && usableIpv4(entry.address))
    .map((entry) => ({ name, address: entry.address })));
}

function usableIpv4(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number);
  return isIPv4(ip) && a > 0 && a < 224 && a !== 127 && !(a === 169 && b === 254);
}

export function fallbackIp(candidates: IpCandidate[]): IpCandidate | undefined {
  return candidates.find((candidate) => !VIRTUAL_INTERFACE.test(candidate.name));
}

export function validateAdvertiseIp(value: string): string {
  if (!isIPv4(value) || value === '0.0.0.0' || Number(value.split('.')[0]) >= 224) {
    throw new Error('--advertise-ip must be a unicast IPv4 address');
  }
  return value;
}

async function platformAddresses(host: string): Promise<string[]> {
  if (isIPv4(host)) return [host];
  let timer: NodeJS.Timeout | undefined;
  try {
    const records = await Promise.race([
      lookup(host, { family: 4, all: true }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('platform DNS lookup timed out')), 1_000); }),
    ]);
    return [...new Set(records.map((record) => record.address))].slice(0, 2);
  } finally { clearTimeout(timer); }
}

/** Bounded, shell-free Linux route lookup. Other systems use interface fallback. */
export async function routeSourceIp(weaconUrl: string): Promise<string | undefined> {
  if (process.platform !== 'linux') return undefined;
  const host = new URL(weaconUrl).hostname;
  for (const address of await platformAddresses(host)) {
    try {
      const { stdout } = await exec('ip', ['-j', '-4', 'route', 'get', address], { timeout: 1_000, maxBuffer: 64 * 1024 });
      const routes: unknown = JSON.parse(stdout);
      if (!Array.isArray(routes)) continue;
      for (const route of routes) {
        const source: unknown = route?.prefsrc;
        if (typeof source === 'string' && usableIpv4(source)) return source;
      }
    } catch { /* Missing iproute2, old JSON support, malformed output or timeout. */ }
  }
  return undefined;
}

interface ResolverOptions {
  candidates?: () => IpCandidate[];
  route?: () => Promise<string | undefined>;
  now?: () => number;
  log?: (message: string) => void;
  allowLoopback?: boolean;
}

/** Heartbeats read synchronously; at most one background route refresh per minute. */
export async function createIpResolver(weaconUrl: string, options: ResolverOptions = {}): Promise<() => string> {
  const candidates = options.candidates ?? ipv4Candidates;
  const route = options.route ?? (() => routeSourceIp(weaconUrl));
  const now = options.now ?? Date.now;
  const log = options.log ?? ((message: string) => console.log(`[weacon-agent] ${message}`));
  let current: IpCandidate | undefined;
  let nextRefresh = 0;
  let pending: Promise<void> | undefined;
  let lastMessage: string | undefined;
  const refresh = async () => {
    let source: string | undefined;
    try { source = await route(); } catch { /* DNS/route failure falls back safely. */ }
    const available = candidates();
    const routed = available.find((entry) => entry.address === source && !VIRTUAL_INTERFACE.test(entry.name));
    current = routed ?? available.find((entry) => entry.address === current?.address && !VIRTUAL_INTERFACE.test(entry.name)) ?? fallbackIp(available);
    const message = current
      ? `advertised IP: ${current.address} (interface: ${current.name}, source: ${routed ? 'route' : 'interface fallback/cached'}); ignored container interfaces: ${available.filter((entry) => VIRTUAL_INTERFACE.test(entry.name)).map((entry) => `${entry.name}=${entry.address}`).join(', ') || 'none'}`
      : 'no usable advertised IPv4; direct connection unavailable; use --advertise-ip or reverse transport';
    if (message !== lastMessage) { log(message); lastMessage = message; }
    nextRefresh = now() + 60_000;
  };
  await refresh();
  return () => {
    const available = candidates();
    if (!available.some((entry) => entry.address === current?.address)) current = fallbackIp(available);
    if (now() >= nextRefresh && !pending) {
      pending = refresh().catch((error: unknown) => log(`advertised IP refresh failed: ${String(error)}`))
        .finally(() => { pending = undefined; nextRefresh = now() + 60_000; });
    }
    if (current) return current.address;
    if (options.allowLoopback) return '127.0.0.1';
    throw new Error('No usable advertised IPv4; specify --advertise-ip or use --ws');
  };
}

export async function resolveAdvertisedEndpoint(weaconUrl: string, port: number, options: {
  advertiseIp?: string; cloudIde?: boolean; ws?: boolean; localDevice?: boolean;
}): Promise<{ readonly ip: string; port: number }> {
  const explicitIp = options.advertiseIp === undefined ? undefined : validateAdvertiseIp(options.advertiseIp);
  // Keep the mapped port even when the user overrides its advertised address.
  const mapped = options.cloudIde ? await waitForCloudIdeEndpoint(port) : undefined;
  if (explicitIp || mapped) {
    const endpoint = { ip: explicitIp ?? mapped!.ip, port: mapped?.port ?? port };
    console.log(`[weacon-agent] advertised endpoint: ${endpoint.ip}:${endpoint.port} (source: ${explicitIp ? 'explicit' : 'Cloud IDE'})`);
    return endpoint;
  }
  const getIp = await createIpResolver(weaconUrl, { allowLoopback: options.ws || options.localDevice });
  return { get ip() { return getIp(); }, port };
}
