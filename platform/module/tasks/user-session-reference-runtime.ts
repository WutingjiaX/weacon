import 'server-only';

import fs from 'node:fs';
import { dispatchAction } from '../agents/registry';
import { userSessionReferenceSchemaAvailable } from '../rds/schema';
import { cleanupChatSessionTransfer, downloadChatSession } from './chat-session-transfer';
import { listUserSessionReferenceCandidates } from './user-session-reference-sources';
import { userReferenceActorIds, userReferenceContext, requireUserReferenceCapability } from './user-session-references';
import {
  claimUserSessionReference, claimUserSessionReferenceCleanup, expireUnusedUserSessionReferences,
  failUserSessionReference, getUserSessionReference, listUserSessionReferenceCleanup,
  listUserSessionReferenceSessions, markUserSessionReferenceDeleted, markUserSessionReferenceReady,
  renewUserSessionReferenceLease, updateUserSessionReferenceSession,
  listUserSessionReferenceTransferCleanup, markUserSessionReferenceTransferCleaned,
  type UserSessionReferenceRow,
} from './user-session-reference-store';

export async function userReferenceAction(ref: UserSessionReferenceRow, operation: string, extra: Record<string, unknown> = {}) {
  const dispatched = await dispatchAction(ref.target_agent_id, { type: 'chat-session-transfer', payload: {
    operation, taskId: ref.target_task_id, chatId: ref.target_chat_id, referenceId: ref.id, ...extra,
  } }, { timeoutMs: 120_000 });
  const body = dispatched.body as { ok?: boolean; error?: string; result?: Record<string, unknown> } | null;
  if (!dispatched.ok || !body?.ok) throw new Error(body?.error || `用户会话资料处理失败 (${dispatched.status})`);
  if (!body.result || typeof body.result !== 'object' || Array.isArray(body.result)) throw new Error('用户会话资料操作尚未确认完成，请稍后重试');
  return body.result;
}

async function validate(ref: UserSessionReferenceRow): Promise<void> {
  const current = await getUserSessionReference(ref.id);
  if (!current || current.status !== 'preparing' || current.lease_token !== ref.lease_token) throw new Error('资料准备已取消');
  const { task } = await userReferenceContext(ref.actor_sso_id, ref.target_chat_id);
  if (task.task_id !== ref.target_task_id || task.agent_id !== ref.target_agent_id || task.requirement_id !== ref.requirement_id) throw new Error('当前 Task 需求或开发机已变更');
  if (!await renewUserSessionReferenceLease(ref.id, ref.lease_token!)) throw new Error('资料准备租约已失效');
}

/** Durable lease plus Agent tombstones fence every write, including retries after a restart. */
export async function prepareClaimedUserSessionReference(ref: UserSessionReferenceRow): Promise<void> {
  let leaseLost = false;
  const renew = setInterval(() => {
    void renewUserSessionReferenceLease(ref.id, ref.lease_token!).then((ok) => { if (!ok) leaseLost = true; }).catch(() => { leaseLost = true; });
  }, 20_000);
  renew.unref?.();
  try {
    await validate(ref);
    await requireUserReferenceCapability(ref.target_agent_id);
    await userReferenceAction(ref, 'user-reference-init');
    const sessions = await listUserSessionReferenceSessions(ref.id);
    const candidates = await listUserSessionReferenceCandidates({ taskId: ref.target_task_id,
      actorIds: await userReferenceActorIds(ref.actor_sso_id), currentChatId: ref.target_chat_id });
    const sources = new Map(candidates.find((item) => item.userId === ref.user_id)?.sources.map((item) => [item.chatId, item]) ?? []);
    const assertActive = async () => { if (leaseLost) throw new Error('资料准备租约已失效'); await validate(ref); };
    for (const session of sessions) {
      await assertActive();
      const source = sources.get(session.source_chat_id);
      if (!source || source.sessionId !== session.session_id || source.agentId !== session.source_agent_id) throw new Error('来源对话已删除或不再属于当前需求');
      if (session.status === 'ready') continue;
      if (source.provider === 'antigravity') throw new Error('Antigravity 会话资料引用尚未开放');
      const snapshot = await downloadChatSession({ sourceAgentId: source.agentId, targetAgentId: ref.target_agent_id,
        chatId: source.chatId, taskId: source.taskId, sessionId: source.sessionId, provider: source.provider,
        transferId: session.transfer_id, assertActive });
      await assertActive();
      await userReferenceAction(ref, 'user-reference-materialize', { sourceChatId: source.chatId, transferId: session.transfer_id,
        metadata: { ...snapshot, sourceTaskId: source.taskId, sourceChatId: source.chatId, sessionId: source.sessionId, title: source.title } });
      if (!await updateUserSessionReferenceSession(ref.id, source.chatId, ref.lease_token!, snapshot)) throw new Error('资料准备已取消');
      // Cache cleanup is retried durably after publication if either agent disconnects here.
      try {
        await cleanupChatSessionTransfer(source.agentId, session.transfer_id);
        if (source.agentId !== ref.target_agent_id) await cleanupChatSessionTransfer(ref.target_agent_id, session.transfer_id);
        await markUserSessionReferenceTransferCleaned(ref.id, source.chatId);
      } catch { /* the ready-reference sweeper retains the transfer ids */ }
    }
    await assertActive();
    // Re-read authorization/source membership after lengthy IO, immediately before publishing.
    const latest = await listUserSessionReferenceCandidates({ taskId: ref.target_task_id,
      actorIds: await userReferenceActorIds(ref.actor_sso_id), currentChatId: ref.target_chat_id });
    const available = new Set(latest.find((item) => item.userId === ref.user_id)?.sources.map((item) => `${item.chatId}:${item.sessionId}`));
    if (sessions.some((item) => !available.has(`${item.source_chat_id}:${item.session_id}`))) throw new Error('来源会话已失效');
    const completed = await listUserSessionReferenceSessions(ref.id);
    await userReferenceAction(ref, 'user-reference-publish', { manifest: {
      userId: ref.user_id, userName: ref.user_name, requirementId: ref.requirement_id,
      targetTaskId: ref.target_task_id, targetChatId: ref.target_chat_id, referenceId: ref.id,
      sessions: completed.map((item) => ({ sourceChatId: item.source_chat_id, sourceTaskId: item.source_task_id,
        sessionId: item.session_id, provider: item.provider, title: item.title,
        byteSize: Number(item.byte_size), sha256: item.sha256, snapshotAt: item.snapshot_at })),
    } });
    // A lost lease may already belong to a recovery worker. Only durable cleanup jobs may
    // tombstone the reference; an old worker must never delete a newer worker's publication.
    await markUserSessionReferenceReady(ref.id, ref.lease_token!);
  } catch (error) {
    await failUserSessionReference(ref.id, ref.lease_token!, error instanceof Error ? error.message : String(error));
  } finally { clearInterval(renew); }
}

export async function cleanupClaimedUserSessionReference(ref: UserSessionReferenceRow): Promise<void> {
  const renew = setInterval(() => { void renewUserSessionReferenceLease(ref.id, ref.lease_token!).catch(() => {}); }, 20_000);
  renew.unref?.();
  try {
    const failures: unknown[] = [];
    try { await userReferenceAction(ref, 'user-reference-cleanup'); }
    catch (error) { failures.push(error); }
    const sessions = await listUserSessionReferenceSessions(ref.id);
    for (const session of sessions) {
      // Both export and upload caches are private to this reference, even on a single machine.
      // Revoke both private transfer ids before discarding their durable index.
      const agents = [...new Set([session.source_agent_id, ref.target_agent_id])];
      for (const agentId of agents) {
        try { await cleanupChatSessionTransfer(agentId, session.transfer_id, true); }
        catch (error) { failures.push(error); }
      }
    }
    if (failures.length) throw failures[0];
    await markUserSessionReferenceDeleted(ref.id, ref.lease_token!);
  } finally { clearInterval(renew); }
}

function activeRelease(): boolean {
  const releaseId = process.env.WEACON_RELEASE_ID?.trim();
  const stateFile = process.env.WEACON_PLATFORM_RUNTIME_STATE?.trim();
  if (releaseId && stateFile) {
    try {
      // Candidate requests must be reviewable before cutover. Database leases fence
      // these jobs across both serving releases; retired builds must stay inactive.
      const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { live?: { id?: string }; candidate?: { id?: string } };
      return state.live?.id === releaseId || state.candidate?.id === releaseId;
    }
    catch { return false; }
  }
  return process.env.WEACON_DATABASE_MODE === 'local' || process.env.NODE_ENV !== 'production';
}
const KEY = Symbol.for('weacon.user-session-references.runtime');
interface Runtime { timer?: ReturnType<typeof setInterval>; running: boolean }
type RuntimeGlobal = typeof globalThis & { [KEY]?: Runtime };
export function startUserSessionReferenceRuntime(): void {
  const global = globalThis as RuntimeGlobal;
  const state = global[KEY] ??= { running: false };
  if (state.timer) return;
  const tick = async () => {
    if (state.running || !activeRelease()) return;
    state.running = true;
    try {
      if (!await userSessionReferenceSchemaAvailable()) return;
      await expireUnusedUserSessionReferences();
      for (const session of await listUserSessionReferenceTransferCleanup(10)) {
        try {
          await cleanupChatSessionTransfer(session.source_agent_id, session.transfer_id);
          if (session.source_agent_id !== session.target_agent_id) await cleanupChatSessionTransfer(session.target_agent_id, session.transfer_id);
          await markUserSessionReferenceTransferCleaned(session.reference_id, session.source_chat_id);
        } catch { /* retry on the next sweep; no session bytes are stored in Platform */ }
      }
      for (const candidate of await listUserSessionReferenceCleanup(10)) {
        const ref = await claimUserSessionReferenceCleanup(candidate.id);
        if (ref) await cleanupClaimedUserSessionReference(ref).catch(() => {});
      }
      const ref = await claimUserSessionReference();
      if (ref) await prepareClaimedUserSessionReference(ref);
    } catch (error) { console.warn('[weacon-user-reference] worker failed:', error instanceof Error ? error.message : String(error)); }
    finally { state.running = false; }
  };
  void tick();
  state.timer = setInterval(() => void tick(), 5_000);
  state.timer.unref?.();
}
