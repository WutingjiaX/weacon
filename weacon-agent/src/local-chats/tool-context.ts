import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readLocalControl } from '../local-control.js';
import { fingerprint, homeRegistrations } from './store.js';

export const LOCAL_AGENT_SERVER = 'weacon_local_agent';
export const LOCAL_AGENT_TOOL_PROVIDERS = ['claude-code', 'codex', 'antigravity'] as const;
export const LOCAL_AGENT_TOOL_REFERENCE = '__weaconToolReference';
export type LocalAgentToolProvider = typeof LOCAL_AGENT_TOOL_PROVIDERS[number];
export const LOCAL_AGENT_TOOLS = ['list', 'start', 'status', 'read'] as const;
export type LocalAgentTool = typeof LOCAL_AGENT_TOOLS[number];

const SESSION_TTL = 15 * 60_000;
const CALL_TTL = 2 * 60_000;
const MAX_CONTEXTS = 4096;
const NATIVE_ID = /^[A-Za-z0-9_-]{8,128}$/;
const CALL_ID = /^[A-Za-z0-9_-]{1,192}$/;

interface NativeContext {
  provider: LocalAgentToolProvider;
  providerHomeKey: string;
  bindingFingerprint: string;
  sessionId: string;
  cwd: string;
  transcriptPath?: string;
  expiresAt: number;
  tool?: LocalAgentTool;
  inputHash?: string;
}

const observations = new Map<string, NativeContext>();

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Weacon tool input must be an object');
  return value as Record<string, unknown>;
}

function absoluteNativePath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && path.isAbsolute(value) && !/[\u0000-\u001f]/u.test(value);
}

export function localAgentToolOperation(value: unknown): LocalAgentTool {
  if (!LOCAL_AGENT_TOOLS.includes(value as LocalAgentTool)) throw new Error('Unknown Weacon local Agent tool');
  return value as LocalAgentTool;
}

export function localAgentToolArguments(operation: LocalAgentTool, value: unknown) {
  const input = value === undefined ? {} : object(value);
  if (operation === 'start') {
    const { scope, agentId, teamId } = input;
    if (Object.keys(input).some((key) => !['scope', 'agentId', 'teamId'].includes(key))
      || (scope !== 'personal' && scope !== 'team') || !Number.isSafeInteger(agentId) || Number(agentId) < 1
      || (scope === 'personal' ? teamId !== undefined : !Number.isSafeInteger(teamId) || Number(teamId) < 1)) {
      throw new Error('Choose an exact Weacon Agent from the candidate list');
    }
    return { scope, agentId: Number(agentId), ...(scope === 'team' ? { teamId: Number(teamId) } : {}) };
  }
  if (operation === 'read') {
    const { path: relativePath, offset = 0 } = input;
    if (Object.keys(input).some((key) => key !== 'path' && key !== 'offset') || typeof relativePath !== 'string'
      || !relativePath || relativePath.length > 1024 || !Number.isSafeInteger(offset) || Number(offset) < 0) {
      throw new Error('Provide an asset path from the active Weacon Agent');
    }
    return { path: relativePath, offset: Number(offset) };
  }
  if (Object.keys(input).length) throw new Error('This Weacon operation does not accept arguments');
  return {};
}

function identity(value: Record<string, unknown>): { provider: LocalAgentToolProvider; providerHome: string } {
  const { provider, providerHome } = value;
  if (!LOCAL_AGENT_TOOL_PROVIDERS.includes(provider as LocalAgentToolProvider)
    || !absoluteNativePath(providerHome)) throw new Error('Unsupported Weacon native tool source');
  return { provider: provider as LocalAgentToolProvider, providerHome: path.normalize(providerHome) };
}

function findRegistration(input: Record<string, unknown>) {
  const { provider, providerHome } = identity(input);
  const bindingFingerprint = fingerprint();
  const registration = homeRegistrations().find((home) => home.provider === provider && home.providerHome === providerHome
    && home.bindingFingerprint === bindingFingerprint);
  if (!registration || fs.realpathSync(providerHome) !== registration.realHome) {
    throw new Error('Weacon native tools are not enabled for this Provider Home');
  }
  const key = `${bindingFingerprint}:${provider}:${registration.providerHomeKey}`;
  return { provider, key, registration, bindingFingerprint };
}

function putObservation(key: string, context: NativeContext) {
  const now = Date.now();
  for (const [id, entry] of observations) if (entry.expiresAt <= now) observations.delete(id);
  if (observations.size >= MAX_CONTEXTS && !observations.has(key)) throw new Error('Weacon native tool context is at capacity');
  observations.set(key, context);
}

function argumentsHash(operation: LocalAgentTool, args: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(localAgentToolArguments(operation, args))).digest('hex');
}

/** Called only by the authenticated loopback broker. Model arguments never carry native identity or proofs. */
export function localAgentToolContext(kind: 'attest' | 'resolve', value: unknown): Record<string, unknown> {
  const input = object(value);
  const { provider, key, registration, bindingFingerprint } = findRegistration(input);
  if (kind === 'attest') {
    const { sessionId, cwd, transcriptPath, observedAt, tool, callId, arguments: args } = input;
    const now = Date.now();
    if (input.bindingFingerprint !== bindingFingerprint || typeof observedAt !== 'number' || !Number.isSafeInteger(observedAt)
      || observedAt < now - CALL_TTL || observedAt > now + 5000 || typeof sessionId !== 'string' || !NATIVE_ID.test(sessionId)
      || !absoluteNativePath(cwd) || (transcriptPath !== undefined && !absoluteNativePath(transcriptPath))) {
      throw new Error('Invalid native Weacon tool observation');
    }
    const context: NativeContext = { provider, providerHomeKey: registration.providerHomeKey, bindingFingerprint, sessionId,
      cwd, transcriptPath, expiresAt: now + SESSION_TTL };
    if (provider === 'codex' && tool === undefined && callId === undefined) {
      putObservation(`${key}:session:${sessionId}`, context);
    } else if (provider !== 'codex' && typeof callId === 'string' && CALL_ID.test(callId)) {
      const operation = localAgentToolOperation(tool);
      const inputHash = argumentsHash(operation, args);
      if (provider === 'antigravity') {
        const toolReference = crypto.randomBytes(24).toString('base64url');
        putObservation(`${key}:grant:${toolReference}`, { ...context, expiresAt: now + CALL_TTL, tool: operation, inputHash });
        return { ok: true, toolReference };
      }
      const id = `${key}:call:${callId}`;
      const prior = observations.get(id);
      if (prior && (prior.sessionId !== sessionId || prior.tool !== operation || prior.inputHash !== inputHash)) {
        throw new Error('Weacon native tool call identity is ambiguous');
      }
      putObservation(id, { ...context, expiresAt: now + CALL_TTL, tool: operation, inputHash });
    } else throw new Error('Invalid native Weacon tool evidence');
    return { ok: true };
  }

  const operation = localAgentToolOperation(input.tool);
  const inputHash = argumentsHash(operation, input.arguments);
  const metadata = input.metadata === undefined ? {} : object(input.metadata);
  const id = provider === 'codex' ? metadata.threadId
    : provider === 'claude-code' ? metadata['claudecode/toolUseId'] : input.toolReference;
  const pattern = provider === 'codex' ? NATIVE_ID : CALL_ID;
  if (typeof id !== 'string' || !pattern.test(id)) throw new Error('Weacon could not verify the current native tool call');
  const entryKey = `${key}:${provider === 'codex' ? 'session' : provider === 'antigravity' ? 'grant' : 'call'}:${id}`;
  const context = observations.get(entryKey);
  if (!context || context.expiresAt <= Date.now() || (provider !== 'codex'
    && (context.tool !== operation || context.inputHash !== inputHash))) {
    throw new Error('Weacon could not verify the current native session. Reopen the session or submit the request again after enabling the Weacon hooks.');
  }
  const control = readLocalControl();
  if (!control || control.pid !== process.pid || control.bindingFingerprint !== bindingFingerprint) throw new Error('Weacon Agent restarted; retry the request');
  if (provider !== 'codex') observations.delete(entryKey);
  const { sessionId, providerHomeKey, cwd, transcriptPath } = context;
  const payload = Buffer.from(JSON.stringify({ bindingFingerprint, provider, providerHomeKey, sessionId,
    cwd, transcriptPath, issuedAt: Date.now() })).toString('base64url');
  const signature = crypto.createHmac('sha256', control.token).update(payload).digest('base64url');
  return { ok: true, sessionProof: `${payload}.${signature}` };
}
