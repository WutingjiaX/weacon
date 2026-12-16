import 'server-only';
import { localChatControl, type LocalControlResponse } from '../local-chats/control';
import type { DispatchResult } from '../agents/registry';
import { analyticsEventId, recordAnalyticsBestEffort } from '../analytics/events';
import { touchChatUserMessage } from '../tasks/registry';
import { parseAnswersJson, reserveLocalPromptRun, type LarkCardInteraction } from './card-interactions';

export function localPromptRejectedCard(card: Record<string, unknown>): Record<string, unknown> {
  const body = card.body as { elements?: unknown[] } | undefined;
  return { ...card, body: { ...body, elements: [...(body?.elements ?? []), {
    tag: 'markdown', content: '⚠️ **消息尚未发送**\n请在原终端打开此会话并确认 CLI 已升级，再重新输入普通文本发送；也可进入平台查看连接状态。',
  }] } };
}

function outcome(row: LarkCardInteraction, response: LocalControlResponse): DispatchResult {
  const delivery = response.body.delivery;
  const accepted = delivery?.status === 'accepted';
  const rejected = delivery?.status === 'rejected';
  return { actionId: row.submission_action_id ?? '', ok: accepted,
    status: accepted ? 200 : rejected ? 409 : 504,
    body: { ok: accepted, error: rejected ? 'local_prompt_rejected' : 'local_prompt_outcome_unknown' } };
}

async function recordAccepted(row: LarkCardInteraction): Promise<void> {
  await recordAnalyticsBestEffort({
    eventId: analyticsEventId('prompt_submitted', row.submission_action_id!),
    eventName: 'prompt_submitted', eventSource: 'server', actorSsoId: row.actor_sso_id,
    entityType: 'chat', entityId: row.chat_id, correlationId: row.submission_action_id!, result: 'success',
    properties: { chat_id: row.chat_id, provider: row.provider, is_first_turn: false,
      attachment_count: 0, trigger: 'user', origin: 'lark_card' },
  });
  await touchChatUserMessage(row.chat_id);
}

/** Stable message AND runtime identity survive worker restart/lease recovery. */
export async function dispatchLocalCardPrompt(row: LarkCardInteraction, prompt: string, beforeSend?: () => Promise<void>): Promise<DispatchResult> {
  if (!row.submission_action_id || !prompt.trim() || /^\s*\//.test(prompt)) {
    return { actionId: row.submission_action_id ?? '', ok: false, status: 400, body: { error: 'local_prompt_invalid' } };
  }
  const saved = parseAnswersJson(row.answers_json).__localRunId;
  let runId = typeof saved === 'string' ? saved : undefined;
  if (!runId) {
    const { body } = await localChatControl(row.actor_sso_id, row.chat_id, 'local-control');
    if (!body.supported || !body.canSend || !body.runId) {
      return { actionId: row.submission_action_id, ok: false, status: 409, body: { error: 'local_prompt_unavailable' } };
    }
    runId = await reserveLocalPromptRun(row, body.runId);
  }
  await beforeSend?.();
  const response = await localChatControl(row.actor_sso_id, row.chat_id, 'local-send', {
    messageId: row.submission_action_id, text: prompt, expectedRunId: runId, intent: 'send',
  });
  const result = outcome(row, response);
  if (result.ok) await recordAccepted(row);
  return result;
}

/** Unknown delivery is reconciled only through the durable native receipt. */
export async function reconcileLocalCardPrompt(row: LarkCardInteraction): Promise<DispatchResult> {
  const response = await localChatControl(row.actor_sso_id, row.chat_id, 'local-receipt', { messageId: row.submission_action_id });
  const result = outcome(row, response);
  if (result.ok) await recordAccepted(row);
  return result;
}
