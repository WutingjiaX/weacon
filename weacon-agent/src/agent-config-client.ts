import { readLocalControl } from './local-control.js';
import type { TaskContextProvider } from './task-context.js';

export type AgentScope = 'personal' | 'team';
export interface AgentFile { path: string; content: string; encoding?: 'base64' }
export interface AgentConfig {
  id: number; name: string; agentsMd: string; skills: AgentFile[]; files?: AgentFile[]; version: string;
  scope: AgentScope; description?: string; teamId?: number; readonly?: boolean; updatedAt?: string; defaultProvider?: TaskContextProvider;
}
export class AgentConfigError extends Error {
  constructor(message: string, readonly code = 'INVALID_AGENT_CONFIG', readonly status?: number) { super(message); }
}
export function agentConfigConnection(env = process.env): { url: string; token: string } {
  const hasTask = Object.hasOwn(env, 'WEACON_TASK_CONTEXT_TOKEN');
  const local = hasTask ? null : readLocalControl();
  const token = hasTask ? env.WEACON_TASK_CONTEXT_TOKEN : local?.token;
  const url = hasTask ? env.WEACON_AGENT_LOCAL_URL : local?.url;
  if (!token || !url) throw new AgentConfigError(hasTask ? '当前 Task 缺少有效 broker 上下文' : '请先启动并绑定 weacon-agent', 'CONTEXT_REQUIRED');
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(parsed.hostname)
    || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new AgentConfigError('Agent broker 必须使用本机回环 HTTP 地址', 'INVALID_BROKER');
  }
  return { url: `${parsed.origin}/internal/agent-configs`, token };
}
export class AgentConfigClient {
  constructor(private connection?: { url: string; token: string }) {}
  async request(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const connection = this.connection ?? agentConfigConnection();
    // A complete file tree replaces the legacy Skills projection on the wire.
    const { skills, ...complete } = body;
    const payload = body.files === undefined ? body : complete;
    const response = await fetch(connection.url, { method: 'POST', redirect: 'error',
      signal: AbortSignal.timeout(40_000), headers: { authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload) });
    const result = await response.json() as Record<string, unknown>;
    if (!response.ok || result.ok !== true) {
      throw new AgentConfigError(String(result.error ?? `HTTP ${response.status}`), String(result.code ?? 'PLATFORM_ERROR'), response.status);
    }
    return result;
  }
  async get(target: Record<string, unknown>): Promise<AgentConfig> {
    return (await this.request({ ...target, operation: 'get' })).agent as AgentConfig;
  }
}
