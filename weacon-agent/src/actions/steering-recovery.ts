import path from 'node:path';
import { temporaryProviderHome } from './temporary-chat.js';
import { tasksRoot } from '../identity.js';
import { legacyClaudeHome, legacyCodexHome } from './provider-homes.js';
import { locateClaudeSessionFile, locateCodexSessionFile, type NativeSessionHistory } from './session-history.js';
import { readNativeSessionHistory } from './session-history-reader.js';

export interface SteeringRecovery {
  provider: 'claude-code' | 'codex' | 'traex';
  sessionId: string;
}

export function steeringRecovery(type: string, sessionId: unknown): SteeringRecovery | undefined {
  const provider = type === 'task-chat-send' ? 'claude-code'
    : type === 'task-chat-send-codex' ? 'codex' : type === 'task-chat-send-traex' ? 'traex' : undefined;
  if (!provider || typeof sessionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(sessionId)) return undefined;
  return { provider, sessionId };
}

/** Only IDs copied from actual native user records constitute delivery proof. */
export function nativeSteeringIdentity(history: NativeSessionHistory, provider: SteeringRecovery['provider'], messageId: string): string | undefined {
  for (const event of history.events) {
    if (event.payload.native !== true) continue;
    if (provider === 'claude-code') {
      if (event.type === 'started' && event.payload.nativeMessageId === messageId) return messageId;
      const raw = event.payload.event as Record<string, unknown> | undefined;
      if (event.type === 'progress' && raw?.type === 'user' && raw.uuid === messageId) return messageId;
    } else if (provider === 'codex') {
      if (event.type === 'started' && event.payload.messageId === messageId && typeof event.payload.nativeMessageId === 'string') return event.payload.nativeMessageId;
      const raw = event.payload.event as { params?: { item?: Record<string, unknown> } } | undefined;
      const item = raw?.params?.item;
      // The history mapper explicitly excludes synthetic IDs such as native-N.
      if (event.type === 'progress' && item?.type === 'userMessage' && item.nativeMessageId === messageId) return messageId;
    }
  }
  return undefined;
}

/** Resolve homes read-only; a status query must not create or modify provider config. */
export async function recoverNativeSteering(taskId: string, chatId: string, messageId: string, recovery: SteeringRecovery): Promise<string | undefined> {
  if (recovery.provider === 'traex') return undefined; // No proven client-ID mapping in its native history.
  const locate = recovery.provider === 'claude-code' ? locateClaudeSessionFile : locateCodexSessionFile;
  const temporary = temporaryProviderHome(taskId, recovery.provider === 'claude-code' ? 'claude' : 'codex');
  const local = temporary ?? path.join(tasksRoot(), taskId, 'sessions', recovery.provider === 'claude-code' ? 'claude' : 'codex');
  const legacy = recovery.provider === 'claude-code' ? legacyClaudeHome() : legacyCodexHome();
  const home = locate(recovery.sessionId, local) ? local : !temporary && locate(recovery.sessionId, legacy) ? legacy : null;
  if (!home) return undefined;
  const history = await readNativeSessionHistory({ provider: recovery.provider, sessionId: recovery.sessionId, home, chatId });
  return nativeSteeringIdentity(history, recovery.provider, messageId);
}
