import 'server-only';
import { getTaskForChatOwner } from '../tasks/registry';
import { chatSettings } from '../tasks/app-server';
import { readApiSettings, resolveApiModel } from './store';
import { apiModelAlias } from './types';
import { executeWeacon } from '../rds';
import { admitCodexSource } from './source';

/** Authorization metadata only: never persist a prompt, Key or bearer token.
 * Keep the Bot origin, but routing always comes from the
 * server-prepared dispatch and cannot be replaced by that projection. */
export function codexApiDispatchSnapshot(payload: unknown, projection?: unknown): Record<string, unknown> | undefined {
  const value = payload as Record<string, unknown>;
  if (!value?.codexApi) return undefined;
  const extra = projection && typeof projection === 'object' && !Array.isArray(projection) ? projection as Record<string, unknown> : {};
  return { ...(typeof extra.origin === 'string' ? { origin: extra.origin } : {}), provider: 'codex',
    taskId: value.taskId, chatId: value.chatId, operation: value.operation ?? 'turn',
    ...(value.command ? { command: value.command } : {}), codexApi: value.codexApi };
}

export async function settleCodexApiAction(actionId: string | undefined, stage: string): Promise<void> {
  if (!actionId || !['chat-done', 'chat-failed'].includes(stage)) return;
  await executeWeacon(`UPDATE weacon_action_dispatches SET status = ?
    WHERE action_id = ? AND action_type = 'task-chat-send-codex'
      AND status NOT IN ('done', 'failed')
      AND JSON_CONTAINS_PATH(request_payload, 'one', '$.codexApi') = 1`,
  [stage === 'chat-done' ? 'done' : 'failed', actionId]);
}

/** Common admission guard for browser, Bot, queued, scheduled and child turns. */
export async function prepareCodexApiAction(
  agentId: string, action: { type: string; payload?: unknown }, actionId: string,
  probe: () => Promise<boolean>,
): Promise<typeof action> {
  if (action.type !== 'task-chat-send-codex') return action;
  const payload = { ...action.payload as Record<string, unknown> };
  // Never trust a caller-supplied ticket, upstream or personal provider binding.
  delete payload.codexApi;
  const operation = String(payload.operation ?? 'turn');
  if (operation !== 'turn' && !(operation === 'command' && ['compact', 'review'].includes(String(payload.command)))) return { ...action, payload };
  const chat = await admitCodexSource(String(payload.chatId ?? ''), payload.taskId);
  const settings = chatSettings(chat.settings_json);
  if (!payload.sessionId && settings.codexApiSummary && operation === 'turn') {
    payload.text = `以下为用户检查过的原对话可读摘要，供本次新对话参考：\n${settings.codexApiSummary}\n\n本轮请求：\n${String(payload.text ?? '')}`;
  }
  if (!settings.codexApi) {
    if (String((payload.settings as Record<string, unknown> | undefined)?.model ?? settings.model ?? '').startsWith('weacon-api:')) throw new Error('个人 API 会话缺少来源绑定，请重新选择');
    return { ...action, payload };
  }
  const task = await getTaskForChatOwner(chat.owner_sso_id, chat.task_id);
  if (!task || task.agent_id !== agentId) throw new Error('Codex 开发机归属不匹配');
  const { model } = resolveApiModel(await readApiSettings(chat.owner_sso_id), settings.codexApi);
  if (!await probe()) throw new Error('个人 API 直连需要升级 weacon-agent 并启用 Codex app-server');
  if (settings.effort && !model.efforts.includes(settings.effort)) throw new Error('当前推理强度不在声明的档位中，请重新选择');
  if (!model.images && Array.isArray(payload.resources) && payload.resources.some((entry) => entry?.kind === 'image')) throw new Error('当前模型未声明支持图片输入');
  return { ...action, payload: {
    ...payload,
    settings: { ...(payload.settings as Record<string, unknown> ?? {}), codexApi: settings.codexApi, model: model.id, effort: settings.effort ?? '' },
    codexApi: { binding: settings.codexApi, alias: apiModelAlias(settings.codexApi), actionId },
  } };
}
