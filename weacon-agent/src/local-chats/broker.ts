import { piExtensionSource } from './pi-extension-source.js';
import type http from 'node:http';
import path from 'node:path';
import { AgentConfigError } from '../agent-config-client.js';
import { getAgentId } from '../identity.js';
import { readLocalControl } from '../local-control.js';
import { managedSkillResources } from '../managed-skills.js';
import { hookSource } from './hook-resource.js';
import { configureHome, enqueueLocalObservation, fingerprint, homeRegistrations, type LocalProvider } from './store.js';
import { localChatsDiagnostics, wakeLocalChats } from './runtime.js';
import { localSessionContext } from './context.js';
import { LOCAL_PROVIDERS } from './providers.js';
import { localAgentRunOperation } from './agent-run.js';
import { validateRecord, type HookRecord } from './locator.js';
import { localAgentToolContext } from './tool-context.js';

function send(res: http.ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value));
}
export async function localPluginStatus(includeResources = true): Promise<Record<string, unknown>> {
  const weaconUrl = process.env.WEACON_URL;
  const auth = process.env.WEACON_AUTH;
  let platformSupported = false;
  let connected = false;
  let localAgentActivations = false;
  let desktopTerminal = false;
  let ownerSsoId: string | undefined;
  let bindingRejected = false;
  let supportedProviders: readonly string[] = [];
  if (weaconUrl && auth) {
    try {
      const response = await fetch(`${weaconUrl.replace(/\/+$/, '')}/api/agents/local-chats/status?agentId=${encodeURIComponent(getAgentId())}`, {
        headers: { authorization: `Bearer ${auth}` }, redirect: 'error', signal: AbortSignal.timeout(5000),
      });
      const result = await response.json() as { ok?: boolean; protocolVersion?: number; supportedProviders?: unknown; localAgentActivations?: number; desktopTerminal?: number; ownerSsoId?: string };
      bindingRejected = response.status === 401 || response.status === 403;
      connected = response.ok && result.ok === true;
      platformSupported = connected && result.protocolVersion === 1;
      ownerSsoId = connected && typeof result.ownerSsoId === 'string' ? result.ownerSsoId : undefined;
      desktopTerminal = platformSupported && result.desktopTerminal === 1;
      localAgentActivations = platformSupported && result.localAgentActivations === 1;
      const platformProviders = Array.isArray(result.supportedProviders) ? result.supportedProviders : ['claude-code', 'codex'];
      if (platformSupported) supportedProviders = LOCAL_PROVIDERS.filter(provider => platformProviders.includes(provider));
    } catch { /* report unavailable, never trust stale visible files */ }
  }
  return { ok: true, protocolVersion: 1, connected, visible: connected, platformSupported, agentId: getAgentId(),
    supportedProviders, bindingFingerprint: fingerprint(), providers: homeRegistrations().map((row) => ({ ...row, enabled: row.bindingFingerprint === fingerprint() })),
    localAgentActivations, desktopTerminal, ownerSsoId, bindingRejected, agentTools: 1, diagnostics: localChatsDiagnostics(),
    ...(includeResources ? { resources: { hookSource, piExtensionSource, skills: managedSkillResources() } } : {}) };
}

function stageObservation(record: HookRecord): void {
  validateRecord(record);
  if (record.transcriptPath !== undefined && (typeof record.transcriptPath !== 'string' || !path.isAbsolute(record.transcriptPath)
    || record.transcriptPath.length > 4096 || /[\u0000-\u001f]/u.test(record.transcriptPath))) throw new Error('invalid native observation');
  if (!enqueueLocalObservation(record)) throw new AgentConfigError('本地会话观察队列已满', 'LOCAL_OBSERVATION_QUEUE_FULL', 429);
}
export async function handleLocalChatsBroker(req: http.IncomingMessage, res: http.ServerResponse, readBody: () => Promise<string>): Promise<void> {
  const local = readLocalControl();
  const token = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')
    || !local || local.pid !== process.pid || local.token !== token) { send(res, 401, { ok: false, error: 'invalid local control token' }); return; }
  try {
    if (req.method === 'POST' && (req.url === '/internal/local-chats/tool-attestation' || req.url === '/internal/local-chats/tool-context')) {
      send(res, 200, await localAgentToolContext(req.url.endsWith('/tool-context') ? 'resolve' : 'attest', JSON.parse(await readBody()))); return;
    }
    if (req.method === 'POST' && req.url === '/internal/local-chats/desktop-terminal') {
      const body = JSON.parse(await readBody()) as Record<string, unknown>;
      const result = await (await import('../desktop/terminal.js')).desktopTerminalOperation(body);
      send(res, 200, { ok: true, ...result }); return;
    }
    if (req.method === 'POST' && req.url === '/internal/local-chats/observe') {
      const { eventId, provider, providerHome, providerHomeKey, bindingFingerprint, sessionId, cwd, event, transcriptPath, observedAt, antigravity, desktopLaunchRef } = JSON.parse(await readBody()) as HookRecord;
      stageObservation({ eventId, provider, providerHome, providerHomeKey, bindingFingerprint, sessionId, cwd, event, transcriptPath, observedAt, antigravity, desktopLaunchRef });
      send(res, 202, { ok: true }); void wakeLocalChats(); return;
    }
    if (req.method === 'POST' && req.url === '/internal/local-chats/agent') {
      const body: unknown = JSON.parse(await readBody());
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid local Agent request');
      send(res, 200, await localAgentRunOperation(body as Record<string, unknown>)); return;
    }
    if (req.method === 'POST' && req.url === '/internal/local-chats/context') {
      const body = JSON.parse(await readBody()) as Record<string, unknown>;
      if (typeof body.sessionId !== 'string' || typeof body.providerHome !== 'string') throw new Error('native session identity is required');
      send(res, 200, { ok: true, ...localSessionContext(body.provider as LocalProvider, body.sessionId, body.providerHome) }); return;
    }
    if (req.method === 'GET' && req.url === '/internal/local-chats/plugin') { send(res, 200, await localPluginStatus()); return; }
    if (req.method === 'POST' && req.url === '/internal/local-chats/plugin/config') {
      const body = JSON.parse(await readBody()) as Record<string, unknown>;
      if (typeof body.providerHome !== 'string' || typeof body.enabled !== 'boolean') throw new Error('providerHome and enabled are required');
      // Enable only against the currently bound platform, not a cached connection file.
      if (body.enabled) {
        const status = await localPluginStatus();
        if (status.platformSupported !== true) { send(res, 409, { ok: false, error: 'WEACON_NOT_CONNECTED' }); return; }
        const explicitProvider = body.provider === 'dsh' || body.provider === 'antigravity';
        if (explicitProvider ? status.localAgentActivations !== true : !(status.supportedProviders as readonly string[]).includes(String(body.provider))) {
          send(res, 409, { ok: false, error: 'Provider requires a Platform upgrade' }); return;
        }
      }
      configureHome(body.provider as LocalProvider, body.providerHome, body.enabled);
      send(res, 200, { ok: true }); return;
    }
    if (req.method === 'POST' && req.url === '/internal/local-chats/events') {
      wakeLocalChats(); send(res, 202, { ok: true }); return;
    }
    send(res, 404, { ok: false, error: 'unknown local chat operation' });
  } catch (error) {
    if (error instanceof AgentConfigError) { send(res, error.status ?? 400, { ok: false, code: error.code, error: error.message }); return; }
    send(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}
