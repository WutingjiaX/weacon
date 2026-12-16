import { getAgentId, getLocalIp, getHostname } from './identity.js';
import { getVersion } from './version.js';
import { listActiveChatIds } from './actions/tasks.js';
import { writeConnectionStatus } from './connection-status.js';
import { AGENT_INSTANCE_ID } from './runtime-instance.js';

export { nextReportDelay, ONLINE_REPORT_INTERVAL_MS, OFFLINE_REPORT_INTERVAL_MS } from './heartbeat.js';

const INSTANCE_STARTED_AT = new Date().toISOString();

export interface ReportInfo {
  agentId: string;
  ip: string;
  port: number;
  hostname: string;
  version: string;
  instanceId: string;
  instanceStartedAt: string;
  activeChatIds: string[];
  /** one-time binding key from the platform (`--auth <key>`); required to register. */
  auth?: string;
  deviceType?: 'local';
  protocolVersion?: number;
}

/**
 * Report this agent to the Weacon platform. Called on startup (and could be
 * called periodically as a heartbeat). Best-effort: failure only warns, it
 * never crashes the agent — the HTTP service keeps serving locally either way.
 *
 * `auth` is the one-time binding key the user passed via
 * `weacon-cli start -b <url> --auth <key>`. The platform requires it to bind
 * this machine to that user; without a valid key the report is rejected (401)
 * and the machine won't appear on the user's DevBox page.
 */
export async function reportToWeacon(
  weaconUrl: string,
  port: number,
  auth?: string,
  quiet = false,
  localDevice = false,
  onActionAuthPolicy?: (required: boolean) => void,
  advertisedEndpoint?: { ip: string; port: number },
  attempt?: { signal: AbortSignal; onFatal?: () => void },
): Promise<boolean> {
  const endpoint = weaconUrl.replace(/\/+$/, '') + '/api/agents/report';
  const signal = attempt?.signal ?? AbortSignal.timeout(10_000);
  try {
    signal.throwIfAborted();
    const info: ReportInfo = {
      agentId: getAgentId(),
      ip: advertisedEndpoint?.ip ?? getLocalIp(),
      port: advertisedEndpoint?.port ?? port,
      hostname: getHostname(),
      version: getVersion(),
      instanceId: AGENT_INSTANCE_ID,
      instanceStartedAt: INSTANCE_STARTED_AT,
      activeChatIds: listActiveChatIds(),
      auth,
      ...(localDevice ? { deviceType: 'local' as const, protocolVersion: 2 } : {}),
    };
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(info),
      signal,
    });
    signal.throwIfAborted();
    if (!res.ok) {
      if (!quiet) console.warn(`[weacon-agent] report to ${endpoint} failed: HTTP ${res.status}`);
      const fatal = [400, 401, 403].includes(res.status);
      if (fatal) attempt?.onFatal?.();
      void res.body?.cancel().catch(() => undefined);
      writeConnectionStatus(
        fatal ? 'fatal' : 'retrying',
        fatal
          ? `Platform rejected registration with HTTP ${res.status}; generate a new binding command`
          : `Platform report failed with HTTP ${res.status}; retrying`,
        localDevice ? 'reverse-sse' : 'direct-http',
      );
      return false;
    }
    const response = await res.json().catch(() => null) as { actionAuthRequired?: boolean } | null;
    signal.throwIfAborted();
    if (response?.actionAuthRequired === true) onActionAuthPolicy?.(true);
    writeConnectionStatus('visible', undefined, localDevice ? 'reverse-sse' : 'direct-http');
    if (!quiet) console.log(`[weacon-agent] reported to Weacon (${endpoint}) as agentId=${info.agentId} ip=${info.ip}:${info.port}`);
    return true;
  } catch (err) {
    // An obsolete attempt must never publish connection/auth state.
    if (attempt?.signal.aborted) return false;
    if (!quiet) console.warn(`[weacon-agent] report to ${endpoint} failed:`, err instanceof Error ? err.message : err);
    writeConnectionStatus('retrying', err instanceof Error ? err.message : String(err), localDevice ? 'reverse-sse' : 'direct-http');
    return false;
  }
}
