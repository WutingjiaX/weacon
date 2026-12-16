import { withTerminalTaskLock } from '../terminal-task-lock.js';
import { withChatAgentRuntime } from './task-agent-runtime.js';
import { exec, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reposRoot, ensureReposRoot } from '../identity.js';
import { sendCallback } from '../callback.js';
import { logMsg, readActionHistory } from '../logger.js';
import {
  aiagentCapabilities,
  taskAutomationCancel,
  taskAutomationList,
  taskAutomationRetry,
  taskAutomationScan,
  taskChatSendCodex,
  taskAddRepo,
  taskArchive,
  taskCreate,
  taskDelete,
  taskChatSend,
  taskList,
} from './tasks.js';
import { acquireRepoLock, listBusyRepos } from './repo-runtime.js';
import { acquireRepoCloneSlot, repoCloneCommand, repoCloneQueueSnapshot } from './repo-clone-scheduler.js';
import { killListeningProcess } from './ports.js';
import { fileList, fileSearch } from './files.js';
import { chatResource } from './chat-resources.js';
import { chatSessionTransfer } from './chat-session-transfer.js';
import { chatSearch } from './chat-search.js';
import { taskGit } from './git.js';
import { taskScriptManager } from '../scripts/manager.js';
import {
  discoverRepositories,
  linkExistingRepository,
  listManagedRepositories,
  unlinkRepository,
  repositoryDefaultBranch,
} from '../repositories/registry.js';
import { readPortInventory } from '../port-inventory.js';
import { issueTerminalTicket } from '../terminal.js';
import { taskChatSendTraex } from './traex-chat.js';
import { fileRead, fileWrite } from './file-content.js';
import { dispatchSubagentInjection } from '../subagent-injection.js';
import { taskChatSendPi } from './pi-chat.js';
import { taskChatSendDsh } from './dsh-chat.js';
import { taskChatSendAntigravity } from './antigravity-chat.js';
import { taskChatTitleGenerate } from './chat-title.js';
import { pluginAction } from './plugin.js';
import { agentControl } from './agent-control.js';
import { withTemporaryChatAction } from './temporary-chat.js';
import { resetTemporaryChat } from './temporary-chat-reset.js';
import { forgetBotContext } from '../bot-context-runtime.js';
import { withChatCreationTurn } from '../chat-creation-context.js';
import { assertAntigravityChatNotDeleting } from '../antigravity/chat-deletion.js';

const execAsync = promisify(exec);
const CLONE_IDLE_TIMEOUT_MS = 5 * 60_000;
const CLONE_PROGRESS_FLUSH_MS = 500;
const CLONE_PROGRESS_CHUNK_MAX = 16 * 1024;

/**
 * Derive a default repo directory name from a git URL: last path segment
 * without the trailing `.git`. e.g. git@github.com:example-org/sample-repo.git
 * → sample-repo. Returns '' when it can't be derived (caller rejects).
 */
function repoNameFromUrl(url: string): string {
  const last = url.replace(/\/+$/, '').split('/').pop() ?? '';
  return last.replace(/\.git$/, '').trim();
}

function isUnsafeRepoName(name: string): boolean {
  return !name || name.includes('/') || name.includes('\\') || name === '.' || name === '..';
}

/**
 * Resolve a managed clone's default branch from its local git metadata.
 * `git clone` normally records the remote's advertised HEAD at
 * refs/remotes/origin/HEAD. The checked-out local HEAD is a useful fallback
 * for older clones (and empty repositories) where that remote symbolic ref is
 * absent. Never guess main/master: an unknown branch is surfaced as null so
 * the platform can ask the user explicitly.
 */
export interface ActionRequest {
  type: string;
  payload?: unknown;
  /**
   * The platform-minted id for this action run. Injected by the platform when
   * it dispatches to /action; the agent echoes it on every callback so the
   * platform can stitch a run's stages into one execution timeline. Absent for
   * standalone/direct calls (callbacks then carry no actionId).
   */
  actionId?: string;
}

export interface ActionResult {
  ok: boolean;
  type: string;
  result?: unknown;
  error?: string;
  code?: string;
}

/**
 * Open-ended action dispatcher. The `/action` HTTP endpoint hands a
 * { type, payload } here and returns whatever this produces. The framework
 * ships a few built-in demo actions to prove the Weacon → agent path works;
 * real business actions are added by extending this switch.
 *
 * ⚠️ The action catalog is ../../../ACTION.md; complete contracts live in
 * ../../action-doc/{action-name}.md. For any action-related work, read the
 * catalog first and affected contracts second. Prefer reuse over adding an
 * action, and update the catalog plus every affected contract in the same
 * commit whenever an action changes.
 *
 * The HTTP server checks the device binding before dispatch. Only allow
 * direct connections over trusted networks, especially for shell actions.
 */
export async function runAction(req: ActionRequest): Promise<ActionResult> {
  const payload = (req.payload ?? {}) as Record<string, unknown>;
  try {
    if (req.type === 'chat-session-transfer' && payload.operation === 'reset-temporary') return await resetTemporaryChat(payload);
    return await withTemporaryChatAction(req.type, payload, () => withChatCreationTurn(req, () => dispatchAction(req)));
  } catch (error) {
    return { ok: false, type: req.type, error: error instanceof Error ? error.message : String(error) };
  }
}

async function dispatchAction(req: ActionRequest): Promise<ActionResult> {
  const { type, actionId } = req;
  const payload = (req.payload ?? {}) as Record<string, unknown>;
  try {
    const localResult = await (await import('../local-chats/actions.js')).localChatAction(type, payload, actionId);
    if (localResult) return localResult;
    // A new sender can join an already running turn through steering. Until a
    // new ordinary turn proves its actor, the original actor's recall grant is
    // no longer safe to use (including uncertain/rejected steering deliveries).
    if (/^task-chat-send(?:-(codex|traex|pi))?$/.test(type) && payload.operation === 'steer'
      && typeof payload.taskId === 'string' && typeof payload.chatId === 'string') forgetBotContext(payload.taskId, payload.chatId);
    switch (type) {
      case 'ping':
        return { ok: true, type, result: { pong: true, ts: Date.now() } };

      case 'echo':
        return { ok: true, type, result: payload };

      case 'exec': {
        // Demo action only — runs a shell command on the dev machine.
        const cmd = String(payload.cmd ?? '');
        if (!cmd) return { ok: false, type, error: 'exec: missing payload.cmd' };
        const { stdout, stderr } = await execAsync(cmd, { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
        return { ok: true, type, result: { stdout, stderr } };
      }

      case 'update-agent':
      case 'shutdown':
      case 'restart-agent':
        return agentControl(type, payload, actionId);

      case 'repo-list': {
        const repoDetails = listManagedRepositories();
        const repos = repoDetails.map((repo) => repo.name);
        return { ok: true, type, result: { repos, repoDetails, busyRepos: listBusyRepos() } };
      }

      case 'repo-scan': {
        const directoryPath = String(payload.path ?? '').trim();
        if (!directoryPath) return { ok: false, type, error: 'repo-scan: missing payload.path' };
        return { ok: true, type, result: { repositories: await discoverRepositories(directoryPath) } };
      }

      case 'repo-link': {
        const repoPath = String(payload.path ?? '').trim();
        if (!repoPath) return { ok: false, type, error: 'repo-link: missing payload.path' };
        const name = String(payload.name ?? '').trim() || undefined;
        if (name && isUnsafeRepoName(name)) return { ok: false, type, error: `repo-link: invalid repo name: ${name}` };
        const lockName = name ?? path.basename(fs.realpathSync(repoPath));
        const repoLock = acquireRepoLock(lockName, actionId);
        if (!repoLock) return { ok: false, type, error: `repo operation already in progress: ${lockName}` };
        try {
          const repository = linkExistingRepository(repoPath, name);
          logMsg(actionId, type, `linked '${repository.name}'`, { path: repository.path, remoteUrl: repository.remoteUrl });
          return { ok: true, type, result: repository };
        } finally {
          repoLock.release();
        }
      }

      case 'repo-unlink': {
        const name = String(payload.name ?? '').trim();
        if (!name) return { ok: false, type, error: 'repo-unlink: missing payload.name' };
        if (isUnsafeRepoName(name)) return { ok: false, type, error: `repo-unlink: invalid repo name: ${name}` };
        const repoLock = acquireRepoLock(name, actionId);
        if (!repoLock) return { ok: false, type, error: `repo operation already in progress: ${name}` };
        try {
          const repository = unlinkRepository(name);
          logMsg(actionId, type, `unlinked '${name}'`, { path: repository.path });
          return { ok: true, type, result: { name, path: repository.path } };
        } finally {
          repoLock.release();
        }
      }

      case 'port-list':
        // Read-only live snapshot. This stays outside action history and is
        // suitable for polling/reuse by any platform surface.
        return { ok: true, type, result: { ports: (await readPortInventory()).ports } };

      case 'terminal-ticket':
        if (
          payload.operation !== undefined
          && payload.operation !== 'list'
          && payload.operation !== 'create'
          && payload.operation !== 'rename'
          && payload.operation !== 'attach'
          && payload.operation !== 'restart'
          && payload.operation !== 'terminate'
          && payload.operation !== 'status'
          && payload.operation !== 'purge'
          && payload.operation !== 'restore'
        ) {
          return { ok: false, type, error: 'terminal-ticket: invalid operation' };
        }
        if (payload.workspace !== undefined && payload.workspace !== 'task' && payload.workspace !== 'home') {
          return { ok: false, type, error: 'terminal-ticket: invalid workspace' };
        }
        if (payload.workspace === 'home') {
          const homeTaskId = String(payload.taskId ?? '');
          const homeOperation = payload.operation ?? 'attach';
          if (
            !/^(devbox-setup-(claude-code|codex|traex|pi|dsh)|devbox-shell)$/.test(homeTaskId)
            || String(payload.shellId ?? 'default') !== 'default'
            || (homeOperation !== 'attach' && homeOperation !== 'restart' && homeOperation !== 'terminate')
          ) {
            return { ok: false, type, error: 'terminal-ticket: invalid home workspace scope' };
          }
        }
        return {
          ok: true,
          type,
          result: await issueTerminalTicket(
            String(payload.taskId ?? ''),
            payload.operation === 'list'
              || payload.operation === 'create'
              || payload.operation === 'rename'
              || payload.operation === 'restart'
              || payload.operation === 'terminate'
              || payload.operation === 'status'
              || payload.operation === 'purge'
              || payload.operation === 'restore'
              ? payload.operation
              : 'attach',
            String(payload.shellId ?? 'default'),
            typeof payload.name === 'string' ? payload.name : undefined,
            payload.workspace === 'home' ? 'home' : 'task',
          ),
        };

      case 'port-kill': {
        // Side-effecting: revalidates pid + port against the live listening
        // socket snapshot before sending SIGTERM, preventing stale-row PID reuse.
        const pid = Number(payload.pid);
        const port = Number(payload.port);
        return { ok: true, type, result: await killListeningProcess(pid, port) };
      }

      case 'repo-clone': {
        // Clone a git repo into ~/.weacon/repos/<name>. ASYNC: we validate
        // inputs, kick off the clone in the background, and return immediately
        // with { started:true }. Progress is reported as staged callbacks
        // (started → done/failed), all carrying this action's `actionId`, so the
        // platform can render the clone as one execution timeline. Reject
        // up-front if the target directory already exists (no overwrite).
        //
        // ⚠️ Side-effecting: shells out to `git` and writes to disk. Uses
        // execFile (argv, no shell) so an untrusted URL can't inject a command.
        // Use the same authenticated, trusted channel as `exec` (see server.ts).
        const url = String(payload.url ?? '').trim();
        if (!url) return { ok: false, type, error: 'repo-clone: missing payload.url' };
        const name = String(payload.name ?? '').trim() || repoNameFromUrl(url);
        if (!name) return { ok: false, type, error: 'repo-clone: could not derive repo name from url; pass payload.name' };
        // Guard against path traversal / nesting via a crafted name.
        if (isUnsafeRepoName(name)) {
          return { ok: false, type, error: `repo-clone: invalid repo name: ${name}` };
        }
        const root = ensureReposRoot();
        const dest = path.join(root, name);
        if (fs.existsSync(dest) || listManagedRepositories().some((repository) => repository.name === name)) {
          return { ok: false, type, error: `repo already exists: ${name}` };
        }
        const repoLock = acquireRepoLock(name, actionId);
        if (!repoLock) {
          return { ok: false, type, error: `repo operation already in progress: ${name}` };
        }

        // Fire-and-forget the actual clone; stream its output as progress
        // callbacks. There is deliberately no wall-clock timeout: large repos
        // may take arbitrarily long as long as git keeps producing output. We
        // only fail a clone after five minutes with no new stdout/stderr.
        void (async () => {
          const weaconUrl = process.env.WEACON_URL;
          let reportChain = Promise.resolve(true);
          const report = (stage: 'queued' | 'started' | 'progress' | 'done' | 'failed', extra: Record<string, unknown>) => {
            if (!weaconUrl) return reportChain;
            // Serialize callbacks so progress chunks and the terminal event
            // reach the platform in exactly the same order git emitted them.
            reportChain = reportChain.then(() =>
              sendCallback(weaconUrl, { actionId, actionType: 'repo-clone', stage, payload: { name, url, ...extra } }),
            );
            return reportChain;
          };
          const queue = repoCloneQueueSnapshot();
          if (queue.active >= queue.concurrency) {
            await report('queued', { position: queue.queued + 1, concurrency: queue.concurrency });
          }
          let releaseCloneSlot: (() => void) | undefined;
          try {
            releaseCloneSlot = await acquireRepoCloneSlot();
            if (!releaseCloneSlot) throw new Error('repo-clone: agent is shutting down');
            // Preserve callback ordering, but do not let platform delivery
            // latency occupy a clone slot before Git has even started.
            void report('started', {});
            // git 走 SSH 时会读 ~/.ssh/config 选 key。daemon 若不是从交互登录 shell
            // 起来的，HOME 可能没指向真实家目录，ssh 便读不到 config、退回默认 key
            // 名（id_rsa 等），对未登记该 key 的 gitlab 报
            // `Permission denied (publickey)`。这里显式把 HOME 归一到真实家目录，
            // 并允许用 WEACON_GIT_SSH_COMMAND 钉死 SSH 命令（如 `-i <key>
            // -o IdentitiesOnly=yes`），让 clone 不依赖 daemon 的启动环境。
            const gitArgs = ['clone', '--progress', '--', url, repoLock.tempDir];
            const clone = repoCloneCommand(gitArgs);
            const child = spawn(clone.command, clone.args, {
              cwd: root,
              stdio: ['ignore', 'pipe', 'pipe'],
              env: {
                ...process.env,
                HOME: process.env.HOME || os.homedir(),
                GIT_SSH_COMMAND:
                  process.env.WEACON_GIT_SSH_COMMAND ??
                  'ssh -o StrictHostKeyChecking=accept-new',
              },
            });
            repoLock.attachChild(child);

            let seq = 0;
            let pendingChunks: Array<{ stream: 'stdout' | 'stderr'; text: string }> = [];
            let flushTimer: NodeJS.Timeout | undefined;
            let idleTimer: NodeJS.Timeout | undefined;
            let idleTimedOut = false;

            const flush = () => {
              if (flushTimer) clearTimeout(flushTimer);
              flushTimer = undefined;
              const chunks = pendingChunks;
              pendingChunks = [];
              for (const chunk of chunks) {
                seq += 1;
                void report('progress', { seq, ...chunk });
              }
            };
            const scheduleFlush = () => {
              if (!flushTimer) flushTimer = setTimeout(flush, CLONE_PROGRESS_FLUSH_MS);
            };
            const armIdleTimeout = () => {
              if (idleTimer) clearTimeout(idleTimer);
              idleTimer = setTimeout(() => {
                idleTimedOut = true;
                flush();
                child.kill('SIGTERM');
                // Do not let a child that ignores SIGTERM keep the action open.
                setTimeout(() => {
                  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
                }, 10_000).unref();
              }, CLONE_IDLE_TIMEOUT_MS);
            };
            const onOutput = (stream: 'stdout' | 'stderr', chunk: Buffer | string) => {
              const text = String(chunk);
              for (let offset = 0; offset < text.length; offset += CLONE_PROGRESS_CHUNK_MAX) {
                pendingChunks.push({ stream, text: text.slice(offset, offset + CLONE_PROGRESS_CHUNK_MAX) });
              }
              scheduleFlush();
              armIdleTimeout();
            };

            child.stdout.on('data', (chunk: Buffer) => onOutput('stdout', chunk));
            child.stderr.on('data', (chunk: Buffer) => onOutput('stderr', chunk));
            armIdleTimeout();

            let result: { code: number | null; signal: NodeJS.Signals | null };
            try {
              result = await new Promise((resolve, reject) => {
                child.once('error', reject);
                child.once('close', (code, signal) => resolve({ code, signal }));
              });
            } finally {
              if (idleTimer) clearTimeout(idleTimer);
              flush();
              // The concurrency bound covers host resource pressure from the
              // Git process, not potentially slow callback network delivery.
              releaseCloneSlot?.();
              releaseCloneSlot = undefined;
              await reportChain;
            }

            if (idleTimedOut) {
              throw new Error('repo-clone: no new git output for 5 minutes');
            }
            if (result.code !== 0) {
              throw new Error(`git clone exited with code ${result.code ?? 'null'}${result.signal ? ` (${result.signal})` : ''}`);
            }

            // Never expose a half-cloned repository. Only publish it into
            // reposRoot after git has completed, using an atomic same-disk move.
            if (fs.existsSync(dest) || listManagedRepositories().some((repository) => repository.name === name)) {
              throw new Error(`repo already exists: ${name}`);
            }
            fs.renameSync(repoLock.tempDir, dest);

            const defaultBranch = repositoryDefaultBranch(dest);

            logMsg(actionId, 'repo-clone', `cloned '${name}'`, { url, dest, defaultBranch });
            await report('done', { ok: true, defaultBranch });
          } catch (err) {
            const error = err instanceof Error ? err.message : String(err);
            try { fs.rmSync(repoLock.tempDir, { recursive: true, force: true }); } catch { /* best effort */ }
            logMsg(actionId, 'repo-clone', `clone '${name}' failed`, { url, error }, 'error');
            if (weaconUrl) await report('failed', { ok: false, error });
            else console.warn(`[weacon-agent] repo-clone '${name}' failed:`, error);
          } finally {
            releaseCloneSlot?.();
            repoLock.release();
          }
        })();

        return { ok: true, type, result: { started: true, name } };
      }

      case 'action-history': {
        const targetActionId = String(payload.actionId ?? '').trim();
        if (!targetActionId) return { ok: false, type, error: 'action-history: missing payload.actionId' };
        return { ok: true, type, result: { events: await readActionHistory(targetActionId) } };
      }

      case 'repo-delete': {
        // Remove exactly one managed repo. Keep the target constrained to an
        // immediate child of ~/.weacon/repos so a crafted name cannot escape
        // the Weacon workspace.
        const name = String(payload.name ?? '').trim();
        if (!name) return { ok: false, type, error: 'repo-delete: missing payload.name' };
        if (isUnsafeRepoName(name)) {
          return { ok: false, type, error: `repo-delete: invalid repo name: ${name}` };
        }
        const repository = listManagedRepositories().find((item) => item.name === name);
        if (repository?.source === 'linked') {
          return { ok: false, type, error: `repo-delete: linked repo must be unlinked instead: ${name}` };
        }
        const root = ensureReposRoot();
        const dest = path.resolve(root, name);
        if (path.dirname(dest) !== path.resolve(root)) {
          return { ok: false, type, error: `repo-delete: invalid repo name: ${name}` };
        }
        const repoLock = acquireRepoLock(name, actionId);
        if (!repoLock) return { ok: false, type, error: `repo operation already in progress: ${name}` };
        try {
          if (!fs.existsSync(dest)) return { ok: false, type, error: `repo not found: ${name}` };
          if (!fs.statSync(dest).isDirectory()) return { ok: false, type, error: `repo-delete: not a directory: ${name}` };
          fs.rmSync(dest, { recursive: true, force: false, maxRetries: 2, retryDelay: 100 });
          logMsg(actionId, 'repo-delete', `deleted '${name}'`, { dest });
          return { ok: true, type, result: { name } };
        } finally {
          repoLock.release();
        }
      }

      case 'task-create':
        // Create a task's on-disk layout (~/.weacon/tasks/<taskId>/{worktree,
        // sessions,docs}) and add a git worktree per selected repo. Async: kicks
        // off in the background and reports started → progress → done/failed.
        return taskCreate(payload, actionId);

      case 'task-delete':
        return await withTerminalTaskLock(String(payload.taskId ?? '').trim(), () => taskDelete(payload, actionId));

      case 'task-add-repo':
        // Add one repository worktree to an existing task without disturbing
        // its sessions or existing worktrees.
        return taskAddRepo(payload, actionId);

      case 'task-archive':
        // Snapshot every repository HEAD and remove only the task worktrees.
        // Provider session homes stay in place so archived chats remain readable.
        return await taskArchive(payload, actionId);

      case 'plugin-reconcile':
      case 'plugin-install':
      case 'plugin-uninstall':
      case 'plugin-status':
        return pluginAction(type, payload, actionId);

      case 'aiagent-capabilities':
        // Read-only probe used before creating a task chat. It checks the
        // binaries in the agent process environment, including their versions.
        return aiagentCapabilities();

      case 'file-read':
        return fileRead(payload);

      case 'file-write':
        return fileWrite(payload);

      case 'task-chat-send':
        // Run one claude code chat turn inside a task worktree, streaming the
        // model's stream-json output back as many `progress` callbacks. Async.
        return await dispatchSubagentInjection(type, payload, () => withChatAgentRuntime(payload, () => taskChatSend(payload, actionId)));

      case 'task-chat-send-codex':
        // Run one Codex chat turn inside a task worktree. Codex emits its own
        // JSONL event shape and thread id, so it has a separate action path.
        return await dispatchSubagentInjection(type, payload, () => withChatAgentRuntime(payload, () => taskChatSendCodex(payload, actionId)));

      case 'task-chat-send-traex':
        // TraeX owns a separate app-server, TRAE_HOME and native session path.
        return await dispatchSubagentInjection(type, payload, () => withChatAgentRuntime(payload, () => taskChatSendTraex(payload, actionId)));

      case 'task-chat-send-pi':
        return await dispatchSubagentInjection(type, payload, () => withChatAgentRuntime(payload, () => taskChatSendPi(payload, actionId)));

      case 'task-chat-send-dsh':
        return await dispatchSubagentInjection(type, payload, () => withChatAgentRuntime(payload, () => taskChatSendDsh(payload, actionId)));

      case 'task-chat-send-antigravity':
        if (String(payload.operation ?? 'turn') === 'turn' || (payload.taskAgentRuntime as { chatScoped?: unknown } | undefined)?.chatScoped === true) {
          assertAntigravityChatNotDeleting(payload.taskId, payload.chatId);
        }
        return await dispatchSubagentInjection(type, payload, () => withChatAgentRuntime(payload, () => taskChatSendAntigravity(payload, actionId)));

      case 'task-chat-title-generate':
        return await taskChatTitleGenerate(payload);

      case 'task-list':
        // Read-only: list on-disk tasks and their worktree repos.
        return taskList();

      case 'file-list':
        // Generic, read-only file browser/search rooted in configured DevBox
        // virtual roots. Used by Codex @ mentions and future file-management UI.
        return fileList(payload);

      case 'file-search':
        // Generic asynchronous search. Results include ancestor directories so
        // callers can render paths without exposing host absolute paths.
        return fileSearch(payload, actionId);

      case 'task-git':
        // Read-only branch, workspace changes, diff, and recent commits for a
        // task's selected worktree repositories.
        return taskGit(payload);

      case 'task-script-list':
        return { ok: true, type, result: await taskScriptManager.list(String(payload.taskId ?? '')) };

      case 'task-automation-scan': {
        const automation = taskAutomationScan(payload);
        const scripts = await taskScriptManager.list(String(payload.taskId ?? ''));
        return { ok: true, type, result: { ...(automation.result as object), scripts } };
      }

      case 'task-automation-list':
        return taskAutomationList(payload);

      case 'task-automation-retry':
        return taskAutomationRetry(payload, actionId);

      case 'task-automation-cancel':
        return taskAutomationCancel(payload);

      case 'task-script-start':
        return { ok: true, type, result: await taskScriptManager.start(String(payload.taskId ?? ''), String(payload.repoName ?? ''), String(payload.scriptId ?? '')) };

      case 'task-script-stop':
        return { ok: true, type, result: await taskScriptManager.stop(String(payload.taskId ?? ''), String(payload.repoName ?? ''), String(payload.scriptId ?? ''), typeof payload.runId === 'string' ? payload.runId : undefined) };

      case 'task-script-restart':
        return { ok: true, type, result: await taskScriptManager.restart(String(payload.taskId ?? ''), String(payload.repoName ?? ''), String(payload.scriptId ?? ''), typeof payload.runId === 'string' ? payload.runId : undefined) };

      case 'task-script-logs': {
        const stream = payload.stream === 'stderr' ? 'stderr' : 'stdout';
        return { ok: true, type, result: taskScriptManager.logs(String(payload.taskId ?? ''), String(payload.repoName ?? ''), String(payload.scriptId ?? ''), stream, typeof payload.cursor === 'number' ? payload.cursor : undefined, typeof payload.limit === 'number' ? payload.limit : undefined) };
      }

      case 'chat-resource':
        // Provider-neutral upload/read/delete transport for chat images.
        return chatResource(payload);

      case 'chat-session-transfer':
        // Snapshot/download transport for native sessions referenced by @chat.
        return chatSessionTransfer(payload);

      case 'chat-search':
        return chatSearch(payload);

      default:
        return { ok: false, type, error: `unknown action type: ${type}` };
    }
  } catch (err) {
    return { ok: false, type, error: err instanceof Error ? err.message : String(err) };
  }
}
