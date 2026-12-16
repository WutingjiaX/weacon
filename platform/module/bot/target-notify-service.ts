import 'server-only';
import { getAgent } from '../agents/registry';
import { authenticateBoundAgent } from '../devbox/keys';
import { resolveOpenIdsByEmails, UnresolvedLarkRecipientsError } from '../lark/users';
import { buildAgentNotificationCard } from '../lark/notification-card';
import { requireMainBotNotifyPermission } from './notify-permissions';
import { existingTargetNotify, enqueueTargetNotify } from './target-notify-store';
import { TargetNotifyError, targetNotifyExpired, validateTargetNotify } from './notify-target';
import { ensureTargetNotifySchema } from '../rds/schema';

export async function authorizeTargetNotify(req: Request, agentId: unknown) {
  if (typeof agentId !== 'string' || !agentId || agentId.length > 64) throw new TargetNotifyError(401, 'INVALID_AGENT_CREDENTIAL', '开发机身份无效');
  const auth = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  const agent = await getAgent(agentId);
  if (!auth || !agent) throw new TargetNotifyError(401, 'INVALID_AGENT_CREDENTIAL', '开发机身份无效');
  const identity = await authenticateBoundAgent(auth, agentId, agent.device_type);
  if (!identity.ok || !identity.ownerSsoId || identity.ownerSsoId !== agent.owner_sso_id) throw new TargetNotifyError(401, 'INVALID_AGENT_CREDENTIAL', '开发机凭证无效');
  return { agent, owner: identity.ownerSsoId };
}
export async function submitTargetNotify(context: Awaited<ReturnType<typeof authorizeTargetNotify>>, raw: unknown) {
  const input = validateTargetNotify(raw);
  await ensureTargetNotifySchema();
  await requireMainBotNotifyPermission(context.owner);
  const existing = await existingTargetNotify(context.owner, context.agent.agent_id, input);
  if (existing) return existing;
  if (targetNotifyExpired(input.createdAt)) throw new TargetNotifyError(410, 'NOTIFY_EXPIRED', '通知已超过 10 分钟有效期');
  if (Date.parse(input.createdAt) > Date.now() + 60_000) throw new TargetNotifyError(400, 'INVALID_NOTIFY_TIME', '通知时间超前，请检查本机时钟');
  let openIds: string[];
  try { openIds = await resolveOpenIdsByEmails(input.targetUsersEmail); }
  catch (error) {
    // Contact visibility failures are terminal, whereas transport errors remain retryable.
    if (error instanceof UnresolvedLarkRecipientsError) {
      throw new TargetNotifyError(422, 'TARGET_EMAIL_UNREACHABLE', `以下邮箱无法通过主 Bot 解析，请检查邮箱及应用可见范围：${error.emails.join(', ')}`);
    }
    throw error;
  }
  if (openIds.length !== input.targetUsersEmail.length) throw new Error('主 Bot 收件人解析不完整');
  const card = buildAgentNotificationCard({ ...input, devboxName: context.agent.name?.trim() || context.agent.hostname || context.agent.agent_id });
  return enqueueTargetNotify(context.owner, context.agent.agent_id, input, card, openIds);
}
