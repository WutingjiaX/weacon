import 'server-only';
import { randomUUID } from 'node:crypto';
import { dispatchAction } from '../agents/registry';
import type { LocalSessionLocator } from '../local-chats/types';
import { queryWeaconRows } from '../rds';
import { ChatMentionValidationError } from '../../app/lib/chatMentions.mjs';
import { resolveLinkedChatMention } from './chat-mention-resolution.mjs';
import { downloadChatSession } from './chat-session-transfer';
import { getChatForViewer, getTaskForChatOwner, type TaskChatRow, type TaskRow } from './registry';

export interface LinkedSession {
  kind: 'chat';
  chatId: string;
  taskId: string;
  sessionId: string;
  provider: TaskChatRow['provider'];
  source: 'local' | 'downloaded';
  label: string;
  snapshotAt?: string;
  transferId?: string;
  /** Read-only callers can preserve available siblings while reporting this gap. */
  error?: string;
}
export interface LinkedSubchat extends Omit<LinkedSession, 'sessionId'> {
  sessionId: string | null;
  parentChatId: string;
}
export interface LinkedChatMention extends LinkedSession { subchats?: LinkedSubchat[] }

/** The linked main Chat grants read access to its dispatched children, never sibling Chats. */
export async function listLinkedSubchats(chat: TaskChatRow): Promise<TaskChatRow[]> {
  if (chat.parent_chat_id) return [];
  return queryWeaconRows<TaskChatRow>(
    `SELECT * FROM weacon_task_chats
      WHERE parent_chat_id = ? AND task_id = ? AND owner_sso_id = ?
      ORDER BY created_at ASC, id ASC`,
    [chat.chat_id, chat.task_id, chat.owner_sso_id],
  );
}

async function antigravityLocalSession(chat: TaskChatRow, task: TaskRow): Promise<LocalSessionLocator | undefined> {
  if (chat.chat_kind !== 'local-chat' && task.workspace_kind !== 'local') return undefined;
  const { getLocalChatBinding } = await import('../local-chats');
  const binding = await getLocalChatBinding(chat.chat_id);
  if (chat.chat_kind !== 'local-chat' || task.workspace_kind !== 'local' || !binding || binding.hidden_at
    || binding.task_id !== task.task_id || binding.agent_id !== task.agent_id || binding.owner_sso_id !== chat.owner_sso_id
    || binding.provider !== chat.provider || binding.native_session_id !== chat.session_id) {
    throw new Error('Antigravity 本地会话绑定已失效');
  }
  return { locatorId: binding.locator_id, providerHomeKey: binding.provider_home_key, sessionId: binding.native_session_id };
}

/** Resolve only server-owned identities; all three send paths share this preparation. */
export async function prepareLinkedChatMentions(input: {
  viewerSsoId: string; sourceChatId: string;
  sourceTask: { agent_id: string }; targetChatIds: string[];
  tolerateUnavailable?: boolean;
}): Promise<LinkedChatMention[]> {
  const groups = await Promise.all([...new Set(input.targetChatIds)].map(async (targetChatId) => {
    const resolved = await resolveLinkedChatMention({
      ...input, targetChatId, getChatForViewer, getTask: getTaskForChatOwner,
    });
    if (resolved.targetChat.chat_kind === 'temporary-chat') throw new Error('临时对话不能作为其他对话的历史资料');
    return { ...resolved, children: await listLinkedSubchats(resolved.targetChat) };
  }));
  // Reject an indirect self-reference before downloading any file or dispatching a turn.
  if (groups.some((group) => group.children.some((child) => child.chat_id === input.sourceChatId))) {
    throw new ChatMentionValidationError();
  }
  const consumerAgentId = input.sourceTask.agent_id;
  type Capabilities = { chatSessionGroups?: number; antigravityChatReferences?: number };
  const capabilities = new Map<string, Promise<Capabilities | undefined>>();
  const probeCapabilities = (agentId: string) => {
    let pending = capabilities.get(agentId);
    if (!pending) {
      pending = readCapabilities(agentId);
      capabilities.set(agentId, pending);
    }
    return pending;
  };
  async function readCapabilities(agentId: string): Promise<Capabilities | undefined> {
    const probe = await dispatchAction(agentId, { type: 'aiagent-capabilities' }, { timeoutMs: 20_000, persist: false });
    const body = probe.body as { ok?: boolean; error?: string; result?: Capabilities } | null;
    if (!probe.ok || !body?.ok) throw new Error(body?.error || '当前 DevBox 暂不可用，请重连后重试');
    return body.result;
  }
  if (groups.some((group) => group.children.length)) {
    if ((await probeCapabilities(consumerAgentId))?.chatSessionGroups !== 1) {
      throw new Error('当前 DevBox Agent 尚不支持主会话及子会话索引，请升级 weacon-agent');
    }
  }
  const downloads = new Map<string, Promise<{ snapshotAt: string; transferId?: string }>>();
  const results: LinkedChatMention[] = [];
  for (const group of groups) {
    const { targetTask, source } = group;
    const prepare = async (chat: TaskChatRow): Promise<Omit<LinkedSubchat, 'parentChatId'>> => {
      const needsSnapshot = source === 'downloaded' || chat.provider === 'dsh' || chat.provider === 'antigravity';
      const result: Omit<LinkedSubchat, 'parentChatId'> = { kind: 'chat', chatId: chat.chat_id, taskId: targetTask.task_id,
        sessionId: chat.session_id, provider: chat.provider, source: needsSnapshot ? 'downloaded' : 'local',
        label: String(chat.title ?? '会话').slice(0, 255) };
      const sessionId = chat.session_id;
      if (sessionId && needsSnapshot) {
        let download = downloads.get(chat.chat_id);
        if (!download) {
          download = (async () => {
            const sourceAgentId = targetTask.agent_id;
            const transfer = { sourceAgentId, targetAgentId: consumerAgentId, chatId: chat.chat_id,
              taskId: targetTask.task_id, sessionId, provider: chat.provider };
            if (chat.provider !== 'antigravity') return downloadChatSession(transfer);
            const localSession = await antigravityLocalSession(chat, targetTask);
            const [consumer, origin] = await Promise.all([probeCapabilities(consumerAgentId), probeCapabilities(sourceAgentId)]);
            const device = consumer?.antigravityChatReferences !== 1 ? '当前'
              : origin?.antigravityChatReferences !== 1 ? '来源' : null;
            if (device) {
              throw new Error(`${device} DevBox Agent 尚不支持 Antigravity 会话资料引用，请升级 weacon-agent`);
            }
            const transferId = `antigravity-${randomUUID()}`;
            const assertSourceActive = localSession ? async () => {
              const current = await antigravityLocalSession(chat, targetTask);
              if (current?.locatorId !== localSession.locatorId || current.providerHomeKey !== localSession.providerHomeKey) {
                throw new Error('Antigravity 本地会话绑定已变化');
              }
            } : undefined;
            const snapshot = await downloadChatSession({ ...transfer, transferId, localSession, assertSourceActive });
            return { snapshotAt: snapshot.snapshotAt, transferId };
          })();
          downloads.set(chat.chat_id, download);
        }
        try {
          const snapshot = await download;
          result.snapshotAt = snapshot.snapshotAt;
          if (snapshot.transferId) result.transferId = snapshot.transferId;
        }
        catch (error) {
          const message = `会话 ${chat.chat_id} session 下载失败：${error instanceof Error ? error.message : String(error)}`;
          if (!input.tolerateUnavailable) throw new Error(message);
          result.error = message.slice(0, 1024);
        }
      }
      return result;
    };
    const main = await prepare(group.targetChat);
    const mention: LinkedChatMention = { ...main, sessionId: group.targetChat.session_id! };
    if (group.children.length) {
      mention.subchats = [];
      // Keep transport work bounded even when a main Chat has hundreds of subchats.
      for (const child of group.children) mention.subchats.push({ ...await prepare(child), parentChatId: group.targetChat.chat_id });
    }
    results.push(mention);
  }
  return results;
}
