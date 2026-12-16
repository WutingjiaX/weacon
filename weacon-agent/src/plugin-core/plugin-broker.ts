import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface PluginResources {
  hookSource: string;
  piExtensionSource?: string;
  skills: Array<{ name: string; version: string; files: Record<string, string> }>;
}
export interface PluginAgent {
  ok: true;
  protocolVersion: 1;
  connected: boolean;
  visible: boolean;
  platformSupported: boolean;
  agentTools?: 1;
  agentId: string;
  bindingFingerprint: string;
  resources: PluginResources;
  /** Intersection of the active Agent and Platform capabilities; absent on older peers. */
  supportedProviders?: Provider[];
  providers: Array<{ provider: Provider; providerHome: string; enabled: boolean; bindingFingerprint: string }>;
}
export type Provider = 'claude-code' | 'codex' | 'traex' | 'pi';
export interface PluginBroker {
  status(): Promise<PluginAgent>;
  configure(provider: Provider, providerHome: string, enabled: boolean): Promise<void>;
}

export function weaconPluginRoot(home = os.homedir()): string {
  return path.join(home, '.weacon', 'plugins');
}

/** Never trust a stale visibility file or send the loopback credential to redirects. */
export function createPluginBroker(home = os.homedir()): PluginBroker {
  const request = async (route: string, body?: unknown): Promise<unknown> => {
    let state: { url: string; token: string; pid: number };
    try {
      state = JSON.parse(fs.readFileSync(path.join(home, '.weacon', 'agent-local-control.json'), 'utf8'));
      const url = new URL(state.url);
      if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port
        || url.pathname !== '/' || url.search || url.hash || url.username || url.password
        || !Number.isInteger(state.pid) || state.pid <= 0 || typeof state.token !== 'string' || !state.token) throw new Error();
      try { process.kill(state.pid, 0); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EPERM' && code !== 'EACCES') throw error;
        // Restricted process enumeration cannot determine liveness. Let the
        // authenticated broker handshake identify the running service.
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EPERM' || code === 'EACCES') throw new Error('WEACON_NOT_CONNECTED: local Agent discovery file is restricted by the current environment');
      if (code === 'ENOENT' || code === 'ESRCH') throw new Error('WEACON_NOT_CONNECTED: run the Platform-provided weacon-cli start command first');
      throw new Error('WEACON_NOT_CONNECTED: invalid local Agent discovery data; restart the resident Agent');
    }
    let response: Response;
    try {
      response = await fetch(`${state.url.replace(/\/$/, '')}${route}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: `Bearer ${state.token}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error', signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      const code = (error as { cause?: { code?: string } }).cause?.code;
      if (code === 'EPERM' || code === 'EACCES') throw new Error('WEACON_NOT_CONNECTED: the current environment denied the Agent loopback connection');
      if (code === 'ECONNREFUSED') throw new Error('WEACON_NOT_CONNECTED: the local Agent port refused the connection; check the resident Agent');
      throw new Error('WEACON_NOT_CONNECTED: the local Agent handshake failed');
    }
    if (response.status === 401 || response.status === 403) throw new Error('WEACON_NOT_CONNECTED: the Agent rejected the local control credential');
    if (!response.ok) throw new Error(`Agent plugin API returned HTTP ${response.status}; upgrade/reconnect weacon-agent`);
    return response.json();
  };
  return {
    async status() {
      const value = await request('/internal/local-chats/plugin') as PluginAgent;
      if (value.ok !== true || value.protocolVersion !== 1 || !value.agentId || !value.bindingFingerprint
        || typeof value.connected !== 'boolean' || typeof value.visible !== 'boolean'
        || typeof value.platformSupported !== 'boolean') throw new Error('Unsupported Agent plugin protocol; upgrade weacon-agent');
      return value;
    },
    async configure(provider, providerHome, enabled) {
      const value = await request('/internal/local-chats/plugin/config', { provider, providerHome, enabled }) as { ok?: boolean };
      if (value.ok !== true) throw new Error('Agent rejected plugin configuration');
    },
  };
}
