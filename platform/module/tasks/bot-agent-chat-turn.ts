import 'server-only';

import { getUserBySsoId } from '../auth/users';
import { queryOneWeaconRow } from '../rds';
import { digitalEmployeesSchemaAvailable } from '../rds/schema';
import { resolveRequirementForTask } from '../teams';
import { validateDigitalEmployeeMessage } from '../user-bot-gateway/digital-employees';
import { authorizeBotAgentChat, prepareScopedAgentFiles, resolveAgentChatTarget, type AgentChatRef } from './agent-chats';
import { providerAction } from './providers';
import type { TaskChatRow } from './registry';

/** First launch is supplied by the Bot inbox worker, never by an Action request body. */
export interface BotAgentFirstTurn {
  botId: number;
  messageId: number;
  systemPromptPrefix: string;
  systemPromptSuffix: string;
}

const FIRST_TURN_RECEIPT = `(dispatch.status IN ('accepted', 'done', 'chat-done')
  OR (dispatch.response_status BETWEEN 200 AND 299 AND JSON_UNQUOTE(JSON_EXTRACT(dispatch.response_body, '$.ok')) = 'true'))`;

export async function requireBotAgentFirstTurnReceipt(chat: Pick<TaskChatRow, 'task_id' | 'provider' | 'chat_id' | 'session_id'>,
  body: Record<string, unknown>): Promise<void> {
  if (body.resume !== true || !chat.session_id || chat.session_id !== body.sessionId) {
    throw new Error('Bot Agent 对话尚未启动，请在飞书中发起首轮');
  }
  // A timeout may mark the inbox running before the Provider accepts the turn.
  const accepted = await queryOneWeaconRow(
      `SELECT message.id FROM weacon_bot_chat_origins origin
        JOIN weacon_user_bot_messages message ON message.id = origin.source_message_id AND message.bot_id = origin.bot_id
          AND message.target_chat_id = origin.chat_id AND message.target_task_id = ? AND message.target_provider = ?
        LEFT JOIN weacon_action_dispatches dispatch ON dispatch.action_id = message.action_id
       WHERE origin.chat_id = ? AND (message.status = 'succeeded' OR ${FIRST_TURN_RECEIPT})`,
      [chat.task_id, chat.provider, chat.chat_id],
  );
  // Bot deletion removes its inbox; the original server-authored projection remains.
  const receipt = accepted ?? await queryOneWeaconRow(
      `SELECT dispatch.action_id FROM weacon_bot_chat_origins origin
        JOIN weacon_tasks task ON task.task_id = ?
        JOIN weacon_action_dispatches dispatch ON dispatch.agent_id = task.agent_id
          AND dispatch.updated_at >= DATE_SUB(origin.chat_created_at, INTERVAL 1 SECOND)
       WHERE origin.chat_id = ? AND origin.chat_type = 'group'
         AND NOT EXISTS (SELECT 1 FROM weacon_user_bots bot WHERE bot.id = origin.bot_id)
         AND dispatch.action_type = ? AND ${FIRST_TURN_RECEIPT}
         AND JSON_UNQUOTE(JSON_EXTRACT(dispatch.request_payload, '$.origin')) = 'user_bot'
         AND JSON_UNQUOTE(JSON_EXTRACT(dispatch.request_payload, '$.chatId')) = origin.chat_id
         AND JSON_UNQUOTE(JSON_EXTRACT(dispatch.request_payload, '$.taskId')) = task.task_id
         AND JSON_UNQUOTE(JSON_EXTRACT(dispatch.request_payload, '$.provider')) = ?
         AND JSON_EXTRACT(dispatch.request_payload, '$.operation') IS NULL
       LIMIT 1`,
      [chat.task_id, chat.chat_id, providerAction(chat.provider), chat.provider],
  );
  if (!receipt) throw new Error('Bot Agent 首轮尚未确认启动，请稍后续聊');
}

export async function prepareBotAgentTurn(chat: TaskChatRow, ref: AgentChatRef, body: Record<string, unknown>,
  actionId: string, firstTurn?: BotAgentFirstTurn) {
  const { taskAgentRuntime: _suppliedRuntime, ...payload } = body;
  if (!firstTurn) {
    await requireBotAgentFirstTurnReceipt(chat, body);
    return { payload, requiresStableRuntime: false };
  }
  if (body.resume === true || (chat.session_id && chat.session_id !== body.sessionId)) {
    throw new Error('Bot Agent 首轮不能续接已有会话');
  }
  if (ref.source_message_id !== String(firstTurn.messageId)) throw new Error('Bot Agent 首轮的消息或群聊绑定已失效');

  const digitalEmployeeColumn = await digitalEmployeesSchemaAvailable() ? 'message.digital_employee_json' : 'NULL AS digital_employee_json';
  const origin = await queryOneWeaconRow<{
    owner_sso_id: string; owner_open_id: string; sender_kind: 'app' | 'user' | null; sender_sso_id: string | null; sender_open_id: string | null;
    digital_employee_json: unknown; requirement_id: number; allow_group_mentions_from_others: number;
    allow_cross_team_group_mentions: number;
  }>(
    `SELECT bot.owner_sso_id, bot.owner_open_id, message.sender_kind, message.sender_sso_id, message.sender_open_id,
            ${digitalEmployeeColumn}, binding.requirement_id, bot.allow_group_mentions_from_others, bot.allow_cross_team_group_mentions
       FROM weacon_bot_chat_origins origin
       JOIN weacon_user_bots bot ON bot.id = origin.bot_id AND bot.scope = 'user' AND bot.conversation_enabled = 1
       JOIN weacon_user_bot_messages message ON message.id = origin.source_message_id AND message.bot_id = bot.id
         AND message.conversation_id = origin.conversation_id AND message.feishu_chat_id = origin.feishu_chat_id
         AND message.target_chat_id = origin.chat_id AND message.chat_type = 'group'
       JOIN weacon_user_bot_group_worktrees binding ON binding.bot_id = bot.id AND binding.feishu_chat_id = origin.feishu_chat_id
         AND binding.owner_sso_id = bot.owner_sso_id AND binding.task_id = message.target_task_id
         AND binding.requirement_id = origin.requirement_id
       JOIN weacon_tasks task ON task.task_id = binding.task_id AND task.requirement_id = binding.requirement_id
      WHERE origin.chat_id = ? AND origin.chat_type = 'group' AND bot.id = ? AND message.id = ? AND message.action_id = ?
        AND message.status = 'dispatching' AND message.target_task_id = ? AND message.target_provider = ? AND bot.owner_sso_id = ?`,
    [chat.chat_id, firstTurn.botId, firstTurn.messageId, actionId, chat.task_id, chat.provider, chat.owner_sso_id],
  );
  if (!origin) throw new Error('Bot Agent 首轮的消息或群聊绑定已失效');

  const delegate = origin.digital_employee_json ? await validateDigitalEmployeeMessage(firstTurn.messageId) : null;
  const actorSsoId = origin.sender_kind !== 'app'
    ? delegate?.ownerSsoId ?? origin.sender_sso_id
      ?? (origin.sender_open_id && origin.sender_open_id === origin.owner_open_id ? origin.owner_sso_id : null)
    : null;
  const allowCrossTeam = Boolean(origin.allow_group_mentions_from_others && origin.allow_cross_team_group_mentions);
  if (actorSsoId !== origin.owner_sso_id && (!origin.allow_group_mentions_from_others
    || (origin.sender_kind === 'app' ? !allowCrossTeam : !actorSsoId))) {
    throw new Error('Bot 未允许当前发起人使用群聊协同');
  }
  const requirementActor = allowCrossTeam ? origin.owner_sso_id : actorSsoId ?? origin.owner_sso_id;
  const requirementUser = await getUserBySsoId(requirementActor);
  await resolveRequirementForTask(origin.requirement_id,
    [...new Set([requirementActor, requirementUser?.email].filter((id): id is string => Boolean(id)))]);
  const target = { scope: ref.agent_scope, agentId: Number(ref.agent_legacy_id),
    ...(ref.agent_team_id == null ? {} : { teamId: Number(ref.agent_team_id) }) };
  const owner = await authorizeBotAgentChat({ target, ownerSsoId: origin.owner_sso_id, actorSsoId, allowCrossTeam });
  const config = await resolveAgentChatTarget(owner, target, false);
  if (config.globalId !== Number(ref.agent_config_id) || Number(config.revision ?? 1) !== Number(ref.agent_revision_at_create)) {
    throw new Error('Bot Agent 绑定的配置版本已变化，请在群聊中重新发起对话');
  }
  if (config.agentsMd.length > 16_000) throw new Error('Bot 绑定 Agent 的 AGENTS.md 不能超过 16000 个字符');

  const prepared = prepareScopedAgentFiles(config, chat);
  const instructions = config.agentsMd.trim();
  const agentPrompt = [
    instructions ? `<bound-user-agent name=${JSON.stringify(config.name)}>\n${instructions}\n</bound-user-agent>` : null,
    `完整 Agent 资产位于 ${prepared.path}，AGENTS.md 为入口，按原相对路径读取 wiki/、skills/ 等文件。`,
  ].filter(Boolean).join('\n');
  return {
    payload: { ...payload, taskAgentRuntime: prepared.runtime, requirementSystemPrompt:
      [firstTurn.systemPromptPrefix, agentPrompt, firstTurn.systemPromptSuffix].filter(Boolean).join('\n\n') },
    requiresStableRuntime: true,
  };
}
