import 'server-only';

import { queryOneWeaconRow } from '../rds';
import { requireDevboxUse } from '../agents/access';
import { dispatchAction } from '../agents/registry';
import { getChatForOperator, getTaskForChatOwner } from './registry';
import { listUserSessionReferenceCandidates } from './user-session-reference-sources';
import {
  cancelUnusedUserSessionReference, createUserSessionReference, getUserSessionReference,
  listUserSessionReferences, listUserSessionReferenceSessions, markUserSessionReferencesUsed,
  type UserSessionReferenceRow,
} from './user-session-reference-store';

export interface UserReferenceMention {
  kind: 'user'; userId: string; referenceId: string; label: string; token?: string;
}
export interface RawUserReferenceMention { kind?: string; userId?: string; referenceId?: string; label?: string; token?: string }
export class UserSessionReferenceError extends Error {
  constructor(message: string, public code = 'USER_REFERENCES_UNAVAILABLE', public status = 409) { super(message); }
}

export async function userReferenceActorIds(ssoId: string): Promise<string[]> {
  const user = await queryOneWeaconRow<{ email: string | null }>('SELECT email FROM weacon_users WHERE sso_id = ?', [ssoId]);
  return [...new Set([ssoId, user?.email].filter((id): id is string => Boolean(id)))];
}

export async function userReferenceContext(actorSsoId: string, chatId: string) {
  const chat = await getChatForOperator(actorSsoId, chatId, { allowSharedContinue: true });
  if (!chat) throw new UserSessionReferenceError('当前对话不存在或不可操作', 'USER_REFERENCES_FORBIDDEN', 403);
  const task = await getTaskForChatOwner(chat.owner_sso_id, chat.task_id);
  if (!task || task.archived_at || task.status === 'deleting' || task.archive_job_id || !task.requirement_id) {
    throw new UserSessionReferenceError('当前 Task 未关联需求、正在归档或已删除');
  }
  const settings = typeof chat.settings_json === 'string' ? JSON.parse(chat.settings_json) as Record<string, unknown> : chat.settings_json;
  if (settings?.userReferencesDeleting) throw new UserSessionReferenceError('当前对话正在删除');
  const actorIds = await userReferenceActorIds(actorSsoId);
  if (chat.viewer_access !== 'shared') await requireDevboxUse(task.agent_id, { ssoId: actorSsoId, username: '', email: actorIds.find((id) => id !== actorSsoId) ?? '' });
  return { chat, task };
}

export async function requireUserReferenceCapability(agentId: string): Promise<void> {
  const dispatch = await dispatchAction(agentId, { type: 'aiagent-capabilities' }, { timeoutMs: 20_000 });
  const body = dispatch.body as { ok?: boolean; error?: string; result?: { userSessionReferences?: number } } | null;
  if (!dispatch.ok || !body?.ok) throw new UserSessionReferenceError(body?.error || '当前 DevBox 暂不可用，请重连后重试');
  if (body.result?.userSessionReferences !== 1) throw new UserSessionReferenceError('当前 DevBox Agent 尚不支持 User 会话引用，请升级 weacon-agent', 'USER_REFERENCES_AGENT_UPGRADE_REQUIRED');
}

export function publicUserSessionReference(ref: UserSessionReferenceRow) {
  return { id: ref.id, userId: ref.user_id, userName: ref.user_name, status: ref.status,
    total: Number(ref.total), completed: Number(ref.completed), error: ref.error, used: Boolean(ref.used_at) };
}

/** Click-to-prefetch. Failed/cancelled snapshots always get a new immutable id. */
export async function prepareUserSessionReference(actorSsoId: string, chatId: string, userId: string) {
  if (!userId || userId.length > 128) throw new UserSessionReferenceError('无效的用户 ID', 'USER_REFERENCES_INVALID_USER', 400);
  const { task } = await userReferenceContext(actorSsoId, chatId);
  const candidates = await listUserSessionReferenceCandidates({ taskId: task.task_id,
    actorIds: await userReferenceActorIds(actorSsoId), currentChatId: chatId });
  const candidate = candidates.find((item) => item.userId === userId);
  if (!candidate?.enabled) throw new UserSessionReferenceError('该用户在当前需求下没有可读取的 session');
  await requireUserReferenceCapability(task.agent_id);
  const ref = await createUserSessionReference({ targetChatId: chatId, targetTaskId: task.task_id,
    targetAgentId: task.agent_id, actorSsoId, requirementId: task.requirement_id!, userId,
    userName: candidate.label, sources: candidate.sources });
  const { startUserSessionReferenceRuntime } = await import('./user-session-reference-runtime');
  startUserSessionReferenceRuntime();
  return ref;
}

/** All entry points resolve references server-side; browser paths/providers are ignored. */
export async function resolveUserSessionReferences(input: {
  actorSsoId: string; chatId: string; mentions: RawUserReferenceMention[]; allowPreparing?: boolean;
}): Promise<UserReferenceMention[]> {
  const selected = [...new Map(input.mentions.filter((item) => item.kind === 'user' && item.userId)
    .map((item) => [item.userId!, item])).values()];
  if (!selected.length) return [];
  const { task } = await userReferenceContext(input.actorSsoId, input.chatId);
  const candidates = await listUserSessionReferenceCandidates({ taskId: task.task_id,
    actorIds: await userReferenceActorIds(input.actorSsoId), currentChatId: input.chatId });
  const result: UserReferenceMention[] = [];
  for (const mention of selected) {
    const candidate = candidates.find((item) => item.userId === mention.userId);
    if (!candidate?.enabled) throw new UserSessionReferenceError('引用用户或其会话已不可访问，请重新选择');
    let ref = mention.referenceId ? await getUserSessionReference(mention.referenceId) : null;
    if (!ref) ref = await prepareUserSessionReference(input.actorSsoId, input.chatId, candidate.userId);
    if (ref.target_chat_id !== input.chatId || ref.target_task_id !== task.task_id || ref.target_agent_id !== task.agent_id
      || ref.requirement_id !== task.requirement_id || ref.user_id !== candidate.userId || ref.actor_sso_id !== input.actorSsoId) {
      throw new UserSessionReferenceError('用户引用不属于当前对话或需求', 'USER_REFERENCES_FORBIDDEN', 403);
    }
    if (ref.status === 'failed') throw new UserSessionReferenceError(ref.error || '会话资料准备失败，请重新选择用户');
    if (ref.status === 'deleting' || ref.status === 'deleted') throw new UserSessionReferenceError('会话资料已失效，请移除后重新选择用户');
    if (ref.status !== 'ready') {
      if (input.allowPreparing) {
        result.push({ kind: 'user', userId: candidate.userId, referenceId: ref.id, label: candidate.label, token: mention.token });
        continue;
      }
      throw new UserSessionReferenceError('正在准备用户会话资料，草稿已保留，请准备完成后发送', 'USER_REFERENCES_PREPARING');
    }
    const sessions = await listUserSessionReferenceSessions(ref.id);
    const current = new Map(candidate.sources.map((item) => [item.chatId, item]));
    if (!sessions.length || sessions.some((row) => {
      const source = current.get(row.source_chat_id);
      return !source || source.sessionId !== row.session_id || source.agentId !== row.source_agent_id || row.status !== 'ready';
    })) throw new UserSessionReferenceError('来源会话已删除或变更，请重新选择用户');
    if (!ref.used_at && sessions.length !== current.size) {
      await cancelUnusedUserSessionReference(ref.id, input.chatId, input.actorSsoId);
      await prepareUserSessionReference(input.actorSsoId, input.chatId, candidate.userId);
      throw new UserSessionReferenceError('该用户新增了会话，正在补充资料，请准备完成后发送', 'USER_REFERENCES_PREPARING');
    }
    result.push({ kind: 'user', userId: candidate.userId, referenceId: ref.id, label: candidate.label, token: mention.token });
  }
  return result;
}

export async function holdUserSessionReferences(mentions: UserReferenceMention[], chatId: string): Promise<void> {
  await markUserSessionReferencesUsed(mentions.map((item) => item.referenceId), chatId);
}

export async function cancelDraftUserSessionReferences(actorSsoId: string, chatId: string, userId: string): Promise<void> {
  const refs = await listUserSessionReferences(chatId, actorSsoId);
  for (const ref of refs.filter((row) => row.user_id === userId && !row.used_at)) {
    await cancelUnusedUserSessionReference(ref.id, chatId, actorSsoId);
  }
  const { startUserSessionReferenceRuntime } = await import('./user-session-reference-runtime');
  startUserSessionReferenceRuntime();
}
