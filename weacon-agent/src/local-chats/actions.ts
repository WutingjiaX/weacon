import type { ActionResult } from '../actions/index.js';
import { readNativeSessionHistory } from '../actions/session-history-reader.js';
import { findLocator, findSessionLocator, findTaskLocator } from './store.js';
import { resolveLocator, validateNativeFile } from './locator.js';
import { localChatControl, LOCAL_CONTROL_OPERATIONS } from './control.js';
import { isLocalPromptRelayProvider } from './providers.js';
import { readLocalDshHistory } from './native-dsh.js';
import { readLocalAntigravityHistory } from './native-antigravity.js';
import { ANTIGRAVITY_HISTORY_FORMAT, isAntigravityReferenceTransferId } from '../antigravity/reference-format.js';

const READ_ONLY_TRANSFERS = new Set([
  'export-init', 'export-read', 'inspect-native', 'download-init', 'download-status',
  'download-read', 'download-cleanup', 'cleanup-transfer',
]);
export function isLocalTransferReadOnly(operation: string): boolean { return READ_ONLY_TRANSFERS.has(operation); }

/** The action dispatcher consults this guard before any managed runtime side effect. */
export async function localChatAction(type: string, payload: Record<string, unknown>, actionId?: string): Promise<ActionResult | undefined> {
  if (!type.startsWith('task-') && type !== 'chat-session-transfer' && type !== 'terminal-ticket') return undefined;
  const antigravityReference = type === 'chat-session-transfer' && payload.operation === 'export-init'
    && payload.provider === 'antigravity' && payload.format === ANTIGRAVITY_HISTORY_FORMAT && isAntigravityReferenceTransferId(payload.chatId);
  const identity = antigravityReference ? payload.sourceChatId : payload.chatId;
  const chatId = typeof identity === 'string' ? identity : '';
  const actionProvider = type === 'task-chat-send-codex' ? 'codex' : type === 'task-chat-send-traex' ? 'traex'
    : type === 'task-chat-send-pi' ? 'pi' : type === 'task-chat-send-dsh' ? 'dsh'
    : type === 'task-chat-send-antigravity' ? 'antigravity' : type === 'task-chat-send' ? 'claude-code' : String(payload.provider ?? '');
  const localTask = findTaskLocator(String(payload.taskId ?? ''));
  const known = findLocator(chatId) ?? findSessionLocator(String(payload.taskId ?? ''), String(payload.sessionId ?? ''), actionProvider) ?? localTask;
  if (LOCAL_CONTROL_OPERATIONS.has(String(payload.operation))) {
    try {
      if ((!['task-chat-send-codex', 'task-chat-send-traex'].includes(type)
        && !(isLocalPromptRelayProvider(actionProvider) && type === `task-chat-send-${actionProvider}`))
        || !known || !chatId || !payload.sessionId) throw new Error('local control requires an exact registered Chat');
      const locator = resolveLocator(payload.localSession ?? known, actionProvider, String(payload.sessionId), chatId);
      if (locator.taskId !== payload.taskId) throw new Error('local session Task mismatch');
      return await localChatControl(type, locator, payload, actionId);
    } catch { return { ok: false, type, error: '本地对话身份无效或已停用，请重新连接后重试' }; }
  }
  if (!payload.localSession && !known) return undefined;
  const fail = (error: string): ActionResult => ({ ok: false, type, error });
  if (!type.startsWith('task-chat-') && type !== 'chat-session-transfer') return fail('LOCAL_CHAT_READ_ONLY: local Tasks are not managed workspaces');
  const operation = String(payload.operation ?? 'turn');
  if (type.startsWith('task-chat-send') && !['history', 'options', 'interaction-state'].includes(operation)) {
    return fail('LOCAL_CHAT_READ_ONLY: continue this conversation in its original terminal');
  }
  if (type.startsWith('task-chat-send') && (!chatId || typeof payload.sessionId !== 'string' || !payload.sessionId)) {
    return fail('local history requires the exact Chat and native session identity');
  }
  try {
    const provider = actionProvider || known?.provider;
    const locator = resolveLocator(payload.localSession ?? known, provider, String(payload.sessionId ?? known?.sessionId ?? ''), chatId || undefined);
    if (payload.taskId && locator.taskId !== payload.taskId) return fail('local session Task mismatch');
    if (type === 'task-chat-title-generate') {
      // The resident Agent cannot reconstruct a terminal's exported credentials.
      // Keep the existing first-query title until inference identity can be proven.
      return fail('local session inference environment is not reproducible; retain first-query title');
    }
    if (type === 'chat-session-transfer') {
      if (locator.provider === 'dsh' && ['download-init', 'export-init'].includes(operation)) {
        return fail('本地 DeepSeek Harness 会话仅支持查看历史，暂不支持导出原生资产');
      }
      if (locator.provider === 'antigravity' && !antigravityReference) return fail('本地 Antigravity 会话仅支持查看历史及通过 @Chat 引用');
      if (isLocalTransferReadOnly(operation)) return undefined;
      return fail('LOCAL_CHAT_READ_ONLY: native local sessions cannot be modified by Weacon');
    }
    if (operation === 'history') {
      if (locator.provider === 'dsh') return { ok: true, type, result: await readLocalDshHistory(locator) };
      if (locator.provider === 'antigravity') return { ok: true, type, result: await readLocalAntigravityHistory(locator) };
      return { ok: true, type, result: await readNativeSessionHistory({
        provider: locator.provider, sessionId: locator.sessionId, home: locator.realHome, chatId: locator.chatId ?? chatId,
      }) };
    }
    if (operation === 'interaction-state') return { ok: true, type, result: { pending: null, backgroundTasks: [] } };
    if (operation === 'options') return { ok: true, type, result: { skills: [], commands: [], models: [], readOnly: true } };
    return fail('LOCAL_CHAT_READ_ONLY: continue this conversation in its original terminal');
  } catch (error) {
    return fail(antigravityReference ? 'Antigravity 本地会话绑定已失效' : error instanceof Error ? error.message : String(error));
  }
}
/** Existing native snapshot/transfer code stays in charge of copy, chunking and checksums. */
export function localSessionFile(taskId: string, sessionId: string, provider: string): string | null {
  const locator = findSessionLocator(taskId, sessionId, provider);
  if (!locator) return null;
  const validated = resolveLocator(locator, provider, sessionId, locator.chatId);
  return validateNativeFile(validated);
}
