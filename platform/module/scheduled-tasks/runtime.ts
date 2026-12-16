import 'server-only';

import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dispatchAction, getAgent } from '../agents/registry';
import { canUseDevbox } from '../agents/access';
import { getDefaultDevboxAgentId } from '../auth/user-settings';
import { getUserBySsoId } from '../auth/users';
import { analyticsEventId, deleteAnalyticsEventBestEffort, markAnalyticsEventSucceededBestEffort, recordAnalyticsBestEffort } from '../analytics/events';
import { notifyScheduledTaskDispatchFailed, notifyScheduledTaskTriggered } from '../bot/scheduled-task-notifier';
import { chatSettings } from '../tasks/app-server';
import { buildWeaconChatContextSystemPrompt } from '../tasks/chat-context-prompt';
import { ensureFeatureProviderSessions } from '../tasks/chat-session-transfer';
import { featureSessionsPrompt, initializeFeatureSessions, markFeatureInitializationFailed } from '../tasks/feature-chat-initialization';
import { createChat, deleteChatById, ensureFeatureWorkspaceTask, getChatById, getFeatureWorkspaceTask, getTask, getTaskRequirementPrompt, updateChatSession, updateChatSettings, updateTaskStatus, touchChatUserMessage } from '../tasks/registry';
import { isAppServerProvider, isChatProvider, providerAction } from '../tasks/providers';
import { blockingSetupFailure } from '../tasks/setup-readiness';
import { resolveWritableRequirementForTask } from '../teams';
import {
  beginScheduledRun, claimScheduledRun, disableInvalidScheduledTask, finishScheduledRun, listDueScheduledTasks,
  markScheduledRunChatCreated, markScheduledRunDispatching, listQueuedScheduledRuns, recordSchedulerHeartbeat,
  recoverScheduledRuns, type ClaimedScheduledRun, type ScheduledTaskRow,
} from './registry';
import { formatScheduledChatTitle } from './time';

const RUNTIME_KEY = Symbol.for('weacon.scheduled-task-runtime');
type RuntimeGlobal = typeof globalThis & { [RUNTIME_KEY]?: NodeJS.Timeout };
let tickRunning = false;
let lastScheduleScanAt = 0;

function schedulerActive(): boolean {
  const override = process.env.WEACON_SCHEDULER_ENABLED?.trim();
  if (override === '1') return true;
  if (override === '0') return false;
  const releaseId = process.env.WEACON_RELEASE_ID?.trim();
  const stateFile = process.env.WEACON_PLATFORM_RUNTIME_STATE?.trim();
  if (releaseId && stateFile) {
    try {
      const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { live?: { id?: string } | null };
      return state.live?.id === releaseId;
    } catch {
      return false;
    }
  }
  return process.env.NODE_ENV !== 'production';
}

async function runSchedule(schedule: ScheduledTaskRow, claim: ClaimedScheduledRun): Promise<void> {
  if (!await beginScheduledRun(claim.runId)) return;
  let dispatchAttempted = false;
  try {
    let agentId = schedule.agent_id;
    let taskId = schedule.task_id;
    let provider = schedule.provider;
    if (schedule.target_type === 'requirement') {
      if (!schedule.team_id || !schedule.requirement_id || !schedule.prompt?.trim()) throw new Error('需求定时任务配置不完整');
      const owner = await getUserBySsoId(schedule.owner_sso_id);
      const actorIds = [...new Set([schedule.owner_sso_id, owner?.email].filter((item): item is string => Boolean(item)))];
      const requirement = await resolveWritableRequirementForTask(schedule.requirement_id, actorIds).catch(async () => {
        await disableInvalidScheduledTask(schedule.schedule_id, null, null);
        throw new Error('目标需求已不存在或不可访问，定时任务已自动关闭');
      });
      if (requirement.team_id !== schedule.team_id) {
        await disableInvalidScheduledTask(schedule.schedule_id, null, null);
        throw new Error('目标需求已不属于配置的团队，定时任务已自动关闭');
      }
      agentId = await getDefaultDevboxAgentId(schedule.owner_sso_id);
      const agent = agentId ? await getAgent(agentId) : null;
      provider = isChatProvider(agent?.default_ai_agent_provider) ? agent.default_ai_agent_provider : null;
      if (!agentId || !agent || agent.owner_sso_id !== schedule.owner_sso_id || !provider) {
        throw new Error('请先配置可用的默认 DevBox 和默认 AI Agent');
      }
      let featureTask = await getFeatureWorkspaceTask(schedule.owner_sso_id, schedule.requirement_id);
      if (!featureTask || featureTask.agent_id !== agentId) {
        const ensured = await ensureFeatureWorkspaceTask({
          taskId: randomUUID(), ownerSsoId: schedule.owner_sso_id, requirementId: schedule.requirement_id,
          agentId, name: requirement.name, description: requirement.description ?? undefined,
          featureId: String(schedule.requirement_id), workspaceKind: 'feature', repos: [],
        });
        featureTask = ensured.task;
      }
      if (featureTask.status !== 'ready') {
        const workspace = await dispatchAction(agentId, { type: 'task-create', payload: {
          taskId: featureTask.task_id, featureId: String(schedule.requirement_id), workspaceKind: 'feature', repos: [],
        } });
        if (!workspace.ok && workspace.status !== 504) {
          await updateTaskStatus(featureTask.task_id, 'failed').catch(() => undefined);
          throw new Error('需求工作区创建失败');
        }
      }
      taskId = featureTask.task_id;
    }
    if (!agentId || !taskId || !provider || !schedule.prompt?.trim()) {
      throw new Error('定时任务配置不完整');
    }
    const owner = await getUserBySsoId(schedule.owner_sso_id);
    const canUseAgent = await canUseDevbox(agentId, {
      ssoId: schedule.owner_sso_id,
      username: owner?.username ?? '',
      email: owner?.email ?? '',
    });
    if (!canUseAgent) {
      await disableInvalidScheduledTask(schedule.schedule_id, schedule.agent_id, schedule.task_id);
      throw new Error('目标 DevBox 已不再共享给当前用户，定时任务已自动关闭');
    }
    const task = await getTask(schedule.owner_sso_id, taskId);
    if (!task || task.agent_id !== agentId) {
      await disableInvalidScheduledTask(schedule.schedule_id, schedule.agent_id, schedule.task_id);
      throw new Error('目标任务或 DevBox 已不存在，定时任务已自动关闭');
    }
    if (schedule.target_type === 'task') {
      if (task.archived_at || task.status === 'deleting' || task.status === 'delete_failed') {
        throw new Error('目标任务已归档或正在删除，不可启动定时对话');
      }
      if (task.worktree_status !== 'ready') {
        throw new Error(`目标任务工作区尚未就绪（${task.worktree_status}）`);
      }
      // Setup warnings do not block a first turn; use the same setup gate as
      // interactive sends rather than the combined display status.
      const setupFailure = blockingSetupFailure(task);
      if (setupFailure) throw new Error(setupFailure.error);
    }
    const sessionId = schedule.target_type === 'requirement'
      ? provider === 'claude-code' || provider === 'pi' || provider === 'dsh' ? randomUUID() : ''
      : schedule.provider === 'claude-code' || schedule.provider === 'pi' || schedule.provider === 'dsh' ? randomUUID() : '';
    const existingChat = await getChatById(claim.chatId);
    if (!existingChat) {
      await createChat({
        chatId: claim.chatId, taskId: task.task_id, ownerSsoId: schedule.owner_sso_id, provider,
        title: formatScheduledChatTitle(schedule.name, claim.scheduledFor),
        chatKind: schedule.target_type === 'requirement' ? 'feature-chat' : 'task-chat',
        settings: schedule.target_type === 'requirement'
          ? { featureInitialization: { status: 'initializing', total: 0, completed: 0, sessions: [] } }
          : undefined,
      });
      await recordAnalyticsBestEffort({
        eventId: analyticsEventId('chat_created', claim.chatId), eventName: 'chat_created', eventSource: 'server',
        actorSsoId: schedule.owner_sso_id, entityType: 'chat', entityId: claim.chatId, correlationId: claim.chatId,
        result: 'success', properties: { chat_id: claim.chatId, task_id: task.task_id, provider },
      });
    }
    if (schedule.target_type === 'requirement') {
      const owner = await getUserBySsoId(schedule.owner_sso_id);
      const actorIds = [...new Set([schedule.owner_sso_id, owner?.email].filter((item): item is string => Boolean(item)))];
      await ensureFeatureProviderSessions({
        targetAgentId: agentId, taskId: task.task_id, requirementId: schedule.requirement_id!,
      });
      try {
        await initializeFeatureSessions({
          chatId: claim.chatId, teamId: schedule.team_id!, requirementId: schedule.requirement_id!,
          targetAgentId: agentId, actorIds,
        });
      } catch (error) {
        await markFeatureInitializationFailed({
          agentId, requirementId: schedule.requirement_id!, chatId: claim.chatId, error,
        });
        throw error;
      }
    }
    await markScheduledRunChatCreated(claim.runId, task.task_id);
    const cwdRepo = task.repos[0]?.name;
    const cwdPath = '.';
    const promptEventId = analyticsEventId('prompt_submitted', claim.actionId);
    await recordAnalyticsBestEffort({
      eventId: promptEventId, eventName: 'prompt_submitted', eventSource: 'server',
      actorSsoId: schedule.owner_sso_id, entityType: 'chat', entityId: claim.chatId, correlationId: claim.actionId,
      properties: {
        chat_id: claim.chatId, provider, is_first_turn: true,
        attachment_count: 0, trigger: schedule.trigger_source === 'manual' ? 'user' : 'scheduled',
      },
    });
    if (!await markScheduledRunDispatching(claim.runId)) return;
    dispatchAttempted = true;
    const baseRequirementSystemPrompt = await getTaskRequirementPrompt(task.task_id);
    const initializedChat = schedule.target_type === 'requirement' ? await getChatById(claim.chatId) : null;
    const sessionsSystemPrompt = initializedChat ? featureSessionsPrompt(chatSettings(initializedChat.settings_json)) : null;
    const requirementSystemPrompt = [
      buildWeaconChatContextSystemPrompt({
        chatId: claim.chatId,
        taskId: task.task_id,
        provider,
        scheduledTrigger: {
          polltaskId: schedule.polltask_id,
          schedulerTaskId: schedule.schedule_id,
          schedulerRunId: claim.runId,
        },
      }),
      baseRequirementSystemPrompt,
      sessionsSystemPrompt,
    ].filter(Boolean).join('\n\n');
    const dispatch = await dispatchAction(task.agent_id, {
      type: providerAction(provider),
      payload: {
        operation: isAppServerProvider(provider) ? 'turn' : undefined,
        ...(provider === 'dsh' ? { turnOrigin: 'scheduled' } : {}),
        taskId: task.task_id, chatId: claim.chatId, sessionId: sessionId || undefined, text: schedule.prompt, resume: false,
        cwdRepo, cwdPath, settings: chatSettings(null),
        fullAccess: isAppServerProvider(provider) ? true : undefined,
        subagentEnabled: false,
        requirementSystemPrompt: requirementSystemPrompt ?? undefined,
      },
    }, { timeoutMs: 120_000, actionId: claim.actionId });
    if (!dispatch.ok) {
      const error = (dispatch.body as { error?: string } | null)?.error || 'DevBox 拒绝启动对话';
      if (dispatch.status === 504) {
        await finishScheduledRun(claim.runId, { status: 'unknown', error: `派发结果未知：${error}` });
        return;
      }
      dispatchAttempted = false;
      await deleteAnalyticsEventBestEffort(promptEventId);
      throw new Error(error);
    }
    const result = dispatch.body && typeof dispatch.body === 'object'
      ? (dispatch.body as { result?: { sessionId?: unknown } }).result : undefined;
    const effectiveSessionId = sessionId || (typeof result?.sessionId === 'string' ? result.sessionId : '');
    await Promise.all([
      markAnalyticsEventSucceededBestEffort(promptEventId),
      updateChatSettings(schedule.owner_sso_id, claim.chatId, { cwdRepo, cwdPath }),
      touchChatUserMessage(claim.chatId),
      ...(effectiveSessionId ? [updateChatSession(claim.chatId, effectiveSessionId)] : []),
    ]);
    await finishScheduledRun(claim.runId, { status: 'running' });
    await notifyScheduledTaskTriggered(claim.actionId)
      .catch((error: unknown) => console.warn('[weacon-scheduler] trigger notification failed:', error));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (dispatchAttempted) {
      await finishScheduledRun(claim.runId, { status: 'unknown', error: `派发结果未知：${message}` });
    } else {
      await deleteChatById(claim.chatId).catch(() => undefined);
      await deleteAnalyticsEventBestEffort(analyticsEventId('chat_created', claim.chatId));
      await finishScheduledRun(claim.runId, { status: 'failed', error: message, clearChat: true });
      await notifyScheduledTaskDispatchFailed({
        ownerSsoId: schedule.owner_sso_id, agentId: schedule.agent_id, actionId: claim.actionId,
        taskId: schedule.task_id, scheduleName: schedule.name, provider: schedule.provider, error: message,
      }).catch((notifyError: unknown) => console.warn('[weacon-scheduler] failure notification failed:', notifyError));
    }
  }
}

async function runWithAgentLimit(items: Array<{ schedule: ScheduledTaskRow; claim: ClaimedScheduledRun }>): Promise<void> {
  const groups = new Map<string, Array<{ schedule: ScheduledTaskRow; claim: ClaimedScheduledRun }>>();
  for (const item of items) {
    const key = item.schedule.agent_id
      || (item.schedule.target_type === 'requirement' ? `requirement-owner:${item.schedule.owner_sso_id}` : item.claim.runId);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  const queues = [...groups.values()];
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(4, queues.length) }, async () => {
    while (cursor < queues.length) {
      const queue = queues[cursor++];
      for (const item of queue) await runSchedule(item.schedule, item.claim);
    }
  }));
}

async function tick(): Promise<void> {
  if (tickRunning) return;
  if (!schedulerActive()) return;
  tickRunning = true;
  try {
    const scanSchedules = Date.now() - lastScheduleScanAt >= 30_000;
    if (scanSchedules) {
      lastScheduleScanAt = Date.now();
      await recoverScheduledRuns();
    }
    const queued = await listQueuedScheduledRuns();
    await runWithAgentLimit(queued.flatMap(({ run, schedule }) => run.chat_id ? [{ schedule, claim: {
      runId: run.run_id, chatId: run.chat_id, actionId: run.action_id, scheduledFor: run.scheduled_for,
    } }] : []));
    const due = scanSchedules ? await listDueScheduledTasks() : [];
    const claimed = await Promise.all(due.map((schedule) => claimScheduledRun(schedule)));
    await runWithAgentLimit(claimed.flatMap((claim) => claim ? [{ schedule: claim.schedule, claim }] : []));
    if (scanSchedules) await recordSchedulerHeartbeat(process.env.WEACON_RELEASE_ID?.trim() || null);
  } catch (error) {
    await recordSchedulerHeartbeat(
      process.env.WEACON_RELEASE_ID?.trim() || null,
      error instanceof Error ? error.message : String(error),
    ).catch(() => undefined);
    throw error;
  } finally {
    tickRunning = false;
  }
}

export function startScheduledTaskRuntime(): void {
  const state = globalThis as RuntimeGlobal;
  if (state[RUNTIME_KEY]) return;
  void tick().catch((error: unknown) => console.error('[weacon-scheduler] tick failed:', error));
  const timer = setInterval(() => {
    void tick().catch((error: unknown) => console.error('[weacon-scheduler] tick failed:', error));
  }, 1_000);
  timer.unref();
  state[RUNTIME_KEY] = timer;
}

/** Persistence precedes this best-effort wakeup; the live poller recovers missed wakes. */
export function wakeScheduledTaskRuntime(): void {
  startScheduledTaskRuntime();
  void tick().catch((error: unknown) => console.error('[weacon-scheduler] wake failed:', error));
}
