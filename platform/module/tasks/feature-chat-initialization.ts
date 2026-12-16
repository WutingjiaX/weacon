import 'server-only';

import { randomUUID } from 'node:crypto';
import {
  cleanupChatSessionTransfer,
  discardFeatureChatSessions,
  downloadChatSession,
  materializeFeatureChatSession,
  prepareFeatureChatSessions,
  publishFeatureChatSessions,
} from './chat-session-transfer';
import { shouldSkipFeatureSessionTransferError } from './feature-chat-initialization-policy.mjs';
import { type ChatSettings, updateChatSettingsById } from './registry';
import { listRequirementTasks } from '../teams';

export function featureSessionsPrompt(settings: ChatSettings): string | null {
  const initialization = settings.featureInitialization;
  if (!initialization || initialization.status !== 'ready') return null;
  const tree = initialization.sessions.length
    ? initialization.sessions.map((session) => `- ${session.path}（用户：${session.userName}；session：${session.sessionName}）`).join('\n')
    : '- （当前需求暂无已有 task-chat session）';
  return `## 需求历史会话资料\n\n当前工作目录下的 sessions/ 保存了该需求关联任务的原始会话记录。目录结构为 sessions/{user-name}/{session-name}/session.jsonl；session-name 保留 task-chat 名称。需要了解历史决策时可只读检索这些文件。\n\n${tree}`;
}

export async function initializeFeatureSessions(input: {
  chatId: string;
  teamId: number;
  requirementId: number;
  targetAgentId: string;
  actorIds: string[];
}): Promise<void> {
  const tasks = await listRequirementTasks(input.teamId, input.requirementId, input.actorIds);
  const sources = tasks.flatMap((task) => task.workspace_kind === 'task' && task.status !== 'deleting'
    ? task.chats.filter((chat) => chat.chat_kind === 'task-chat' && chat.session_id && chat.provider !== 'antigravity').map((chat) => ({ task, chat }))
    : []);
  const sessions: Array<{ userName: string; sessionName: string; path: string }> = [];
  const usedNames = new Map<string, number>();
  let completed = 0;
  await prepareFeatureChatSessions(input.targetAgentId, input.requirementId, input.chatId);
  await updateChatSettingsById(input.chatId, { featureInitialization: {
    status: 'initializing', total: sources.length, completed: 0, sessions: [],
  } });
  for (const { task, chat } of sources) {
    if (chat.provider === 'antigravity') continue;
    const transferId = randomUUID();
    const userName = task.owner_name || task.owner_username || task.owner_email || task.owner_sso_id;
    const baseName = chat.title?.trim() || `未命名对话-${chat.chat_id.slice(0, 8)}`;
    const nameKey = `${userName}\0${baseName}`;
    const count = (usedNames.get(nameKey) ?? 0) + 1;
    usedNames.set(nameKey, count);
    const sessionName = count === 1 ? baseName : `${baseName} (${count})`;
    let relativePath: string | null = null;
    try {
      await downloadChatSession({
        sourceAgentId: task.agent_id, targetAgentId: input.targetAgentId,
        chatId: chat.chat_id, taskId: task.task_id, sessionId: chat.session_id!, provider: chat.provider,
        transferId,
      });
      relativePath = await materializeFeatureChatSession({
        targetAgentId: input.targetAgentId, chatId: transferId, requirementId: input.requirementId,
        userName, sessionName, featureChatId: input.chatId,
      });
    } catch (error) {
      if (!shouldSkipFeatureSessionTransferError(error)) throw error;
    } finally {
      await Promise.allSettled([
        cleanupChatSessionTransfer(task.agent_id, transferId),
        ...(task.agent_id === input.targetAgentId ? [] : [cleanupChatSessionTransfer(input.targetAgentId, transferId)]),
      ]);
    }
    if (relativePath !== null) sessions.push({ userName, sessionName, path: relativePath });
    completed += 1;
    await updateChatSettingsById(input.chatId, { featureInitialization: {
      status: 'initializing', total: sources.length, completed, sessions,
    } });
  }
  await publishFeatureChatSessions(input.targetAgentId, input.requirementId, input.chatId);
  await updateChatSettingsById(input.chatId, { featureInitialization: {
    status: 'ready', total: sources.length, completed, sessions,
  } });
}

export async function markFeatureInitializationFailed(input: {
  agentId: string;
  requirementId: number;
  chatId: string;
  error: unknown;
}): Promise<void> {
  await discardFeatureChatSessions(input.agentId, input.requirementId, input.chatId).catch(() => undefined);
  await updateChatSettingsById(input.chatId, { featureInitialization: {
    status: 'failed', total: 0, completed: 0, sessions: [],
    error: input.error instanceof Error ? input.error.message : String(input.error),
  } }).catch(() => undefined);
}
