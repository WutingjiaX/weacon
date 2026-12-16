import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tasksRoot } from './identity.js';
import { revokeTaskContext, setSubagentPermissions, taskContextEnv, type TaskContextProvider } from './task-context.js';
import { CHAT_CREATION_TOKEN_ENV, chatCreationTurnToken } from './chat-creation-context.js';

export interface SubagentContext {
  env: NodeJS.ProcessEnv;
  token: string;
  server: { command: string; args: string[]; env: NodeJS.ProcessEnv; enabled: boolean };
  dispose(): void;
}

/** Even a disabled MCP entry needs a valid transport for Codex config deserialization. */
export function codexSubagentConfigArgs(context: SubagentContext | null): string[] {
  const server = context?.server ?? { command: process.execPath, args: [], env: {}, enabled: false };
  return [
    '-c', `mcp_servers.weacon-subagent.command=${JSON.stringify(server.command)}`,
    '-c', `mcp_servers.weacon-subagent.args=${JSON.stringify(server.args)}`,
    '-c', `mcp_servers.weacon-subagent.env={${Object.entries(server.env).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(',')}}`,
    '-c', `mcp_servers.weacon-subagent.enabled=${server.enabled}`,
  ];
}

export function createSubagentContext(taskId: string, chatId: string, provider: TaskContextProvider, payload: Record<string, unknown> = {}): SubagentContext {
  const serverPath = fileURLToPath(new URL('./mcp/subagent-server.js', import.meta.url));
  if (!fs.existsSync(serverPath)) throw new Error('Subchat runtime is missing; update weacon-agent');
  const env = taskContextEnv(taskId, provider, chatId, true);
  const token = env.WEACON_TASK_CONTEXT_TOKEN;
  if (!token || !env.WEACON_AGENT_LOCAL_URL) throw new Error('Subchat local Agent context is unavailable');
  setSubagentPermissions(token, {
    fullAccess: payload.fullAccess !== false,
    settings: payload.settings && typeof payload.settings === 'object' ? { ...payload.settings as Record<string, unknown> } : {},
  }, chatCreationTurnToken(taskId, provider, chatId));
  const { [CHAT_CREATION_TOKEN_ENV]: _creationToken, ...mcpEnv } = env;
  return { env, token, server: { command: process.execPath, args: [serverPath], env: mcpEnv, enabled: true }, dispose: () => revokeTaskContext(token) };
}

export function writeClaudeSubagentConfig(taskId: string, chatId: string, payload: Record<string, unknown>): { path: string; token: string } {
  const context = createSubagentContext(taskId, chatId, 'claude-code', payload);
  const configPath = path.join(tasksRoot(), taskId, `subagent-mcp.${chatId}.json`);
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const { enabled: _enabled, ...server } = context.server;
    fs.writeFileSync(configPath, JSON.stringify({ mcpServers: { 'weacon-subagent': server } }), { mode: 0o600 });
    return { path: configPath, token: context.token };
  } catch (error) { context.dispose(); throw error; }
}

interface AppServer {
  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
}
const configured = new WeakMap<AppServer, Set<string>>();

/** Live resume ignores config overrides. Unload only this idle thread before changing MCP. */
export async function prepareSubagentThread(
  server: AppServer, sessionId: string, taskId: string, chatId: string,
  provider: 'codex' | 'traex', enabled: boolean, payload: Record<string, unknown> = {},
): Promise<{ config?: Record<string, unknown>; dispose(): void }> {
  let chats = configured.get(server);
  if (!chats) { chats = new Set(); configured.set(server, chats); }
  // Commands may have loaded an old thread before its first turn after Agent restart.
  // Always unload that idle thread so disabling cannot retain a stale MCP configuration.
  if (sessionId) {
    try { await server.request('thread/unsubscribe', { threadId: sessionId }); }
    catch (error) {
      const unsupported = /unknown method|method not found|unsupported.*unsubscribe|-32601/i.test(String(error));
      if (enabled || chats.has(chatId) || !unsupported) throw error;
      // Pre-Subchat CLIs can keep ordinary disabled conversations working.
    }
  }
  if (!enabled && !chats.has(chatId)) return {
    config: { 'mcp_servers.weacon-subagent': { enabled: false, command: process.execPath } }, dispose() {},
  };
  chats.add(chatId);
  const context = enabled ? createSubagentContext(taskId, chatId, provider, payload) : null;
  return {
    config: { 'mcp_servers.weacon-subagent': context?.server ?? { enabled: false, command: process.execPath } },
    dispose: () => context?.dispose(),
  };
}
