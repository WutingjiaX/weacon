import http from 'node:http';

export const HEARTBEAT_STALL_THRESHOLD_MS = 120_000;
export const HEARTBEAT_RESTART_COOLDOWN_MS = 300_000;
const MAX_HEALTH_BYTES = 64 * 1024;

export interface AgentHealth {
  agentPid?: number;
  heartbeat?: {
    enabled?: boolean;
    state?: string;
    overdueMs?: number;
  };
}

/** Only the local scheduler's progress matters; platform/network errors do not. */
export function hasStalledHeartbeat(health: AgentHealth, childPid: number | undefined): boolean {
  const heartbeat = health.heartbeat;
  return childPid !== undefined && health.agentPid === childPid &&
    heartbeat?.enabled === true &&
    ['starting', 'waiting', 'running'].includes(heartbeat.state ?? '') &&
    typeof heartbeat.overdueMs === 'number' && Number.isFinite(heartbeat.overdueMs) &&
    heartbeat.overdueMs >= HEARTBEAT_STALL_THRESHOLD_MS;
}

/** The deadline includes response-body reads, even if the peer keeps dripping bytes. */
export function requestAgentHealth(port: number, timeoutMs: number): Promise<AgentHealth> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error: Error | null, health?: AgentHealth) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (error) {
        reject(error);
        req.destroy();
      } else resolve(health ?? {});
    };
    const deadline = setTimeout(() => finish(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
    const req = http.get({ hostname: '127.0.0.1', port, path: '/health' }, (res) => {
      if (res.statusCode !== 200) {
        finish(new Error(`HTTP ${res.statusCode ?? 0}`));
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_HEALTH_BYTES) finish(new Error('agent health response exceeds 64 KiB'));
        else chunks.push(chunk);
      });
      res.on('aborted', () => finish(new Error('agent health response aborted')));
      res.on('error', (error) => finish(error));
      res.on('end', () => {
        if (settled) return;
        try {
          // Older HTTP-only agents may send an empty 200 response.
          const body = Buffer.concat(chunks).toString('utf8').trim();
          const value: unknown = body ? JSON.parse(body) : {};
          if (!value || typeof value !== 'object' || Array.isArray(value)) {
            throw new Error('invalid agent health response');
          }
          const record = value as Record<string, unknown>;
          const heartbeat = record.heartbeat;
          finish(null, {
            agentPid: typeof record.agentPid === 'number' ? record.agentPid : undefined,
            heartbeat: heartbeat && typeof heartbeat === 'object' && !Array.isArray(heartbeat)
              ? heartbeat as AgentHealth['heartbeat'] : undefined,
          });
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
    req.on('error', (error) => finish(error));
  });
}
