import { createHash } from 'node:crypto';
import path from 'node:path';
import type { LocalChatEvent, LocalRuntimeState } from './types';

export const LOCAL_CHAT_PROVIDERS = ['claude-code', 'codex', 'traex', 'pi'] as const;
export const LOCAL_CHAT_EVENT_PROVIDERS = [...LOCAL_CHAT_PROVIDERS, 'dsh', 'antigravity'] as const;

export class LocalChatError extends Error {
  constructor(message: string, readonly status = 400, readonly code = 'INVALID_LOCAL_CHAT_EVENT') {
    super(message);
  }
}

function required(input: Record<string, unknown>, key: string, max: number): string {
  const value = input[key];
  if (typeof value !== 'string' || !value.length || value.length > max || /[\u0000-\u001f]/u.test(value)) {
    throw new LocalChatError(`invalid ${key}`);
  }
  return value;
}

/** Accept session metadata and a bounded final answer; never client-supplied paths or owners. */
export function parseLocalChatEvent(value: unknown, allowedProviders: readonly string[] = LOCAL_CHAT_PROVIDERS): LocalChatEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new LocalChatError('invalid event');
  const input = value as Record<string, unknown>;
  const allowed = new Set(['protocolVersion', 'eventId', 'agentId', 'provider', 'sessionId', 'providerHomeKey',
    'locatorId', 'cwd', 'branchName', 'branchKind', 'branchKey', 'eventType', 'sequence', 'observedAt', 'firstQuery', 'runtimeState', 'completion', 'desktopRequestId']);
  if (Object.keys(input).some((key) => !allowed.has(key))) throw new LocalChatError('unsupported event field');
  if (input.protocolVersion !== 1) throw new LocalChatError('unsupported protocolVersion');
  const provider = required(input, 'provider', 32);
  if (!allowedProviders.includes(provider)) throw new LocalChatError('invalid provider');
  const cwd = required(input, 'cwd', 4096);
  const pathApi = /^[A-Za-z]:[\\/]/.test(cwd) || cwd.startsWith('\\\\') ? path.win32 : path.posix;
  if (!pathApi.isAbsolute(cwd)) throw new LocalChatError('cwd must be absolute');
  const branchKind = required(input, 'branchKind', 16);
  if (!['branch', 'non_git', 'detached', 'unknown'].includes(branchKind)) throw new LocalChatError('invalid branchKind');
  const branchName = required(input, 'branchName', 255);
  const branchKey = input.branchKey === undefined ? undefined : required(input, 'branchKey', 255);
  if (branchKind === 'detached' && !/^[0-9a-f]{40,64}$/i.test(branchKey ?? '')) {
    throw new LocalChatError('detached branch requires full commit identity');
  }
  if ((branchKind === 'non_git' || branchKind === 'unknown') && branchName !== 'default') {
    throw new LocalChatError('non-Git and unknown branches must display default');
  }
  const eventType = required(input, 'eventType', 32);
  if (!['session-start', 'prompt', 'stop', 'session-end', 'native-update'].includes(eventType)) throw new LocalChatError('invalid eventType');
  if (!Number.isSafeInteger(input.sequence) || Number(input.sequence) < 1) throw new LocalChatError('invalid sequence');
  const observedAt = required(input, 'observedAt', 40);
  if (!Number.isFinite(Date.parse(observedAt))) throw new LocalChatError('invalid observedAt');
  if (input.firstQuery !== undefined && (typeof input.firstQuery !== 'string' || input.firstQuery.length > 4000)) {
    throw new LocalChatError('invalid firstQuery');
  }
  if (input.runtimeState !== undefined && !['running', 'idle', 'ended', 'unknown'].includes(String(input.runtimeState))) {
    throw new LocalChatError('invalid runtimeState');
  }
  let completion: LocalChatEvent['completion'];
  if (input.completion !== undefined) {
    if (!input.completion || typeof input.completion !== 'object' || Array.isArray(input.completion)
      || !['stop', 'native-update'].includes(eventType) || input.runtimeState !== 'idle') throw new LocalChatError('invalid completion');
    const value = input.completion as Record<string, unknown>;
    if (Object.keys(value).some((key) => !['id', 'answer'].includes(key))
      || typeof value.id !== 'string' || !/^[a-f0-9]{64}$/.test(value.id)
      || typeof value.answer !== 'string' || !value.answer.trim() || value.answer.length > 4000) throw new LocalChatError('invalid completion');
    completion = { id: value.id, answer: value.answer };
  }
  const desktopRequestId = input.desktopRequestId;
  if (desktopRequestId !== undefined && (typeof desktopRequestId !== 'string' || !/^[a-f0-9-]{36}$/i.test(desktopRequestId)
    || !['codex', 'claude-code'].includes(provider))) throw new LocalChatError('invalid desktopRequestId');
  const normalizedCwd = pathApi.normalize(cwd);
  const normalizedRoot = pathApi.parse(normalizedCwd).root;
  return {
    protocolVersion: 1, eventId: required(input, 'eventId', 128), agentId: required(input, 'agentId', 64), provider: provider as LocalChatEvent['provider'],
    sessionId: required(input, 'sessionId', 128), providerHomeKey: required(input, 'providerHomeKey', 128),
    locatorId: required(input, 'locatorId', 128), cwd: normalizedCwd === normalizedRoot ? normalizedRoot : normalizedCwd.replace(/[\\/]+$/, ''), branchName,
    branchKind: branchKind as LocalChatEvent['branchKind'], branchKey, eventType: eventType as LocalChatEvent['eventType'],
    sequence: Number(input.sequence), observedAt, firstQuery: input.firstQuery as string | undefined,
    runtimeState: input.runtimeState as LocalRuntimeState | undefined,
    ...(completion ? { completion } : {}),
    ...(desktopRequestId ? { desktopRequestId } : {}),
  };
}

/** Length-framed hashing avoids separator collisions and preserves binary identity. */
export function identityKey(...values: string[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

export function folderDisplayName(cwd: string): string {
  const api = /^[A-Za-z]:[\\/]/.test(cwd) || cwd.startsWith('\\\\') ? path.win32 : path.posix;
  return api.basename(cwd) || cwd;
}

export function localRuntimeSnapshot(state: LocalRuntimeState, seenAt: string | Date, now = Date.now()) {
  const stale = state === 'running' && now - new Date(seenAt).getTime() > 90_000;
  return { running: state === 'running' && !stale, run_state: (stale || state === 'unknown' ? 'stale' : state === 'running' ? 'running' : 'idle') as 'idle' | 'running' | 'stale' };
}
