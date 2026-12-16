import 'server-only';
import { queryOneWeaconRow } from '../rds';
import { digitalEmployeesSchemaAvailable, digitalEmployeePrincipalsSchemaAvailable } from '../rds/schema';
import { DigitalEmployeeAuthorizationError, findDigitalEmployee, findDigitalEmployeePrincipal, parseDigitalEmployeeGrant, validateDigitalEmployeeGrant, type DigitalEmployeeGrant } from '../auth/digital-employees';
import { resolveCachedEmailByUserId } from '../lark/user-email-cache';
import { resolveEmailByUserId } from '../lark/users';

type OwnerConfig = { id?: number; ownerSsoId: string; teamId?: number | null;
  allowGroupMentionsFromOthers?: boolean; allowCrossTeamGroupMentions?: boolean };

async function assertCurrentUserBot(config: OwnerConfig): Promise<void> {
  if (config.id === undefined) return;
  const bot = await queryOneWeaconRow<{ id: number }>(
    'SELECT id FROM weacon_user_bots WHERE id = ? AND owner_sso_id = ? AND team_id IS NULL AND conversation_enabled = 1',
    [config.id, config.ownerSsoId]);
  if (!bot) throw new DigitalEmployeeAuthorizationError('Bot 已关闭或所有者已变更');
}

export type DigitalEmployeeSender = {
  sender_kind?: string | null;
  digital_employee_json?: unknown;
};

/** Persisted delegation is not authority until its exact grant is checked again. */
export async function authorizedDigitalEmployee(
  config: OwnerConfig, sender: DigitalEmployeeSender,
): Promise<DigitalEmployeeGrant | null> {
  const grant = parseDigitalEmployeeGrant(sender.digital_employee_json);
  if (!grant) return null;
  if (sender.sender_kind !== 'user' || config.teamId != null) throw new DigitalEmployeeAuthorizationError('当前消息不支持数字员工授权');
  await assertCurrentUserBot(config);
  if (grant.version === 2 && grant.botOwnerSsoId !== config.ownerSsoId) throw new DigitalEmployeeAuthorizationError('目标 Bot 所有者已变更');
  await validateDigitalEmployeeGrant(grant.version === 2 ? grant.ownerSsoId : config.ownerSsoId, grant);
  return grant;
}

/** Cheap pre-batch check: no contact request and no cached grant can authorize a turn. */
export async function isDigitalEmployeeCandidate(config: OwnerConfig, userId: string): Promise<boolean> {
  if (config.teamId != null || !userId || !await digitalEmployeesSchemaAvailable()) return false;
  const global = await digitalEmployeePrincipalsSchemaAvailable();
  const configured = await queryOneWeaconRow<{ id: string }>(
    global
      ? 'SELECT id FROM weacon_user_digital_employees WHERE feishu_user_id = ? AND revoked_at IS NULL LIMIT 1'
      : 'SELECT id FROM weacon_user_digital_employees WHERE owner_sso_id = ? AND feishu_user_id = ? AND revoked_at IS NULL LIMIT 1',
    global ? [userId] : [config.ownerSsoId, userId]);
  return Boolean(configured);
}

/** Share a live verification within the event when checking an employee's delegation. */
export function senderEmailResolver(userId: string): (fresh?: boolean) => Promise<string> {
  let verified: Promise<string> | undefined;
  let email: Promise<string> | undefined;
  return (fresh = false) => {
    if (fresh) return verified ??= resolveEmailByUserId(userId);
    return verified ?? (email ??= resolveCachedEmailByUserId(userId));
  };
}

export async function resolveDigitalEmployee(
  config: OwnerConfig, userId: string, resolveEmail = senderEmailResolver(userId),
): Promise<DigitalEmployeeGrant | null> {
  if (!await isDigitalEmployeeCandidate(config, userId)) return null;
  await assertCurrentUserBot(config);
  if (await digitalEmployeePrincipalsSchemaAvailable()) {
    const grant = await findDigitalEmployeePrincipal(userId, await resolveEmail(true));
    return grant ? { ...grant, version: 2, botOwnerSsoId: config.ownerSsoId } : null;
  }
  return findDigitalEmployee(config.ownerSsoId, userId, await resolveEmail(true));
}

/** User1 is the permission principal; User2 remains the target Bot/resource owner. */
export async function assertDigitalEmployeeGroupAccess(config: OwnerConfig, grant: DigitalEmployeeGrant, chatId: string, requirementId?: number): Promise<void> {
  const owner = grant.ownerSsoId === config.ownerSsoId;
  if (owner && requirementId === undefined) return;
  if ((!owner && !config.allowGroupMentionsFromOthers) || config.id === undefined) throw new DigitalEmployeeAuthorizationError('Bot 未允许其他用户发起群聊协同');
  const { getGroupWorktreeBinding } = await import('./group-worktrees');
  const { resolveRequirementForTask } = await import('../teams');
  const binding = await getGroupWorktreeBinding(config.id, chatId);
  if (!binding || binding.owner_sso_id !== config.ownerSsoId) throw new DigitalEmployeeAuthorizationError('群需求绑定已失效');
  if (requirementId !== undefined && Number(binding.requirement_id) !== Number(requirementId)) throw new DigitalEmployeeAuthorizationError('群需求绑定已发生变化');
  if (owner) return;
  try {
    await resolveRequirementForTask(binding.requirement_id, config.allowCrossTeamGroupMentions ? config.ownerSsoId : grant.ownerSsoId);
  } catch (error) {
    const detail = error instanceof Error ? error.message : '权限校验失败';
    throw new DigitalEmployeeAuthorizationError(`授权人 ${grant.ownerSsoId} 暂时无法访问当前群需求（${detail}）。请检查授权人的开发空间权限和群绑定；数字员工无需单独注册或加入。`);
  }
}

export interface DigitalEmployeeOwnerTakeover { ssoId: string; openId: string; userId?: string }

/** Callback tenant identity is checked with the platform Bot, never cross-app open_id. */
export async function digitalEmployeeOwnerTakeover(grant: DigitalEmployeeGrant, openId: string, userId?: string): Promise<DigitalEmployeeOwnerTakeover | undefined> {
  if (!userId || userId === grant.userId) return undefined;
  const owner = await queryOneWeaconRow<{ email: string }>('SELECT email FROM weacon_users WHERE sso_id = ?', [grant.ownerSsoId]);
  if (!owner?.email || (await resolveEmailByUserId(userId)).toLowerCase() !== owner.email.toLowerCase()) return undefined;
  return { ssoId: grant.ownerSsoId, openId, userId };
}

/** Covers ordinary turns, FIFO messages, and interaction workers with one live check. */
export async function validateDigitalEmployeeMessage(messageId: string | number, expected?: DigitalEmployeeGrant, takeover?: DigitalEmployeeOwnerTakeover): Promise<DigitalEmployeeGrant | null> {
  if (!await digitalEmployeesSchemaAvailable()) {
    if (expected) throw new DigitalEmployeeAuthorizationError('数字员工授权记录暂不可用');
    return null;
  }
  const id = typeof messageId === 'number' ? String(messageId) : /^user-bot:(\d+)$/.exec(messageId)?.[1];
  if (!id) {
    if (expected) throw new DigitalEmployeeAuthorizationError('数字员工原始消息编号无效');
    return null;
  }
  const row = await queryOneWeaconRow<DigitalEmployeeSender & { bot_id: number; feishu_chat_id: string;
    target_task_id: string | null; target_requirement_id: number | null; card_action_conversation_kind: string | null;
    owner_sso_id: string; owner_open_id: string; team_id: number | null; enabled: number; allow_group_mentions_from_others: number; allow_cross_team_group_mentions: number }>(
    `SELECT message.sender_kind, message.digital_employee_json, message.bot_id, message.feishu_chat_id,
       bot.owner_sso_id, bot.owner_open_id, bot.team_id, bot.conversation_enabled AS enabled,
       bot.allow_group_mentions_from_others, bot.allow_cross_team_group_mentions, message.target_task_id, target.requirement_id AS target_requirement_id,
       message.card_action_conversation_kind
       FROM weacon_user_bot_messages message JOIN weacon_user_bots bot ON bot.id = message.bot_id
       LEFT JOIN weacon_tasks target ON target.task_id = message.target_task_id WHERE message.id = ?`, [id]);
  if (!row?.digital_employee_json) {
    if (expected) throw new DigitalEmployeeAuthorizationError('数字员工原始消息已不可用');
    return null;
  }
  const stored = parseDigitalEmployeeGrant(row.digital_employee_json);
  if (expected && (!stored || (['id', 'ownerSsoId', 'email', 'userId', 'version', 'botOwnerSsoId'] as const).some((key) => stored[key] !== expected[key]))) throw new DigitalEmployeeAuthorizationError('数字员工消息身份已发生变化');
  if (!row.enabled) throw new DigitalEmployeeAuthorizationError('Bot 已关闭');
  // The per-message Bot owner is persisted in the grant JSON, not a message-table column.
  if (stored?.version === 2 && stored.botOwnerSsoId !== row.owner_sso_id) throw new DigitalEmployeeAuthorizationError('目标 Bot 所有者已变更');
  // Explicit form targets keep their existing target-owner checks; they may be outside the group default Task.
  const groupTarget = stored?.version === 2 && !row.card_action_conversation_kind;
  if (groupTarget && row.target_task_id && row.target_requirement_id == null) throw new DigitalEmployeeAuthorizationError('目标 Task 已失效');
  const requirementId = groupTarget ? row.target_requirement_id ?? undefined : undefined;
  const config = { id: row.bot_id, ownerSsoId: row.owner_sso_id, teamId: row.team_id,
    allowGroupMentionsFromOthers: Boolean(row.allow_group_mentions_from_others), allowCrossTeamGroupMentions: Boolean(row.allow_cross_team_group_mentions) };
  if (takeover) {
    const sameBotOwner = stored?.ownerSsoId === row.owner_sso_id && row.owner_sso_id === takeover.ssoId && row.owner_open_id === takeover.openId;
    const validOwner = sameBotOwner || (stored?.version === 2
      ? await digitalEmployeeOwnerTakeover(stored, takeover.openId, takeover.userId)
      : false);
    if (row.sender_kind !== 'user' || row.team_id != null || !stored || stored.ownerSsoId !== takeover.ssoId || !validOwner) {
      throw new DigitalEmployeeAuthorizationError('回答对应的 Bot 所有者已变更');
    }
    await assertDigitalEmployeeGroupAccess(config, stored, row.feishu_chat_id, requirementId);
    return stored;
  }
  const grant = await authorizedDigitalEmployee(config, row);
  if (grant) await assertDigitalEmployeeGroupAccess(config, grant, row.feishu_chat_id, requirementId);
  return grant;
}
