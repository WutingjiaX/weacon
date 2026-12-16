import 'server-only';
import fs from 'node:fs';
import {
  claimTaskArchiveJob,
  completeArchivedTask,
  completeTaskArchiveJob,
  failTaskArchiveJob,
  recoverTaskArchiveJobs,
} from './registry';
import { dispatchAction, getAgent } from '../agents/registry';
import { getTask, listRunningChatLocations } from '../tasks/registry';
import { scheduleUserSessionReferenceCleanup } from '../tasks/user-session-reference-store';
import { archiveRepos, taskArchivePayload, validArchiveCommits } from './protocol';

const RUNTIME_KEY = Symbol.for('weacon.task-archive-runtime');
type RuntimeGlobal = typeof globalThis & { [RUNTIME_KEY]?: NodeJS.Timeout };
let tickRunning = false;

function runtimeActive(): boolean {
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
  return process.env.WEACON_DATABASE_MODE === 'local' || process.env.NODE_ENV !== 'production';
}

async function tick(): Promise<void> {
  if (tickRunning || !runtimeActive()) return;
  tickRunning = true;
  try {
    await recoverTaskArchiveJobs();
    for (;;) {
      const job = await claimTaskArchiveJob();
      if (!job) break;
      let archivedCount = 0;
      try {
        const taskIds = Array.isArray(job.task_ids) ? job.task_ids : JSON.parse(job.task_ids) as string[];
        for (const taskId of taskIds) {
          const task = await getTask(job.owner_sso_id, taskId);
          if (!task) throw new Error(`任务不存在或无权访问：${taskId}`);
          const running = await listRunningChatLocations(job.owner_sso_id);
          if (running.some((chat) => chat.task_id === task.task_id)) {
            throw new Error(`任务仍有正在运行的对话，请停止后再归档：${task.name}`);
          }
          const agent = await getAgent(task.agent_id);
          if (!agent || agent.owner_sso_id !== job.owner_sso_id) {
            throw new Error(`开发机不存在或无权访问：${task.name}`);
          }
          const expectedRepos = archiveRepos(task.repos);
          const capability = await dispatchAction(agent.agent_id, { type: 'aiagent-capabilities' }, {
            persist: false, affectsCircuitBreaker: false,
          });
          if (!capability.ok) throw new Error(`无法检查开发机归档能力，请稍后重试：${task.name}`);
          const payload = taskArchivePayload(task.task_id, expectedRepos,
            (capability.body as { result?: unknown } | null)?.result);
          if (agent.device_type === 'devbox') {
            const terminal = await dispatchAction(agent.agent_id, {
              type: 'terminal-ticket',
              payload: { taskId: task.task_id, operation: 'purge' },
            });
            const terminalBody = terminal.body as { result?: { running?: boolean }; error?: string } | null;
            if (!terminal.ok || terminalBody?.result?.running !== false) {
              throw new Error(terminalBody?.error ?? `无法终止 Task Shell：${task.name}`);
            }
          }
          await scheduleUserSessionReferenceCleanup({ targetTaskId: task.task_id });
          const archived = await dispatchAction(agent.agent_id, {
            type: 'task-archive', payload,
          }, { timeoutMs: 10 * 60_000 });
          const archivedBody = archived.body as {
            result?: { commits?: Array<{ name: string; targetPath: string; commit: string }> };
            error?: string;
          } | null;
          if (!archived.ok) {
            if (agent.device_type === 'devbox') {
              await dispatchAction(agent.agent_id, {
                type: 'terminal-ticket', payload: { taskId: task.task_id, operation: 'restore' },
              }).catch(() => undefined);
            }
            throw new Error(archivedBody?.error ?? `开发机归档失败：${task.name}`);
          }
          const commits = archivedBody?.result?.commits;
          if (!validArchiveCommits(commits, expectedRepos)) throw new Error(`开发机返回的 worktree commit 快照不完整或路径不匹配：${task.name}`);
          if (!await completeArchivedTask(job, task.task_id, commits)) {
            throw new Error(`归档任务状态已变化，请重试：${task.name}`);
          }
          archivedCount += 1;
        }
        await completeTaskArchiveJob(job, archivedCount);
      } catch (error) {
        await failTaskArchiveJob(job, error instanceof Error ? error.message : String(error), archivedCount);
      }
    }
  } finally {
    tickRunning = false;
  }
}

export function startTaskArchiveRuntime(): void {
  const state = globalThis as RuntimeGlobal;
  if (state[RUNTIME_KEY]) return;
  void tick().catch((error: unknown) => console.error('[weacon-task-archive] tick failed:', error));
  const timer = setInterval(() => {
    void tick().catch((error: unknown) => console.error('[weacon-task-archive] tick failed:', error));
  }, 5_000);
  timer.unref();
  state[RUNTIME_KEY] = timer;
}
