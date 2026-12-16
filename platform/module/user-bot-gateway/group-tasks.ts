import 'server-only';

import { getUserBySsoId } from '../auth/users';
import type { SessionIdentity } from '../auth';
import { requireDevboxUse } from '../agents/access';
import { queryWeaconRows, queryOneWeaconRow, withWeaconTransaction } from '../rds';
import { ensureChatStatusSchema } from '../rds/schema';
import { resolveRequirementForTask } from '../teams';
import { teamActorIds } from '../teams/http';
import { chatSettings } from '../tasks/app-server';
import { CHAT_STATUSES, isChatStatus, type ChatStatus } from '../tasks/chat-status';
import { getChatForOperator, getTaskForChatOwner, type TaskChatRow, type TaskRow } from '../tasks/registry';
import type { UserBotRuntimeConfig } from '../user-bots/registry';
import { getGroupWorktreeBinding } from './group-worktrees';
import { GROUP_TASKS_PAGE_SIZE, type GroupTasksCard } from './group-tasks-card';
import { authorizeGroupTasksRequester, type GroupTasksRequester } from './group-tasks-access';

const RUNNABLE = new Set(['ready', 'ready_with_warnings']);

export async function groupTasksContext(config: Pick<UserBotRuntimeConfig, 'id' | 'ownerSsoId'>, feishuChatId: string) {
  const binding = await getGroupWorktreeBinding(config.id, feishuChatId);
  if (!binding || binding.owner_sso_id !== config.ownerSsoId) throw new Error('当前群尚未绑定有效的平台需求，请先检查 Bot 群需求绑定。');
  const user = await getUserBySsoId(config.ownerSsoId);
  if (!user) throw new Error('Bot 所有者身份已不可用');
  const identity: SessionIdentity = { ssoId: user.sso_id, username: user.username ?? '', email: user.email ?? '' };
  const requirement = await resolveRequirementForTask(binding.requirement_id, teamActorIds(identity));
  if (requirement.team_id !== binding.team_id || requirement.feishu_chat_id !== feishuChatId) throw new Error('群需求绑定已失效');
  await ensureChatStatusSchema();
  return { binding, identity, requirement };
}

export async function listGroupTasks(config: UserBotRuntimeConfig, feishuChatId: string, page: number, requester: GroupTasksRequester): Promise<GroupTasksCard> {
  if (!Number.isSafeInteger(page) || page < 1 || page > 1_000_000) throw new Error('页码无效');
  const { identity, requirement } = await groupTasksContext(config, feishuChatId);
  await authorizeGroupTasksRequester(config, requester, requirement.id);
  const aliases = new Set(teamActorIds(identity).map((id) => id.toLowerCase()));
  const statusParams = CHAT_STATUSES.map(() => '?').join(',');
  return withWeaconTransaction(async (tx) => {
    const grouped = await tx.query<{ status: ChatStatus; count: number }>(
      `SELECT tc.status, COUNT(*) AS count FROM weacon_task_chats tc
         JOIN weacon_tasks task ON task.task_id = tc.task_id
        WHERE tc.chat_kind NOT IN ('temporary-chat', 'local-chat') AND task.requirement_id = ? AND tc.status IN (${statusParams}) GROUP BY tc.status`,
      [requirement.id, ...CHAT_STATUSES],
    );
    const total = grouped.reduce((sum, row) => sum + Number(row.count), 0);
    if (page > Math.max(1, Math.ceil(total / GROUP_TASKS_PAGE_SIZE))) throw new Error('页码超出范围，请重新发送 /tasks 查看最新清单。');
    const rows = await tx.query<{
      number: string; title: string | null; status: ChatStatus; task_name: string; owner_name: string | null;
      owner_sso_id: string; owner_email: string | null; agent_owner: string | null; agent_owner_email: string | null;
      source_owner: string | null; source_email: string | null; session_id: string | null; archived_at: string | null; task_status: string;
    }>(
      `SELECT CAST(tc.id AS CHAR) AS number, tc.title, tc.status, task.name AS task_name,
              tc.owner_sso_id, owner.name AS owner_name, owner.email AS owner_email,
              agent.owner_sso_id AS agent_owner, agent_owner.email AS agent_owner_email,
              collaboration.source_owner_sso_id AS source_owner, source_owner.email AS source_email,
              tc.session_id, task.archived_at, task.status AS task_status
         FROM weacon_task_chats tc JOIN weacon_tasks task ON task.task_id = tc.task_id
         LEFT JOIN weacon_users owner ON owner.sso_id = tc.owner_sso_id
         LEFT JOIN weacon_agents agent ON agent.agent_id = task.agent_id
         LEFT JOIN weacon_users agent_owner ON agent_owner.sso_id = agent.owner_sso_id
         LEFT JOIN weacon_chat_collaborations collaboration ON collaboration.chat_id = tc.chat_id
         LEFT JOIN weacon_users source_owner ON source_owner.sso_id = collaboration.source_owner_sso_id
        WHERE tc.chat_kind NOT IN ('temporary-chat', 'local-chat') AND task.requirement_id = ? AND tc.status IN (${statusParams})
        ORDER BY FIELD(tc.status, ${statusParams}), tc.id
        LIMIT ${GROUP_TASKS_PAGE_SIZE} OFFSET ${(page - 1) * GROUP_TASKS_PAGE_SIZE}`,
      [requirement.id, ...CHAT_STATUSES, ...CHAT_STATUSES],
    );
    return {
      requirementId: requirement.id, requirementName: requirement.name, generatedAt: new Date().toISOString(), page, total,
      counts: Object.fromEntries(grouped.map((row) => [row.status, Number(row.count)])),
      rows: rows.map((row) => ({
        number: String(row.number), title: row.title || '未命名对话', status: row.status, taskName: row.task_name,
        ownerName: row.owner_name || '未命名成员',
        availability: row.archived_at ? 'Task 已归档' : !row.session_id ? '尚未开始对话' : !RUNNABLE.has(row.task_status) ? 'Task 不可运行'
          : [row.owner_sso_id, row.owner_email, row.agent_owner, row.agent_owner_email, row.source_owner, row.source_email]
            .some((id) => id && aliases.has(id.toLowerCase())) ? '续聊时校验开发机权限' : '仅查看',
      })),
    };
  });
}

export interface GroupTaskResumeGuard {
  botId: number;
  feishuChatId: string;
  requirementId: number;
  actorSsoId: string;
  agentId: string;
  sessionId: string;
  requester?: GroupTasksRequester;
}

export async function resolveGroupTaskResume(config: UserBotRuntimeConfig, feishuChatId: string, number: string, requester: GroupTasksRequester, frozenChatId?: string | null) {
  const { requirement, identity } = await groupTasksContext(config, feishuChatId);
  await authorizeGroupTasksRequester(config, requester, requirement.id);
  const rows = await queryWeaconRows<{ chat_id: string }>(
    `SELECT tc.chat_id FROM weacon_task_chats tc JOIN weacon_tasks task ON task.task_id = tc.task_id
      WHERE tc.chat_kind NOT IN ('temporary-chat', 'local-chat') AND tc.id = ? AND task.requirement_id = ?`, [number, requirement.id],
  );
  const targetId = rows[0]?.chat_id;
  if (!targetId || (frozenChatId && targetId !== frozenChatId)) throw new Error('没有找到当前需求下的该编号对话，或目标已发生变化。');
  const chat = await getChatForOperator(identity.ssoId, targetId);
  if (!chat) throw new Error('你没有续聊该对话的操作权限');
  const task = await getTaskForChatOwner(chat.owner_sso_id, chat.task_id);
  assertTaskResumable(chat, task, requirement.id);
  await requireDevboxUse(task!.agent_id, identity);
  const guard: GroupTaskResumeGuard = {
    botId: config.id, feishuChatId, requirementId: requirement.id, actorSsoId: config.ownerSsoId,
    agentId: task!.agent_id, sessionId: chat.session_id!,
    requester: {
      sender_kind: requester.sender_kind, sender_open_id: requester.sender_open_id,
      sender_sso_id: requester.sender_sso_id, sender_external_id: requester.sender_external_id,
      ...(requester.digital_employee_json ? { digital_employee_json: requester.digital_employee_json } : {}),
    },
  };
  return { chat, task: task!, guard, identity, requirement };
}

function assertTaskResumable(chat: TaskChatRow, task: TaskRow | null, requirementId: number): void {
  if (chat.chat_kind === 'temporary-chat') throw new Error('临时对话不支持 Bot 续聊');
  if (!task || task.requirement_id !== requirementId || task.archived_at || !RUNNABLE.has(task.status)) throw new Error('目标 Task 已归档、已移出当前需求或暂时不可运行');
  if (!isChatStatus(chat.status)) throw new Error('目标对话没有有效的状态标记');
  if (!chat.session_id) throw new Error('目标对话尚未产生 session，无法续聊，请先进入平台开始对话');
  if (chat.chat_kind === 'feature-chat' && chatSettings(chat.settings_json).featureInitialization?.status !== 'ready') throw new Error('目标需求对话尚未初始化完成');
}

/** Queued commands recheck live authorization and binding immediately before dispatch. */
export async function validateGroupTaskResume(chat: TaskChatRow, task: TaskRow, guard: GroupTaskResumeGuard): Promise<void> {
  const bot = await queryOneWeaconRow<{
    owner_sso_id: string; owner_open_id: string; team_id: number | null; allow_group_mentions_from_others: number | boolean; allow_cross_team_group_mentions: number | boolean;
  }>(`SELECT owner_sso_id, owner_open_id, team_id, allow_group_mentions_from_others, allow_cross_team_group_mentions
        FROM weacon_user_bots WHERE id = ? AND conversation_enabled = 1`, [guard.botId]);
  if (!bot || bot.owner_sso_id !== guard.actorSsoId) throw new Error('Bot 绑定或所有者已发生变化');
  const context = await groupTasksContext({ id: guard.botId, ownerSsoId: guard.actorSsoId }, guard.feishuChatId);
  // Old owner-only queue payloads have no requester and keep their original authorization.
  if (guard.requester) await authorizeGroupTasksRequester({
    ownerOpenId: bot.owner_open_id, ownerSsoId: bot.owner_sso_id, teamId: bot.team_id, allowGroupMentionsFromOthers: Boolean(bot.allow_group_mentions_from_others),
    allowCrossTeamGroupMentions: Boolean(bot.allow_cross_team_group_mentions),
  }, guard.requester, context.requirement.id);
  const current = await getChatForOperator(context.identity.ssoId, chat.chat_id);
  if (!current) throw new Error('对话操作权限已被撤销');
  const currentTask = await getTaskForChatOwner(current.owner_sso_id, current.task_id);
  if (context.requirement.id !== guard.requirementId || currentTask?.task_id !== task.task_id || currentTask.agent_id !== guard.agentId
    || current.session_id !== guard.sessionId || current.provider !== chat.provider || current.owner_sso_id !== chat.owner_sso_id) throw new Error('续聊目标或群需求绑定已发生变化');
  assertTaskResumable(current, currentTask, guard.requirementId);
  await requireDevboxUse(currentTask.agent_id, context.identity);
}
