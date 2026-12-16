import { parseDigitalEmployeeGrant } from '../auth/digital-employees';
import { captureSubagentInjectionPause } from '../tasks/subagent-injection-control';
import 'server-only';

import { randomUUID } from 'node:crypto';
import { queryOneWeaconRow, withWeaconTransaction } from '../rds';
import { ensureChatMessageQueueSchema } from '../rds/schema';
import { analyticsEventId, deleteAnalyticsEventBestEffort, recordAnalyticsBestEffort } from '../analytics/events';
import { createTrackedBotLink } from '../analytics/bot-links';
import { chatSettings } from '../tasks/app-server';
import { botTurnContext } from '../tasks/turn-context';
import { buildObserverInquiryPrompt } from '../tasks/collaboration-prompt';
import { getTeamCollaborationPrompt } from '../team-collaboration-config';
import { drainChatMessageQueue, enqueueChatMessageInTransaction } from '../tasks/chat-message-queue';
import { markResourcesUsed, uploadChatResourceBytes } from '../tasks/resources';
import type { UserBotRuntimeConfig } from '../user-bots/registry';
import type { BotCommandResult } from './commands';
import { imageFileName, type BotAttachmentRef, type DownloadedBotAttachment } from './attachments';
import { quotedAttachmentReport, selectRequestAttachmentRefs, strictMap } from './attachment-policy';
import { resolveGroupTaskResume } from './group-tasks';
import { isGroupTasksCollaborator } from './group-tasks-access';
import { groupTaskFullAccess } from './group-task-permissions';
import { queueBotQueuedCard, type ClaimedBotMessage } from './store';

export class GroupTasksEnqueueUnknownError extends Error {}

async function acceptedExecution(row: ClaimedBotMessage, config: UserBotRuntimeConfig) {
  const accepted = await queryOneWeaconRow<{ action_id: string; target_task_id: string; target_chat_id: string; target_provider: string }>(
    `SELECT message.action_id, message.target_task_id, message.target_chat_id, message.target_provider
       FROM weacon_user_bot_messages message JOIN weacon_chat_message_queue queued ON queued.action_id = message.action_id
      WHERE message.id = ? AND queued.message_id = ? AND message.bot_id = ?
        AND message.feishu_chat_id = ? AND message.sender_open_id = ?`,
    [row.id, `user-bot:${row.id}`, config.id, row.feishu_chat_id, row.sender_open_id],
  );
  if (!accepted) return null;
  void drainChatMessageQueue(accepted.target_chat_id).catch(() => undefined);
  return { actionId: accepted.action_id, taskId: accepted.target_task_id, chatId: accepted.target_chat_id, provider: accepted.target_provider };
}

export async function resumeGroupTask(input: {
  config: UserBotRuntimeConfig;
  row: ClaimedBotMessage;
  number: string;
  prompt: string;
  attachments: BotAttachmentRef[];
  formatPrompt: (text: string) => string;
  downloadAttachments?: (refs: BotAttachmentRef[], mode: 'current' | 'quoted') => Promise<DownloadedBotAttachment[]>;
  loadReferencedMessage?: (chatId: string, messageId: string) => Promise<{ text: string; attachments: BotAttachmentRef[] } | null>;
}): Promise<BotCommandResult> {
  const { config, row } = input;
  if (row.chat_type !== 'group') throw new Error('/tasks 仅支持群聊');
  try {
    const existing = await acceptedExecution(row, config);
    if (existing) return { message: '', platformUrl: '', execution: existing };
  } catch { throw new GroupTasksEnqueueUnknownError('正在对账同一命令的入队结果，请稍后查看回复。'); }
  const collaborator = await isGroupTasksCollaborator(config, row);
  const { chat, task, guard, requirement } = await resolveGroupTaskResume(config, row.feishu_chat_id, input.number, row, row.target_chat_id);
  const observedPauseId = captureSubagentInjectionPause(chat.chat_id, chatSettings(chat.settings_json).subagentInjectionPauseId ?? null);
  if ((row.target_task_id && row.target_task_id !== task.task_id) || (row.target_provider && row.target_provider !== chat.provider)) throw new Error('续聊目标已发生变化');
  const quote = row.feishu_parent_message_id && input.loadReferencedMessage
    ? await input.loadReferencedMessage(row.feishu_chat_id, row.feishu_parent_message_id) : null;
  if (row.feishu_parent_message_id && !quote) throw new Error('无法读取被引用的消息，本轮未执行');
  const refs = selectRequestAttachmentRefs(input.attachments, quote?.attachments ?? []);
  if ((refs.current.length || refs.quoted.length) && !input.downloadAttachments) throw new Error('飞书附件下载器不可用');
  const current = await input.downloadAttachments?.(refs.current, 'current') ?? [];
  const quoted = await input.downloadAttachments?.(refs.quoted, 'quoted') ?? [];
  const downloads = [...current, ...quoted];
  const resources = await strictMap(downloads, (file) => uploadChatResourceBytes(chat.owner_sso_id, chat.chat_id, {
    bytes: file.bytes, mimeType: file.mimeType, fileName: imageFileName(file, file.mimeType),
  }));
  const report = quote?.attachments.some((ref) => ref.quotedPart)
    ? quotedAttachmentReport(quote.attachments, refs.quoted, quoted, current.length) : '';
  const request = input.formatPrompt(input.prompt) + (quote?.text ? `\n\n被引用消息（仅作为上下文）：\n${quote.text.slice(0, 24_000)}` : '') + report;
  const text = collaborator ? buildObserverInquiryPrompt({
    question: request, initiator: row.sender_kind === 'app'
      ? { kind: 'app', displayId: row.sender_external_id ?? 'app:unknown' }
      : { kind: 'user', displayId: parseDigitalEmployeeGrant(row.digital_employee_json)?.ownerSsoId || row.sender_sso_id! },
    targetTask: task, requirement, chats: [chat],
    promptTemplate: await getTeamCollaborationPrompt(requirement.team_id),
  }) : request;
  const settings = chatSettings(chat.settings_json);
  const turnContext = await botTurnContext(row, config);
  await ensureChatMessageQueueSchema();
  let pendingAnalyticsEvent: string | null = null;
  let committed = false;
  try {
    const execution = await withWeaconTransaction(async (tx) => {
      const message = await tx.queryOne<{
        status: string; action_id: string | null; target_chat_id: string | null; target_task_id: string | null; target_provider: string | null;
        bot_id: number; feishu_chat_id: string; sender_open_id: string;
      }>('SELECT status, action_id, target_chat_id, target_task_id, target_provider, bot_id, feishu_chat_id, sender_open_id FROM weacon_user_bot_messages WHERE id = ? FOR UPDATE', [row.id]);
      if (!message || message.bot_id !== config.id || message.feishu_chat_id !== row.feishu_chat_id || message.sender_open_id !== row.sender_open_id) throw new Error('原始命令消息已不可用');
      if (message.target_chat_id && (message.target_chat_id !== chat.chat_id || message.target_task_id !== task.task_id || message.target_provider !== chat.provider)) throw new Error('续聊目标已发生变化');
      const result = { actionId: message.action_id || randomUUID(), taskId: task.task_id, chatId: chat.chat_id, provider: chat.provider };
      if (['queued_chat', 'running', 'succeeded'].includes(message.status) && message.action_id && message.target_chat_id) return result;
      if (message.status !== 'processing') throw new Error('该命令当前不可执行');
      const target = await tx.queryOne<{ chat_id: string }>(
        `SELECT tc.chat_id FROM weacon_task_chats tc JOIN weacon_tasks task ON task.task_id = tc.task_id
          WHERE tc.chat_kind NOT IN ('temporary-chat', 'local-chat') AND tc.chat_id = ? AND tc.session_id = ? AND tc.task_id = ? AND task.agent_id = ?
            AND task.requirement_id = ? AND task.archived_at IS NULL AND task.status IN ('ready','ready_with_warnings') FOR UPDATE`,
        [chat.chat_id, chat.session_id, task.task_id, task.agent_id, guard.requirementId],
      );
      if (!target) throw new Error('续聊目标已失效');
      pendingAnalyticsEvent = analyticsEventId('prompt_submitted', result.actionId);
      await recordAnalyticsBestEffort({
        eventId: pendingAnalyticsEvent, eventName: 'prompt_submitted', eventSource: 'server',
        actorSsoId: row.sender_kind === 'app' ? null : row.digital_employee_json ? row.sender_sso_id : collaborator ? row.sender_sso_id : config.ownerSsoId,
        entityType: 'chat', entityId: chat.chat_id, correlationId: result.actionId, result: 'success',
        properties: { chat_id: chat.chat_id, provider: chat.provider, is_first_turn: false, attachment_count: resources.length,
          trigger: row.sender_kind === 'app' ? 'bot' : 'user', origin: 'user_bot', collaboration: collaborator,
          sender_kind: row.sender_kind === 'app' ? 'app' : 'user' },
      });
      await enqueueChatMessageInTransaction(tx, {
        ownerSsoId: chat.owner_sso_id, chat, messageId: `user-bot:${row.id}`, actionId: result.actionId,
        payload: {
          text, turnContext,
          ...(row.digital_employee_json ? { digitalEmployeeGrant: parseDigitalEmployeeGrant(row.digital_employee_json)! } : {}),
          subagentInjectionResumeId: observedPauseId,
          resourceIds: resources.map((resource) => resource.resourceId), mentions: [],
          cwdRepo: chat.chat_kind === 'feature-chat' ? undefined : settings.cwdRepo,
          cwdPath: chat.chat_kind === 'feature-chat' ? '.' : settings.cwdPath ?? '.',
          fullAccess: groupTaskFullAccess(chat.provider, settings), subagentAllowed: false, origin: 'user-bot', groupTaskResume: guard,
        },
      });
      const changed = await tx.execute(
        `UPDATE weacon_user_bot_messages SET status = 'queued_chat', target_task_id = ?, target_chat_id = ?, target_provider = ?,
           resumed_from_chat_id = ?, action_id = ?, lease_expires_at = NULL WHERE id = ? AND status = 'processing'`,
        [task.task_id, chat.chat_id, chat.provider, chat.chat_id, result.actionId, row.id],
      );
      if (changed.affectedRows !== 1) throw new Error('该命令已不再等待执行');
      const link = createTrackedBotLink({ idempotencyKey: result.actionId, cardType: 'chat_completed', buttonKey: 'open_chat', taskId: task.task_id, chatId: chat.chat_id });
      await queueBotQueuedCard({ messageId: row.id, actionId: result.actionId, platformUrl: link.url }, tx);
      return result;
    });
    committed = true;
    await markResourcesUsed(resources.map((resource) => resource.resourceId)).catch(() => undefined);
    void drainChatMessageQueue(chat.chat_id).catch(() => undefined);
    return { message: '', platformUrl: '', execution };
  } catch (error) {
    if (!committed) {
      // A lost COMMIT response must not turn an accepted turn into a failed command.
      let accepted: BotCommandResult['execution'] | null;
      try {
        accepted = await acceptedExecution(row, config);
      } catch {
        throw new GroupTasksEnqueueUnknownError('续聊入队结果暂时无法确认，平台会使用同一消息身份继续对账。');
      }
      if (accepted) {
        return { message: '', platformUrl: '', execution: accepted };
      }
      if (pendingAnalyticsEvent) await deleteAnalyticsEventBestEffort(pendingAnalyticsEvent);
    }
    throw error;
  }
}
