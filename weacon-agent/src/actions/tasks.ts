import { assertNoDesktopTerminal } from '../desktop/terminal.js';
import { stopAllTemporaryProcesses } from './temporary-chat-reset.js';
import { isTaskArchiveActive } from './task-archive.js';
import { journalTemporaryProcess } from './temporary-chat-processes.js';
import { assertTemporaryChatActive, temporaryChatIsActive, isTemporaryChatScope, listTemporaryChats, writeTemporaryChat, temporaryProviderHome } from './temporary-chat.js';
import { cleanupTaskUserReferences, readableUserReferenceDirectories } from './user-session-references.js';
import { chatTurnSystemPrompt, injectTurnContext } from './chat-turn-context.js';
import { sideChatSystemPrompt, prependSideChatFallback } from './side-chat-context.js';
import { activateBotContext, botContextSkillFile, botContextSkillPrompt } from '../bot-context-runtime.js';
import { discoverClaudeCommands, type ClaudeComposerCommand } from './claude-composer-skills.js';
import { createClaudeTurnReporter } from './claude-turn-reporter.js';
export { discoverClaudeCommands } from './claude-composer-skills.js';
import { simplifyComposerSkills } from './skill-origin.js';
import { isCodexPlatformCommand, resolveSkillInputs } from './codex-skill-inputs.js';
import { supportsNativeSteering, supportsNativeMessageAttribution } from './steering-capabilities.js';
import { chatMessageId, nativeClientMessageId } from './message-attribution.js';
import { withCodexImageHashes } from './codex-user-visuals.js';
import { randomUUID } from 'node:crypto';
import { ClaudeSteering, claudeSteeringContent } from './claude-steering.js';
import { restoreSteeringHistoryResources, rejectSteering, acceptLateSteering, deliverSteering, steerStatus, steeringRunId, steeringState, checkSteeringTarget, SteeringRejected } from './chat-steering.js';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { personalApiHome, preparePersonalApiHome, requestPersonalApiConfig } from '../codex-personal-api.js';
import { promisify } from 'node:util';
import fs from 'node:fs';
import { trackCodexChildren } from '../codex-subagents.js';
import os from 'node:os';
import path from 'node:path';
import { ensureTasksRoot, tasksRoot } from '../identity.js';
import { admitTaskCreation, reconcileTaskCreation, recordTaskCreationStage, taskCreateReceiptPath } from './task-create-receipt.js';
import {
  appendTaskWorktreeRepo,
  normalizeLegacyChatCwdPath,
  readTaskWorktreeRepos,
  taskRepoDirectories,
  taskRepoDirectory,
  taskWorktreeRoot,
  writeTaskWorktreeRepos,
} from '../task-worktree-layout.js';
import { resolveManagedRepositories, resolveManagedRepository } from '../repositories/registry.js';
import { sendCallback, sendEphemeralCallback } from '../callback.js';
import { logMsg } from '../logger.js';
import { interruptAppServerTurnBestEffort } from '../app-server-interrupt.js';
import type { ActionResult } from './index.js';
import {
  codexAppServerForHome,
  interruptAllCodexAppServers,
  shutdownAllCodexAppServers,
  shutdownCodexAppServersForTask,
  shutdownCodexAppServersForChat,
  type CodexAppServerManager,
} from '../codex-app-server.js';
import { revokeTaskContext, taskContextEnv } from '../task-context.js';
import { admitChatCreationTurn, chatCreationTurnConfigured } from '../chat-creation-context.js';
import { codexSubagentConfigArgs, createSubagentContext, prepareSubagentThread, writeClaudeSubagentConfig } from '../subagent-runtime.js';
import { interruptAllTraexAppServers } from '../traex-app-server.js';
import { shutdownTraexAppServersForTask } from '../traex-app-server.js';
import { withUserLocalBin } from '../provider-process-env.js';
import { resolveChatResources, type ResolvedChatResource } from './chat-resources.js';
import { attachmentPrompt } from './chat-attachment-prompt.js';
import {
  CLAUDE_MODELS,
  readClaudeChatSettings,
  writeClaudeChatModel,
  writeClaudeChatEffort,
} from './claude-chat-settings.js';
import { normalizeClaudeEffort, supportedClaudeEfforts, validateClaudeEffortSupport } from './claude-effort.js';
import { claudeFinalAnswer, codexFinalAnswer } from './chat-answer.js';
import { readCodexComposerSelection } from './codex-composer-selection.js';
import { prependChatSessionMentions } from './chat-session-transfer.js';
import { materializeTaskAgentRuntime } from './task-agent-runtime.js';
import { readNativeSessionHistory } from './session-history-reader.js';
import {
  appendCodexSubagentHistoryEvent,
  readCodexChildThreadIds,
  parseClaudeContextResult,
  locateClaudeSessionFile,
  writeClaudeContextSnapshot,
} from './session-history.js';
import {
  claudeHomeForSession,
  codexHomeForSession,
  ensureFeatureProviderSessions,
  initializeTaskClaudeState,
  trustClaudeWorkspace,
} from './provider-homes.js';
import {
  loadTaskSetupAutomations,
  runTaskSetupStep,
  type TaskSetupAutomation,
} from '../automations/task-setup.js';
import {
  cancelPersistedTaskAutomation,
  listTaskAutomationRuns,
} from '../automations/runtime.js';
import {
  applyManagedRepositoryConfigs,
  MANAGED_SNAPSHOT_DIRECTORY,
  MANAGED_SNAPSHOT_MANIFEST,
} from '../managed-repository-config.js';
import { listActiveTraexChatIds, shutdownTraexChats } from './traex-chat.js';
import { issueTerminalTicket } from '../terminal.js';
import { interruptAllPiTurns, interruptPiTurnsForTask, listActivePiChatIds } from './pi-chat.js';
import { listActiveDshChatIds, stopDshTurns } from './dsh-chat.js';
import { probeAntigravity, listActiveAntigravityChatIds, stopAntigravityTurns } from './antigravity-chat.js';
import { dshInstalled } from '../dsh/runtime.js';
import {
  askUserControlResponses,
  askUserQuestionFingerprint,
  claudeAskUserFailure,
  claudeAskUserToolUseIds,
  clearPendingInteraction,
  coalesceClaudePendingInteraction,
  isRecoverableAskUserInputFailure,
  parseAskUserQuestions,
  unattendedToolControlResponse,
  persistPendingInteraction,
  readPendingInteraction,
  shouldCloseClaudeInput,
  shouldMarkClaudeResponseReady,
  updateClaudeBackgroundTaskIds,
  listClaudeBackgroundTasks,
  type ClaudeBackgroundTaskState,
  validateAskUserAnswers,
  type ClaudePendingInteraction,
} from './claude-interactions.js';

const execFileAsync = promisify(execFile);
const TASK_GIT_FETCH_TIMEOUT_MS = 5 * 60_000;
const TASK_WORKTREE_CREATE_TIMEOUT_MS = 5 * 60_000;
const taskBaseFetches = new Map<string, Promise<void>>();
let claudeSubagentStreamFlags: string[] | undefined;
let claudeSupportsAppendSystemPrompt: boolean | undefined;
const activeTaskAutomations = new Map<string, AbortController>();
const activeTaskCreations = new Map<string, AbortController>();
const activeTaskDeletions = new Set<string>();

function supportedClaudeSubagentStreamFlags(): string[] {
  if (claudeSubagentStreamFlags) return claudeSubagentStreamFlags;
  try {
    const help = execFileSync('claude', ['--help'], { encoding: 'utf8', timeout: 5000 });
    claudeSubagentStreamFlags = [
      ...(help.includes('--include-partial-messages') ? ['--include-partial-messages'] : []),
      ...(help.includes('--forward-subagent-text') ? ['--forward-subagent-text'] : []),
      ...(help.includes('--replay-user-messages') ? ['--replay-user-messages'] : []),
    ];
  } catch {
    claudeSubagentStreamFlags = [];
  }
  return claudeSubagentStreamFlags;
}

function supportsClaudeAppendSystemPrompt(): boolean {
  if (claudeSupportsAppendSystemPrompt !== undefined) return claudeSupportsAppendSystemPrompt;
  try {
    const help = execFileSync('claude', ['--help'], { encoding: 'utf8', timeout: 5000 });
    claudeSupportsAppendSystemPrompt = help.includes('--append-system-prompt');
  } catch {
    claudeSupportsAppendSystemPrompt = false;
  }
  return claudeSupportsAppendSystemPrompt;
}

function beginTaskAutomation(taskId: string): AbortController {
  const controller = new AbortController();
  activeTaskAutomations.set(taskId, controller);
  return controller;
}

function finishTaskAutomation(taskId: string, controller: AbortController): void {
  if (activeTaskAutomations.get(taskId) === controller) activeTaskAutomations.delete(taskId);
}

/**
 * git env for worktree / claude child processes. daemons started outside an
 * interactive login shell can have a HOME that doesn't point at the real home,
 * so ssh reads no ~/.ssh/config and falls back to a default key name — the same
 * `Permission denied (publickey)` trap repo-clone guards against. Normalize HOME
 * and default GIT_SSH_COMMAND (overridable via WEACON_GIT_SSH_COMMAND).
 */
function gitEnv(): NodeJS.ProcessEnv {
  const { WEACON_AUTH: _agentBindingCredential, ...safeEnv } = process.env;
  return {
    ...safeEnv,
    HOME: process.env.HOME || os.homedir(),
    GIT_SSH_COMMAND: process.env.WEACON_GIT_SSH_COMMAND ?? 'ssh -o StrictHostKeyChecking=accept-new',
  };
}

export function claudeProcessEnv(providerHome: string, taskId?: string, chatId?: string): NodeJS.ProcessEnv {
  return {
    ...gitEnv(),
    ...(taskId ? taskContextEnv(taskId, 'claude-code', chatId) : {}),
    CLAUDE_CONFIG_DIR: providerHome,
    WEACON_MANAGED_SESSION: '1',
    // Print mode otherwise kills still-running Workflow/Task jobs after its
    // 10-minute default ceiling. Keep the owning Claude process alive so
    // native task_progress/task_notification events can drive the same
    // conversation through the real background terminal state.
    CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: '0',
  };
}

/**
 * Write the per-turn --mcp-config for the weacon-subagent MCP server and return its path.
 *
 * The config launches dist/mcp/subagent-server.js with the current node binary and injects
 * an opaque local context token bound to this turn's Task, provider, and Chat. The MCP
 * process never receives the resident Agent's long-lived Platform credential. Returns null
 * (skip mounting) if the built server file is missing.
 */
function writeSubagentMcpConfig(taskId: string, chatId: string, payload: Record<string, unknown>): { path: string; token: string } | null {
  return writeClaudeSubagentConfig(taskId, chatId, payload);
}

function removeSubagentMcpConfig(config: { path: string; token: string } | null): void {
  if (!config) return;
  revokeTaskContext(config.token);
  try { fs.unlinkSync(config.path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`[weacon-agent] failed to remove subagent MCP config: ${config.path}`);
    }
  }
}

export function cleanupStaleSubagentMcpConfigs(): void {
  let taskEntries: fs.Dirent[] = [];
  try { taskEntries = fs.readdirSync(tasksRoot(), { withFileTypes: true }); } catch { return; }
  for (const taskEntry of taskEntries) {
    if (!taskEntry.isDirectory()) continue;
    const taskDir = path.join(tasksRoot(), taskEntry.name);
    let names: string[] = [];
    try { names = fs.readdirSync(taskDir); } catch { continue; }
    for (const name of names) {
      if (!/^subagent-mcp\.[^.]+\.json$/.test(name)) continue;
      try { fs.unlinkSync(path.join(taskDir, name)); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          console.warn(`[weacon-agent] failed to remove stale subagent MCP config: ${path.join(taskDir, name)}`);
        }
      }
    }
  }
}

/** Reject names that could escape their parent dir via traversal / nesting. */
function isUnsafeName(name: string): boolean {
  return !name || name.includes('/') || name.includes('\\') || name === '.' || name === '..';
}

/** Keep only the tail of a stream so a chatty child can't bloat a callback payload. */
function tail(s: string | undefined, max = 4096): string | undefined {
  if (!s) return undefined;
  return s.length > max ? s.slice(s.length - max) : s;
}

/** Probe a CLI without a shell so PATH lookup matches later spawn calls. */
async function probeCli(command: string): Promise<{ available: boolean; version?: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(command, ['--version'], {
      timeout: 10_000,
      maxBuffer: 256 * 1024,
      env: gitEnv(),
    });
    const version = String(stdout || stderr || '').trim().split('\n')[0];
    return { available: true, version: version || undefined };
  } catch {
    return { available: false };
  }
}

/** TraeX availability is defined by its help entrypoint. Version output is
 * useful metadata but must not turn an otherwise runnable CLI unavailable. */
export async function probeTraexCli(
  env: NodeJS.ProcessEnv = gitEnv(),
): Promise<{ available: boolean; version?: string }> {
  const normalizedEnv = withUserLocalBin(env);
  try {
    await execFileAsync('traex', ['-h'], {
      timeout: 10_000,
      maxBuffer: 256 * 1024,
      env: normalizedEnv,
    });
  } catch {
    return { available: false };
  }
  try {
    const { stdout, stderr } = await execFileAsync('traex', ['--version'], {
      timeout: 10_000,
      maxBuffer: 256 * 1024,
      env: normalizedEnv,
    });
    const version = String(stdout || stderr || '').trim().split('\n')[0];
    return { available: true, version: version || undefined };
  } catch {
    return { available: true };
  }
}

/** Lightweight availability check for CLIs whose `--version` path initializes
 * the full application. Mirrors executable lookup through PATH without spawning
 * the command; the version field is intentionally omitted. */
export function probeExecutableOnPath(command: string, env: NodeJS.ProcessEnv = gitEnv()): { available: boolean } {
  const pathValue = env.PATH ?? '';
  for (const entry of pathValue.split(path.delimiter)) {
    const candidate = path.join(entry || process.cwd(), command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return { available: true };
    } catch { /* continue PATH lookup */ }
  }
  return { available: false };
}

let codexAppServerSupport: Promise<boolean> | null = null;
let traexAppServerSupport: Promise<boolean> | null = null;

function supportsCodexAppServer(): Promise<boolean> {
  if (process.env.WEACON_CODEX_APP_SERVER === '0') return Promise.resolve(false);
  if (!codexAppServerSupport) {
    codexAppServerSupport = execFileAsync('codex', ['app-server', '--help'], {
      timeout: 10_000,
      maxBuffer: 256 * 1024,
      env: gitEnv(),
    }).then(() => true, () => false);
  }
  return codexAppServerSupport;
}

function supportsTraexAppServer(): Promise<boolean> {
  if (process.env.WEACON_TRAEX_APP_SERVER === '0') return Promise.resolve(false);
  if (!traexAppServerSupport) {
    traexAppServerSupport = execFileAsync('traex', ['app-server', '--help'], {
      timeout: 10_000,
      maxBuffer: 256 * 1024,
      env: withUserLocalBin(gitEnv()),
    }).then(() => true, () => false);
  }
  return traexAppServerSupport;
}

/** Read-only capability probe used by the platform before creating a chat. */
export async function aiagentCapabilities(): Promise<ActionResult> {
  const type = 'aiagent-capabilities';
  const dshReady = dshInstalled();
  const pi = probeExecutableOnPath('pi');
  const [claude, codex, traex, antigravity] = await Promise.all([probeCli('claude'), probeCli('codex'), probeTraexCli(), probeAntigravity()]);
  const [appServerAvailable, traexAppServerAvailable] = await Promise.all([
    codex.available ? supportsCodexAppServer() : false,
    traex.available ? supportsTraexAppServer() : false,
  ]);
  const [codexSteering, traexSteering] = await Promise.all([appServerAvailable && supportsNativeSteering('codex'), traexAppServerAvailable && supportsNativeSteering('traex')]);
  return {
    ok: true,
    type,
    result: {
      temporaryChat: 1,
      temporaryChatByChat: 1,
      temporaryChatProviders: ['linux', 'darwin'].includes(process.platform) ? ['claude-code', 'codex', 'traex', 'pi', 'dsh'] : [],
      taskArchiveRepos: 1,
      agentAssets: 1,
      taskCreateReconcile: 1,
      agentChat: 1,
      agentChatPreservesTaskOverlay: 1,
      userSessionReferences: 1,
      localChats: 1,
      pluginManagement: 1,
      pluginReconcile: 1,
      pluginUninstall: 1,
      chatSessionGroups: 1,
      antigravityChatReferences: 1,
      userSessionReferenceFork: 1,
      subchat: 1,
      subchatResume: 1,
      turnContext: 1,
      providers: {
        antigravity,
        dsh: {
          available: dshReady, version: dshReady ? '0.2.2-alpha.2' : undefined,
          turnContext: dshReady ? 1 : 0, messageAttribution: dshReady ? 1 : 0, subchat: dshReady ? 1 : 0, sessionBundle: dshReady ? 1 : 0,
          steering: { supported: false, version: 1, resourceKinds: [] },
          composer: { skillMentions: true, fileMentions: false, imageResources: true, slashCommands: ['model', 'plan', 'compact', 'stop', 'skills', 'new'] },
        },
        'claude-code': {
          ...claude,
          turnContext: claude.available && supportsClaudeAppendSystemPrompt() ? 1 : 0,
          messageAttribution: claude.available && supportedClaudeSubagentStreamFlags().includes('--replay-user-messages') ? 1 : 0,
          steering: { supported: claude.available && supportedClaudeSubagentStreamFlags().includes('--replay-user-messages'), version: 1, transport: 'stream-json', resourceKinds: ['image'] },
          composer: {
            fileMentions: claude.available,
            slashCommands: claude.available,
            imageResources: claude.available,
          },
        },
        codex: {
          ...codex,
          personalApi: appServerAvailable ? 2 : 0,
          turnContext: appServerAvailable ? 1 : 0,
          messageAttribution: appServerAvailable && await supportsNativeMessageAttribution('codex') ? 1 : 0,
          steering: { supported: codexSteering, version: 1, transport: 'app-server', resourceKinds: ['image', 'file'] },
          appServer: { available: appServerAvailable, protocol: appServerAvailable ? 'v2' : undefined },
          composer: {
            fileMentions: true,
            skillMentions: appServerAvailable,
            imageResources: codex.available,
            slashCommands: appServerAvailable
              ? ['model', 'plan', 'compact', 'review', 'stop', 'skills', 'new']
              : [],
          },
        },
        traex: {
          ...traex,
          messageAttribution: 0,
          steering: { supported: traexSteering, version: 1, transport: 'app-server', resourceKinds: ['image', 'file'] },
          available: traex.available && traexAppServerAvailable,
          appServer: { available: traexAppServerAvailable, protocol: traexAppServerAvailable ? 'v2' : undefined },
          composer: {
            fileMentions: false,
            skillMentions: traexAppServerAvailable,
            imageResources: false,
            slashCommands: traexAppServerAvailable ? ['model', 'compact', 'stop', 'skills', 'new'] : [],
          },
        },
        pi: {
          ...pi,
          messageAttribution: pi.available ? 1 : 0,
          composer: {
            fileMentions: false,
            skillMentions: pi.available,
            imageResources: pi.available,
            slashCommands: pi.available ? ['compact', 'stop', 'new'] : [],
          },
        },
      },
    },
  };
}

/**
 * Sanitize an arbitrary string into a git-ref-safe branch name. git refs can't
 * contain spaces, ~ ^ : ? * [ \ .. @{ or control chars, can't end in .lock or /,
 * etc. We keep it conservative: allow [A-Za-z0-9._/-], collapse the rest to '-'.
 */
function sanitizeBranch(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._/-]+/g, '-')
    .replace(/\.\.+/g, '-')
    // `git check-ref-format --branch` rejects a leading `-`. Strip it here as
    // well as the existing dot/slash guards so values such as `-` cannot reach
    // `git worktree add -b` as an invalid branch name.
    .replace(/^[-./]+|[./]+$/g, '')
    .replace(/\/{2,}/g, '/')
    .slice(0, 200);
  return cleaned || '';
}

/** Let Git make the final decision for edge cases such as `.lock` components. */
function isValidBranchName(branch: string): boolean {
  if (!branch) return false;
  try {
    execFileSync('git', ['check-ref-format', '--branch', branch], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

interface TaskRepoSpec {
  name: string;
  branch: string;
  targetPath: string;
}

function normalizeTaskTargetPath(value: unknown, repoName: string): string {
  const raw = String(value ?? `./${repoName}`).trim().replaceAll('\\', '/');
  const normalized = raw.replace(/^\.\//, '').replace(/\/+$/, '');
  if (!normalized || normalized.includes('\0') || path.posix.isAbsolute(normalized)
    || normalized.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error(`invalid targetPath for repo ${repoName}: ${raw}`);
  }
  return normalized;
}

async function refreshTaskRemoteBase(src: string, shortName: string, signal?: AbortSignal): Promise<string> {
  const env = gitEnv();
  const { stdout } = await execFileAsync('git', ['-C', src, 'rev-parse', '--git-common-dir'], {
    timeout: 10_000,
    maxBuffer: 256 * 1024,
    env,
  });
  // Linked worktrees share refs even when their working directories differ.
  const commonDir = await fs.promises.realpath(path.resolve(src, stdout.replace(/\r?\n$/, '')));
  const remoteRef = `refs/remotes/origin/${shortName}`;
  const previous = taskBaseFetches.get(commonDir) ?? Promise.resolve();
  const refresh = previous.then(async () => {
    if (signal?.aborted) throw new Error('task creation cancelled');
    const fetch = (timeout: number) => execFileAsync(
      'git', ['-C', src, 'fetch', '--no-tags', 'origin', `+refs/heads/${shortName}:${remoteRef}`],
      { timeout, maxBuffer: 4 * 1024 * 1024, env: { ...env, LC_ALL: 'C' } },
    );
    const deadline = Date.now() + TASK_GIT_FETCH_TIMEOUT_MS;
    try {
      await fetch(TASK_GIT_FETCH_TIMEOUT_MS);
    } catch (error) {
      // Git outside this queue can advance the ref during a fetch. Repeat the
      // exact fetch once so Git reads the current value before updating it.
      const stderr = (error as { stderr?: string }).stderr;
      const remaining = deadline - Date.now();
      if (signal?.aborted || remaining <= 0 || !stderr?.includes(`cannot lock ref '${remoteRef}': is at `)) {
        throw error;
      }
      await fetch(remaining);
    }
    await execFileAsync('git', ['-C', src, 'rev-parse', '--verify', `${remoteRef}^{commit}`], {
      timeout: 10_000,
      maxBuffer: 4 * 1024 * 1024,
      env,
    });
  });
  const settled = refresh.then(() => undefined, () => undefined);
  taskBaseFetches.set(commonDir, settled);
  void settled.then(() => {
    if (taskBaseFetches.get(commonDir) === settled) taskBaseFetches.delete(commonDir);
  });

  // The caller can stop waiting immediately. A running Git process still
  // owns its queue slot until it exits, and a cancelled entry skips its fetch.
  await new Promise<void>((resolve, reject) => {
    const cancel = () => reject(new Error('task creation cancelled'));
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    void refresh.finally(() => signal?.removeEventListener('abort', cancel)).then(resolve, reject);
  });
  return remoteRef;
}

/** Resolve the refreshed origin ref, falling back to local refs only without origin. */
async function resolveTaskBaseRef(src: string, requested: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw new Error('task creation cancelled');
  const hasOrigin = await execFileAsync('git', ['-C', src, 'remote', 'get-url', 'origin'], {
    timeout: 10_000,
    maxBuffer: 256 * 1024,
    env: gitEnv(),
  }).then(() => true, () => false);
  const shortName = requested.startsWith('origin/') ? requested.slice('origin/'.length) : requested;
  if (hasOrigin) return refreshTaskRemoteBase(src, shortName, signal);

  const candidates = [...new Set([requested, shortName])];
  for (const candidate of candidates) {
    try {
      await execFileAsync('git', ['-C', src, 'rev-parse', '--verify', `${candidate}^{commit}`], {
        timeout: 10_000,
        maxBuffer: 4 * 1024 * 1024,
        env: gitEnv(),
      });
      return candidate;
    } catch {
      // Try the next local/remote spelling of the requested branch.
    }
  }

  throw new Error(
    `local base branch not found: ${requested} (tried ${candidates.join(', ')})`,
  );
}

// ── task-create ─────────────────────────────────────────────────────────────

/**
 * Create a task's on-disk layout on this dev machine and add a git worktree per
 * selected repo, if any. ASYNC (mirrors repo-clone): validate inputs synchronously, then
 * fire the work in the background and return { started:true } immediately.
 * Progress is reported as staged callbacks (started → progress per repo →
 * done/failed) sharing this run's actionId, so the platform renders one
 * execution timeline AND derives a notification on the terminal stage.
 *
 * Layout created under ~/.weacon/tasks/<taskId>/:
 *   worktree/<targetPath> — `git worktree add` off ~/.weacon/repos/<repo> @ <branch>
 *   sessions/         — task-local Claude Code and Codex provider homes
 *   docs/             — task docs
 *
 * The new branch is named <featureId> (sanitized) or `weacon/<taskId prefix>`
 * when featureId is absent. Each source repo MUST already exist under
 * ~/.weacon/repos (worktrees attach to an existing clone).
 */
export function taskCreate(payload: Record<string, unknown>, actionId?: string): ActionResult {
  const type = 'task-create';
  const taskId = String(payload.taskId ?? '').trim();
  if (isUnsafeName(taskId)) return { ok: false, type, error: `task-create: invalid taskId: ${taskId}` };

  if (payload.operation === 'reconcile') {
    const original = String(payload.originalActionId ?? '');
    const file = taskCreateReceiptPath(path.join(ensureTasksRoot(), taskId), original);
    return { ok: true, type, result: reconcileTaskCreation(file, activeTaskCreations.has(taskId)) };
  }

  const rawRepos = Array.isArray(payload.repos) ? (payload.repos as unknown[]) : [];
  const repos: TaskRepoSpec[] = [];
  for (const r of rawRepos) {
    const o = (r ?? {}) as Record<string, unknown>;
    const name = String(o.name ?? '').trim();
    const branch = String(o.branch ?? '').trim();
    if (isUnsafeName(name)) return { ok: false, type, error: `task-create: invalid repo name: ${name}` };
    if (!branch) return { ok: false, type, error: `task-create: missing branch for repo ${name}` };
    try {
      repos.push({ name, branch, targetPath: normalizeTaskTargetPath(o.targetPath, name) });
    } catch (error) {
      return { ok: false, type, error: `task-create: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  if (new Set(repos.map((repo) => repo.targetPath)).size !== repos.length) {
    return { ok: false, type, error: 'task-create: targetPath must be unique per repo' };
  }

  const featureId = String(payload.featureId ?? '').trim();
  const retry = payload.retry === true;
  const workspaceKind = payload.workspaceKind === 'feature' ? 'feature' : 'task';
  if (workspaceKind === 'feature' && !/^\d+$/.test(featureId)) {
    return { ok: false, type, error: 'task-create: feature workspace requires a numeric featureId' };
  }
  const sanitizedFeatureId = featureId ? sanitizeBranch(featureId) : '';
  const branchName = isValidBranchName(sanitizedFeatureId)
    ? sanitizedFeatureId
    : `weacon/${taskId.slice(0, 8)}`;

  const root = ensureTasksRoot();
  const taskDir = path.join(root, taskId);
  const worktreeDir = path.join(taskDir, 'worktree');
  if (activeTaskCreations.has(taskId)) {
    return { ok: false, type, error: `task-create: task creation already running: ${taskId}` };
  }
  const receiptFile = payload.recoverable === true ? taskCreateReceiptPath(taskDir, String(actionId ?? '')) : undefined;
  if (receiptFile) {
    const state = admitTaskCreation(receiptFile);
    if (state === 'fenced') return { ok: false, type, error: 'task-create: this attempt was fenced during reconciliation' };
    if (state === 'accepted') return { ok: true, type, result: { started: true, taskId, branchName } };
  }

  // Feature workspaces have no Git preparation. Materialize their fixed cwd
  // before acknowledging the action so the platform may safely open and send
  // the newly-created chat as soon as this call returns.
  if (workspaceKind === 'feature') {
    const featureChatDir = path.join(os.homedir(), '.weacon', 'feature', featureId, 'chat');
    fs.mkdirSync(featureChatDir, { recursive: true });
    ensureFeatureProviderSessions(taskId, featureId);
    fs.mkdirSync(path.join(taskDir, 'docs'), { recursive: true });
    if (!fs.existsSync(worktreeDir)) fs.symlinkSync(featureChatDir, worktreeDir, 'dir');
    initializeTaskClaudeState(taskId);
  }

  const creationController = new AbortController();
  activeTaskCreations.set(taskId, creationController);

  // Cross a macrotask boundary before any repository or callback work. An
  // async IIFE alone is insufficient: its first resolved `await` continuation
  // can run before runAction's caller resumes and writes the HTTP ACK.
  const createInBackground = async () => {
    const weaconUrl = process.env.WEACON_URL;
    const report = (stage: string, extra: Record<string, unknown>) => {
      if (receiptFile) {
        try { recordTaskCreationStage(receiptFile, stage, { ...extra, branchName }); }
        catch { logMsg(actionId, type, 'task creation receipt update failed', { taskId, stage }, 'error'); }
      }
      if (!weaconUrl) return Promise.resolve(false);
      return sendCallback(weaconUrl, {
        actionId,
        actionType: type,
        stage,
        payload: { taskId, featureId: featureId || undefined, branchName, ...extra, ...(receiptFile ? { taskCreateReceipt: true } : {}) },
      });
    };
    await report('started', { repos: repos.map((r) => r.name) });
    try {
      if (creationController.signal.aborted) throw new Error('task creation cancelled');
      // Repository inspection runs after the acknowledgement. It may execute
      // Git probes, so keeping it out of the HTTP critical path guarantees a
      // slow or numerous repo set cannot consume the platform's 8s timeout.
      const managedRepositories = resolveManagedRepositories(repos.map((repo) => repo.name));
      for (const repo of repos) {
        const repository = managedRepositories.get(repo.name);
        if (!repository) throw new Error(`repo not found on this machine: ${repo.name}`);
        if (repository.status !== 'ready') {
          throw new Error(`repo ${repo.name} is ${repository.status}: ${repository.error ?? 'unknown error'}`);
        }
      }

      // Resolve every base before creating anything. Repositories with origin
      // are fetched to an exact remote-tracking ref and never fall back to a
      // potentially stale same-named local branch.
      const preparedRepos = [] as Array<TaskRepoSpec & { src: string; baseRef: string }>;
      for (const r of repos) {
        const src = managedRepositories.get(r.name)!.path;
        const baseRef = await resolveTaskBaseRef(src, r.branch, creationController.signal);
        preparedRepos.push({ ...r, src, baseRef });
      }
      if (creationController.signal.aborted) throw new Error('task creation cancelled');

      // Feature chats keep provider/session isolation under the hidden task but
      // point the task worktree at ~/.weacon/feature/<requirement-id>/chat.
      // All chat actions can therefore keep resolving task/worktree unchanged.
      for (const sub of ['docs']) {
        fs.mkdirSync(path.join(taskDir, sub), { recursive: true });
      }
      if (workspaceKind === 'feature') {
        ensureFeatureProviderSessions(taskId, featureId);
        const featureChatDir = path.join(os.homedir(), '.weacon', 'feature', featureId, 'chat');
        fs.mkdirSync(featureChatDir, { recursive: true });
        if (!fs.existsSync(worktreeDir)) fs.symlinkSync(featureChatDir, worktreeDir, 'dir');
      } else {
        fs.mkdirSync(worktreeDir, { recursive: true });
      }
      initializeTaskClaudeState(taskId);

      const previouslyMaterialized = retry ? readTaskWorktreeRepos(taskId) : [];
      const created: string[] = [];
      const materializedRepos: TaskRepoSpec[] = [];
      const creationOrder = [...preparedRepos].sort(
        (left, right) => left.targetPath.split('/').length - right.targetPath.split('/').length,
      );
      for (const r of creationOrder) {
        if (creationController.signal.aborted) throw new Error('task creation cancelled');
        const { src, baseRef } = r;
        const dest = path.join(worktreeDir, ...r.targetPath.split('/'));
        if (fs.existsSync(dest)) {
          const recorded = previouslyMaterialized.some(
            (repo) => repo.name === r.name && repo.targetPath === r.targetPath,
          );
          if (!retry || !recorded) throw new Error(`worktree already exists for repo ${r.name}`);
          const currentBranch = (await execFileAsync(
            'git', ['-C', dest, 'branch', '--show-current'], { timeout: 30_000, env: gitEnv() },
          )).stdout.trim();
          if (currentBranch !== branchName) {
            throw new Error(`retry refused: existing worktree for ${r.name} is on ${currentBranch || 'detached HEAD'}, expected ${branchName}`);
          }
          created.push(r.name);
          materializedRepos.push(r);
          continue;
        }
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        // Always create the task branch from the resolved base. Reusing an
        // existing branch would bypass the freshness guarantee.
        await execFileAsync(
          'git',
          ['-C', src, 'worktree', 'add', '-b', branchName, dest, baseRef],
          {
            timeout: TASK_WORKTREE_CREATE_TIMEOUT_MS,
            maxBuffer: 4 * 1024 * 1024,
            env: gitEnv(),
            signal: creationController.signal,
          },
        );
        created.push(r.name);
        materializedRepos.push(r);
        writeTaskWorktreeRepos(taskId, materializedRepos.map(({ name, targetPath }) => ({ name, targetPath })));
        logMsg(actionId, type, `worktree added for '${r.name}' @ ${branchName}`, { taskId, dest, base: baseRef });
        await report('progress', { repo: r.name, dest, base: baseRef, done: created.length, total: repos.length });
      }

      // An empty task still needs an explicit manifest: later user directories
      // must never become repository candidates through legacy discovery.
      if (repos.length === 0) {
        if (previouslyMaterialized.length > 0) throw new Error('retry refused: repository manifest conflicts with empty task');
        writeTaskWorktreeRepos(taskId, []);
      }

      let automations: TaskSetupAutomation[];
      let automationSources: string[];
      try {
        const snapshotManifest = path.join(taskDir, 'scripts', MANAGED_SNAPSHOT_MANIFEST);
        const managedSources = retry && fs.existsSync(snapshotManifest)
          ? []
          : applyManagedRepositoryConfigs(taskDir, created, payload.managedConfigs ?? []);
        const configRoot = path.join(taskDir, 'scripts', MANAGED_SNAPSHOT_DIRECTORY);
        const resolved = loadTaskSetupAutomations(worktreeDir, created, configRoot);
        automations = resolved.steps;
        automationSources = [...managedSources, ...resolved.sources];
      } catch (error) {
        await report('worktree-done', {
          ok: true,
          repos: created,
          worktreeDir,
          setupBlocking: true,
          setupSteps: 1,
        });
        throw error;
      }

      await report('worktree-done', {
        ok: true,
        repos: created,
        worktreeDir,
        setupBlocking: automations.some((step) => step.blocking),
        setupSteps: automations.length,
        automationSources,
      });

      const setupResults = [];
      if (automations.length > 0) {
        const automationController = beginTaskAutomation(taskId);
        await report('setup-started', {
          steps: automations.map((step) => ({
            id: step.id,
            executionKey: `${step.cwdRepo ?? ''}:${step.id}`,
            automationId: step.automationId,
            stepId: step.stepId,
            name: step.name,
            blocking: step.blocking,
            cwdRepo: step.cwdRepo,
            cwdPath: step.cwdPath,
            timeoutSeconds: step.timeoutSeconds,
            command: step.run,
          })),
          automationSources,
        });
        const orderedAutomations = [
          ...automations.filter((step) => step.blocking),
          ...automations.filter((step) => !step.blocking),
        ];
        for (let index = 0; index < orderedAutomations.length; index += 1) {
          const step = orderedAutomations[index];
          const executionKey = `${step.cwdRepo ?? ''}:${step.id}`;
          await report('setup-step-started', {
            step: {
              id: step.id,
              executionKey,
              automationId: step.automationId,
              stepId: step.stepId,
              name: step.name,
              blocking: step.blocking,
              cwdRepo: step.cwdRepo,
              cwdPath: step.cwdPath,
              timeoutSeconds: step.timeoutSeconds,
              command: step.run,
            },
            index,
            total: orderedAutomations.length,
          });
          let outputSequence = 0;
          let outputBuffer = '';
          let outputSnapshot = '';
          let outputStream: 'stdout' | 'stderr' = 'stdout';
          let outputTimer: ReturnType<typeof setTimeout> | undefined;
          let lastOutputReport = Promise.resolve(false);
          const flushOutput = () => {
            if (!outputBuffer) return;
            const chunk = outputBuffer;
            outputBuffer = '';
            const seq = outputSequence++;
            outputSnapshot = `${outputSnapshot}${chunk}`.slice(-64 * 1024);
            if (!weaconUrl) return;
            lastOutputReport = sendEphemeralCallback(weaconUrl, {
              actionId,
              actionType: type,
              stage: 'setup-step-output',
              payload: { taskId, stepId: step.id, executionKey, output: outputSnapshot, seq },
            });
            return lastOutputReport;
          };
          const result = await runTaskSetupStep(step, worktreeDir, ({ stream, chunk }) => {
            if (outputBuffer && outputStream !== stream) void flushOutput();
            outputStream = stream;
            outputBuffer += chunk;
            if (!outputTimer) {
              outputTimer = setTimeout(() => {
                outputTimer = undefined;
                void flushOutput();
              }, 400);
            }
          }, automationController.signal, taskRepoDirectories(taskId));
          if (outputTimer) clearTimeout(outputTimer);
          // Bound the only awaited live-output request; prior snapshots are
          // fire-and-forget and can never delay task completion serially.
          if (outputBuffer) flushOutput();
          await lastOutputReport;
          const { output: _transientOutput, ...persistedResult } = result;
          setupResults.push({
            ...persistedResult,
            automationId: step.automationId,
            stepId: step.stepId ?? step.id,
            stepName: step.name,
            cwdRepo: step.cwdRepo,
          });
          await report('setup-step-finished', {
            step: {
              ...persistedResult,
              executionKey,
              automationId: step.automationId,
              stepId: step.stepId,
              cwdRepo: step.cwdRepo,
              cwdPath: step.cwdPath,
              timeoutSeconds: step.timeoutSeconds,
              command: step.run,
            },
            index,
            total: orderedAutomations.length,
          });
          if (result.cancelled) {
            const blockingResults = setupResults.filter((item) => item.blocking);
            const blockingCompleted = blockingResults.length === automations.filter((item) => item.blocking).length
              && blockingResults.every((item) => item.ok);
            await report('cancelled', {
              ok: false,
              error: 'task automation cancelled by user',
              blockingCompleted,
            });
            finishTaskAutomation(taskId, automationController);
            activeTaskCreations.delete(taskId);
            return;
          }
          const nextStep = orderedAutomations[index + 1];
          if (step.blocking && !nextStep?.blocking) {
            const blockingFailure = setupResults.find((item) => item.blocking && !item.ok);
            await report(blockingFailure ? 'setup-blocking-failed' : 'setup-blocking-done', {
              ok: !blockingFailure,
              ...(blockingFailure ? { error: blockingFailure.error } : {}),
            });
          }
        }
      }
      const failed = setupResults.filter((result) => !result.ok);
      const blockingFailed = failed.some((result) => result.blocking);
      const blockingFailure = failed.find((result) => result.blocking);
      const failedAutomation = blockingFailure
        ? {
            repoName: blockingFailure.cwdRepo,
            automationId: blockingFailure.automationId,
            stepId: blockingFailure.stepId,
            stepName: blockingFailure.stepName,
            error: blockingFailure.error ?? 'blocking setup failed',
          }
        : undefined;
      const failureTarget = failedAutomation
        ? [
            failedAutomation.repoName,
            failedAutomation.automationId,
            failedAutomation.stepId,
          ].filter(Boolean).join('/')
        : '';
      await report(blockingFailed ? 'failed' : 'done', {
        ok: !blockingFailed,
        repos: created,
        worktreeDir,
        setupStatus: blockingFailed ? 'failed' : failed.length > 0 ? 'warning' : 'succeeded',
        setupBlocking: automations.some((step) => step.blocking),
        ...(blockingFailed ? {
          error: `${failureTarget ? `Automation ${failureTarget} (${failedAutomation?.stepName}) failed: ` : ''}${blockingFailure?.error ?? 'blocking setup failed'}`,
          failedAutomation,
        } : {}),
      });
      activeTaskAutomations.delete(taskId);
      activeTaskCreations.delete(taskId);
    } catch (err) {
      activeTaskAutomations.delete(taskId);
      activeTaskCreations.delete(taskId);
      const error = err instanceof Error ? err.message : String(err);
      logMsg(actionId, type, `task-create failed`, { taskId, error }, 'error');
      if (weaconUrl) await report('failed', { ok: false, error });
      else console.warn(`[weacon-agent] task-create '${taskId}' failed:`, error);
    }
  };
  setImmediate(() => void createInBackground());

  return { ok: true, type, result: { started: true, taskId, branchName } };
}

export { taskArchive, type ArchivedWorktreeCommit } from './task-archive.js';

/** Delete one task directory asynchronously and report the terminal result. */
export async function taskDelete(payload: Record<string, unknown>, actionId?: string): Promise<ActionResult> {
  const type = 'task-delete';
  const taskId = String(payload.taskId ?? '').trim();
  const name = String(payload.name ?? '').trim();
  if (isUnsafeName(taskId)) return { ok: false, type, error: `task-delete: invalid taskId: ${taskId}` };
  if (activeTaskDeletions.has(taskId)) {
    return { ok: false, type, error: `task-delete: deletion already running: ${taskId}` };
  }
  try {
    await assertNoDesktopTerminal(taskId);
    cleanupTaskUserReferences(taskId);
  }
  catch (error) { return { ok: false, type, error: `${type}: ${error instanceof Error ? error.message : String(error)}` }; }
  activeTaskDeletions.add(taskId);
  try {
    for (const temporary of listTemporaryChats(taskId)) writeTemporaryChat({ ...temporary, state: 'resetting' });
  } catch (error) {
    activeTaskDeletions.delete(taskId);
    return { ok: false, type, error: `${type}: ${String(error)}` };
  }

  const removeInBackground = async () => {
    const weaconUrl = process.env.WEACON_URL;
    const report = (stage: string, extra: Record<string, unknown>) => {
      if (!weaconUrl) return Promise.resolve(false);
      return sendCallback(weaconUrl, {
        actionId,
        actionType: type,
        stage,
        payload: { taskId, name, ...extra },
      });
    };
    try {
      await report('started', {});
      await stopTaskRuntime(taskId);
      await stopAllTemporaryProcesses(taskId);
      await issueTerminalTicket(taskId, 'purge');
      const taskDir = path.resolve(tasksRoot(), taskId);
      if (path.dirname(taskDir) !== path.resolve(tasksRoot())) {
        throw new Error('task-delete: resolved path escapes tasks root');
      }
      if (fs.existsSync(taskDir)) {
        const worktreeRoot = path.join(taskDir, 'worktree');
        if (fs.existsSync(worktreeRoot) && !fs.lstatSync(worktreeRoot).isSymbolicLink()) {
          let repoDirs: string[] = [];
          try {
            repoDirs = Object.values(taskRepoDirectories(taskId));
          } catch (error) {
            logMsg(actionId, type, 'worktree manifest unreadable; continuing with directory removal', {
              taskId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
          for (const repoDir of repoDirs) {
            try {
              await execFileAsync('git', ['-C', repoDir, 'worktree', 'remove', '--force', repoDir], {
                timeout: 60_000,
                maxBuffer: 4 * 1024 * 1024,
                env: gitEnv(),
              });
            } catch (error) {
              logMsg(actionId, type, 'git worktree cleanup fell back to directory removal', {
                taskId,
                repoDir,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
        }
        fs.rmSync(taskDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
      logMsg(actionId, type, 'task directory deleted', { taskId, taskDir });
      await report('done', { deleted: true });
    } catch (error) {
      await report('failed', { error: error instanceof Error ? error.message : String(error) });
    } finally {
      activeTaskDeletions.delete(taskId);
    }
  };
  setTimeout(() => void removeInBackground(), 0);
  return { ok: true, type, result: { started: true, taskId } };
}

/**
 * Add one managed repository to an existing task. The task branch is reused
 * by name across repositories, while the new worktree is created from the
 * freshly resolved base branch of this repository.
 */
export function taskAddRepo(payload: Record<string, unknown>, actionId?: string): ActionResult {
  const type = 'task-add-repo';
  const taskId = String(payload.taskId ?? '').trim();
  const name = String(payload.name ?? '').trim();
  const branch = String(payload.branch ?? '').trim();
  const branchName = String(payload.branchName ?? '').trim();
  if (isUnsafeName(taskId)) return { ok: false, type, error: `${type}: invalid taskId: ${taskId}` };
  if (isUnsafeName(name)) return { ok: false, type, error: `${type}: invalid repo name: ${name}` };
  if (!branch) return { ok: false, type, error: `${type}: missing branch for repo ${name}` };
  if (!isValidBranchName(branchName)) return { ok: false, type, error: `${type}: invalid task branch: ${branchName}` };

  try {
    resolveManagedRepository(name);
  } catch (error) {
    return { ok: false, type, error: `${type}: ${error instanceof Error ? error.message : String(error)}` };
  }

  const worktreeDir = path.join(tasksRoot(), taskId, 'worktree');
  if (!fs.existsSync(worktreeDir)) return { ok: false, type, error: `${type}: task worktree not found: ${taskId}` };
  const dest = path.join(worktreeDir, name);
  if (fs.existsSync(dest)) return { ok: false, type, error: `${type}: worktree already exists for repo ${name}` };

  void (async () => {
    const weaconUrl = process.env.WEACON_URL;
    const report = (stage: string, extra: Record<string, unknown>) => {
      if (!weaconUrl) return Promise.resolve(false);
      return sendCallback(weaconUrl, {
        actionId,
        actionType: type,
        stage,
        payload: { taskId, repo: { name, branch }, branchName, ...extra },
      });
    };
    await report('started', {});
    try {
      const src = resolveManagedRepository(name).path;
      const baseRef = await resolveTaskBaseRef(src, branch);
      await execFileAsync(
        'git',
        ['-C', src, 'worktree', 'add', '-b', branchName, dest, baseRef],
        { timeout: TASK_WORKTREE_CREATE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, env: gitEnv() },
      );
      await appendTaskWorktreeRepo(taskId, { name, targetPath: name });
      logMsg(actionId, type, `worktree added for '${name}' @ ${branchName}`, { taskId, dest, base: baseRef });
      await report('done', { ok: true, dest, base: baseRef });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await report('failed', { ok: false, error: message });
      logMsg(actionId, type, 'add repo worktree failed', { taskId, repo: name, error: message }, 'error');
    }
  })();

  return { ok: true, type, result: { started: true, taskId, repo: name, branchName } };
}

function existingTaskRepos(taskId: string): {
  worktreeDir: string;
  configRoot: string;
  repoNames: string[];
  repoRoots: Record<string, string>;
} {
  if (isUnsafeName(taskId)) throw new Error('invalid taskId');
  const worktreeDir = path.join(tasksRoot(), taskId, 'worktree');
  const repoNames = readTaskWorktreeRepos(taskId).map((repo) => repo.name);
  const taskDir = path.join(tasksRoot(), taskId);
  const configRoot = path.join(taskDir, 'scripts', MANAGED_SNAPSHOT_DIRECTORY);
  return { worktreeDir, configRoot, repoNames, repoRoots: taskRepoDirectories(taskId) };
}

/** Re-read automation definitions from an existing task without executing them. */
export function taskAutomationScan(payload: Record<string, unknown>): ActionResult {
  const taskId = String(payload.taskId ?? '');
  if (activeTaskAutomations.has(taskId)) {
    return { ok: false, type: 'task-automation-scan', error: 'Hook 正在执行，暂时不能重新扫描' };
  }
  const { worktreeDir, configRoot, repoNames } = existingTaskRepos(taskId);
  const resolved = loadTaskSetupAutomations(worktreeDir, repoNames, configRoot);
  return {
    ok: true,
    type: 'task-automation-scan',
    result: { taskId, repoNames, automationSources: resolved.sources, steps: resolved.steps },
  };
}

/** Resolve definitions and execution state entirely from the task's local files. */
export function taskAutomationList(payload: Record<string, unknown>): ActionResult {
  const taskId = String(payload.taskId ?? '');
  const { worktreeDir, configRoot, repoNames } = existingTaskRepos(taskId);
  const resolved = loadTaskSetupAutomations(worktreeDir, repoNames, configRoot);
  return {
    ok: true,
    type: 'task-automation-list',
    result: {
      taskId,
      automationSources: resolved.sources,
      steps: listTaskAutomationRuns(taskId, resolved.steps),
    },
  };
}

/** Execute exactly one freshly-resolved automation step. */
export function taskAutomationRetry(payload: Record<string, unknown>, actionId?: string): ActionResult {
  const taskId = String(payload.taskId ?? '');
  const executionKeys = Array.isArray(payload.executionKeys)
    ? payload.executionKeys.map(String)
    : [String(payload.executionKey ?? '')];
  if (activeTaskAutomations.has(taskId)) {
    return { ok: false, type: 'task-automation-retry', error: 'Hook 正在执行，暂时不能 Retry' };
  }
  const { worktreeDir, configRoot, repoNames, repoRoots } = existingTaskRepos(taskId);
  const resolved = loadTaskSetupAutomations(worktreeDir, repoNames, configRoot);
  const steps = executionKeys.map((executionKey) => {
    const step = resolved.steps.find((item) => `${item.cwdRepo ?? ''}:${item.id}` === executionKey);
    if (!step) throw new Error(`automation step no longer exists: ${executionKey}`);
    return step;
  });
  const automationController = beginTaskAutomation(taskId);
  void (async () => {
    const type = 'task-automation-retry';
    const weaconUrl = process.env.WEACON_URL;
    const report = (stage: string, extra: Record<string, unknown>) => {
      if (!weaconUrl) return Promise.resolve(false);
      return sendCallback(weaconUrl, {
        actionId, actionType: type, stage, payload: { taskId, ...extra },
      });
    };
    try {
      for (const step of steps) {
        const executionKey = `${step.cwdRepo ?? ''}:${step.id}`;
        const common = {
          id: step.id, executionKey, automationId: step.automationId, stepId: step.stepId,
          name: step.name, blocking: step.blocking, cwdRepo: step.cwdRepo, cwdPath: step.cwdPath,
          timeoutSeconds: step.timeoutSeconds, command: step.run,
        };
        await report('setup-step-started', { step: common });
        let outputSequence = 0;
        let outputBuffer = '';
        let outputSnapshot = '';
        let outputTimer: ReturnType<typeof setTimeout> | undefined;
        let lastOutputReport = Promise.resolve(false);
        const flushOutput = () => {
          if (!outputBuffer) return;
          outputSnapshot = `${outputSnapshot}${outputBuffer}`.slice(-64 * 1024);
          outputBuffer = '';
          if (!weaconUrl) return;
          lastOutputReport = sendEphemeralCallback(weaconUrl, {
            actionId, actionType: type, stage: 'setup-step-output',
            payload: { taskId, stepId: step.id, executionKey, output: outputSnapshot, seq: outputSequence++ },
          });
        };
        const result = await runTaskSetupStep(step, worktreeDir, ({ chunk }) => {
          outputBuffer += chunk;
          if (!outputTimer) {
            outputTimer = setTimeout(() => { outputTimer = undefined; flushOutput(); }, 400);
          }
        }, automationController.signal, repoRoots);
        if (outputTimer) clearTimeout(outputTimer);
        flushOutput();
        await lastOutputReport;
        const { output: _transientOutput, ...persistedResult } = result;
        await report('setup-step-finished', { step: { ...common, ...persistedResult } });
        if (result.cancelled) {
          const blockingSteps = listTaskAutomationRuns(taskId, resolved.steps)
            .filter((item) => item.blocking);
          await report('cancelled', {
            ok: false,
            error: 'task automation cancelled by user',
            blockingCompleted: blockingSteps.every((item) => item.status === 'succeeded'),
          });
          return;
        }
      }
      const currentSteps = listTaskAutomationRuns(taskId, resolved.steps);
      const incomplete = currentSteps.filter((step) => step.status !== 'succeeded');
      const blockingFailure = incomplete.find((step) => step.blocking);
      const setupStatus = blockingFailure
        ? 'failed'
        : incomplete.length > 0
          ? 'warning'
          : 'succeeded';
      await report(blockingFailure ? 'failed' : 'done', {
        ok: !blockingFailure,
        setupStatus,
        setupBlocking: resolved.steps.some((step) => step.blocking),
        ...(blockingFailure ? {
          error: blockingFailure.error
            ?? `blocking automation ${blockingFailure.executionKey} is ${blockingFailure.status}`,
        } : {}),
      });
    } catch (error) {
      await report('failed', { ok: false, error: error instanceof Error ? error.message : String(error) });
    } finally {
      finishTaskAutomation(taskId, automationController);
    }
  })();
  return { ok: true, type: 'task-automation-retry', result: { started: true, taskId, executionKeys, steps } };
}

/** Cancel the currently running setup/retry chain for one task. */
export function taskAutomationCancel(payload: Record<string, unknown>): ActionResult {
  const taskId = String(payload.taskId ?? '').trim();
  if (isUnsafeName(taskId)) {
    return { ok: false, type: 'task-automation-cancel', error: `invalid taskId: ${taskId}` };
  }
  const controller = activeTaskAutomations.get(taskId);
  if (controller) controller.abort();
  const persisted = cancelPersistedTaskAutomation(taskId);
  const cancelled = Boolean(controller) || persisted;
  return {
    ok: true,
    type: 'task-automation-cancel',
    result: { taskId, cancelled, ...(cancelled ? {} : { reason: 'not-running' }) },
  };
}

// ── task-chat-send ────────────────────────────────────────────────────────────

interface FileMention {
  kind: 'file';
  path?: string;
}

const CLAUDE_FALLBACK_COMMANDS: ClaudeComposerCommand[] = [
  { name: 'model', description: '切换当前对话模型', kind: 'agent', source: 'builtin', dispatch: 'claude' },
  { name: 'plan', description: '切换计划模式', kind: 'agent', source: 'builtin', dispatch: 'claude' },
  { name: 'goal', description: '设置或查看当前对话目标', kind: 'agent', source: 'builtin', dispatch: 'claude' },
  { name: 'clear', description: '清空当前 Claude 对话上下文', kind: 'agent', source: 'builtin', dispatch: 'claude' },
  { name: 'review', description: '审查当前代码变更', kind: 'agent', source: 'skill', dispatch: 'claude', origin: { scope: 'system' } },
];

const claudeRuntimeCommands = new Map<string, string[]>();

export interface ClaudeRuntimeOptions {
  slashCommands: string[];
  skills: string[];
  plugins: string[];
}

const CLAUDE_RUNTIME_OPTIONS_TTL_MS = 60_000;
const claudeRuntimeOptionsCache = new Map<string, { expiresAt: number; value: ClaudeRuntimeOptions | null }>();
const claudeRuntimeOptionsInflight = new Map<string, Promise<ClaudeRuntimeOptions | null>>();

interface ActiveCliTurn {
  actionId?: string;
  runId?: string;
  steering?: ClaudeSteering;
  steeringResources?: Map<string, ResolvedChatResource[]>;
  taskId: string;
  child: ChildProcess | null;
  processGroup?: boolean;
  interrupted: boolean;
  sessionId: string;
  failureReason?: string;
  askUserToolUseIds?: Set<string>;
  recoverableAskUserFailures?: number;
  pendingInteraction?: ClaudePendingInteraction;
  resolvedInteraction?: {
    fingerprint: string;
    answers: Record<string, string>;
  };
  backgroundTaskState?: ClaudeBackgroundTaskState;
  responseReady?: boolean;
  report?: (stage: string, extra: Record<string, unknown>) => Promise<boolean>;
}

const activeClaudeTurns = new Map<string, ActiveCliTurn>();
interface ActiveClaudeContextRefresh {
  taskId: string;
  controller: AbortController;
  done: Promise<ReturnType<typeof parseClaudeContextResult>>;
}
const activeClaudeContextRefreshes = new Map<string, ActiveClaudeContextRefresh>();
const activeCodexExecTurns = new Map<string, ActiveCliTurn>();
const activeCodexAppServerChats = new Set<string>();
const activeCodexActionIds = new Map<string, string | undefined>();
const personalApiPreparing = new Set<string>();
const codexSteeringReporters = new Map<string, (stage: string, extra: Record<string, unknown>) => Promise<boolean>>();
const pendingCodexStops = new Set<string>();

export function listActiveChatIds(): string[] {
  return [...new Set([
    ...activeClaudeTurns.keys(),
    ...activeCodexExecTurns.keys(),
    ...activeCodexAppServerChats,
    ...listActiveTraexChatIds(),
    ...listActivePiChatIds(),
    ...listActiveDshChatIds(),
    ...listActiveAntigravityChatIds(),
  ])].sort();
}

export async function shutdownActiveChatTurns(): Promise<void> {
  interruptAllPiTurns();
  for (const turn of activeClaudeTurns.values()) interruptCliTurn(turn);
  for (const turn of activeCodexExecTurns.values()) interruptCliTurn(turn);
  for (const chatId of activeCodexAppServerChats) pendingCodexStops.add(chatId);
  await Promise.all([
    stopDshTurns(),
    stopAntigravityTurns(),
    cancelAllClaudeContextRefreshes(),
    interruptAllCodexAppServers(),
    interruptAllTraexAppServers(),
  ]);
  const deadline = Date.now() + 5_000;
  while (listActiveChatIds().length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await Promise.all([shutdownAllCodexAppServers(), shutdownTraexChats()]);
}

/** Called synchronously immediately before both phases of temporary publication. */
export function assertTemporaryTaskWritable(taskId: string, errorMessage = 'temporary chat workspace is missing, deleting or archived'): void {
  const taskRoot = path.join(tasksRoot(), taskId);
  const archiveRoot = path.join(path.dirname(tasksRoot()), 'user-reference-tombstones', taskId);
  if (activeTaskDeletions.has(taskId) || isTaskArchiveActive(taskId)
    || fs.existsSync(path.join(archiveRoot, 'task.archiving.json')) || fs.existsSync(path.join(archiveRoot, 'task.deleted'))
    || !fs.existsSync(path.join(taskRoot, 'worktree'))) throw new Error(errorMessage);
}

/** Used after the durable temporary-chat fence has blocked delayed setup. */
export async function stopTemporaryChatRuntime(taskId: string, chatId: string): Promise<void> {
  const { interruptPiTurnForChat } = await import('./pi-chat.js');
  const { shutdownTraexAppServersForChat } = await import('../traex-app-server.js');
  interruptPiTurnForChat(taskId, chatId);
  await Promise.all([stopDshTurns(taskId, chatId), shutdownTraexAppServersForChat(taskId, chatId)]);
  for (const turns of [activeClaudeTurns, activeCodexExecTurns]) {
    const active = turns.get(chatId);
    if (active?.taskId === taskId) {
      if (active.processGroup && active.child?.pid) {
        try { process.kill(-active.child.pid, 'SIGKILL'); } catch { /* already exited */ }
      }
      interruptCliTurn(active);
    }
  }
  await Promise.all([cancelClaudeContextRefresh(chatId), shutdownCodexAppServersForChat(taskId, chatId)]);
  const deadline = Date.now() + 10_000;
  while (activeClaudeTurns.has(chatId) || activeCodexExecTurns.has(chatId) || activeCodexAppServerChats.has(chatId)
    || listActiveTraexChatIds().includes(chatId) || listActivePiChatIds().includes(chatId) || listActiveDshChatIds().includes(chatId)
    || personalApiPreparing.has(chatId) || activeClaudeContextRefreshes.has(chatId)) {
    if (Date.now() >= deadline) throw new Error('temporary chat runtime is still stopping; retry the same requestId');
    // An accepted turn may only reach manager setup after the first shutdown.
    await shutdownCodexAppServersForChat(taskId, chatId);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  await shutdownCodexAppServersForChat(taskId, chatId);
}

async function stopTaskRuntime(taskId: string): Promise<void> {
  activeTaskCreations.get(taskId)?.abort();
  const automation = activeTaskAutomations.get(taskId);
  if (automation) automation.abort();
  for (const refresh of activeClaudeContextRefreshes.values()) {
    if (refresh.taskId === taskId) refresh.controller.abort();
  }
  for (const turn of activeClaudeTurns.values()) {
    if (turn.taskId === taskId) interruptCliTurn(turn);
  }
  for (const turn of activeCodexExecTurns.values()) {
    if (turn.taskId === taskId) interruptCliTurn(turn);
  }
  interruptPiTurnsForTask(taskId);
  await Promise.all([
    stopDshTurns(taskId),
    stopAntigravityTurns(taskId),
    shutdownCodexAppServersForTask(taskId),
    shutdownTraexAppServersForTask(taskId),
  ]);
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const running = activeTaskCreations.has(taskId)
      || activeTaskAutomations.has(taskId)
      || [...activeClaudeTurns.values()].some((turn) => turn.taskId === taskId)
      || [...activeCodexExecTurns.values()].some((turn) => turn.taskId === taskId)
      || [...activeClaudeContextRefreshes.values()].some((refresh) => refresh.taskId === taskId);
    if (!running) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('task-delete: timed out while stopping active task processes');
}

function interruptCliTurn(turn: ActiveCliTurn): void {
  turn.interrupted = true;
  terminateCliTurn(turn);
}

function failCliTurn(turn: ActiveCliTurn, reason: string): void {
  turn.failureReason ??= reason;
  terminateCliTurn(turn);
}

function terminateCliTurn(turn: ActiveCliTurn): void {
  const child = turn.child;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const signal = (name: NodeJS.Signals) => {
    if (turn.processGroup && child.pid) {
      try { process.kill(-child.pid, name); return; } catch { /* direct-child fallback */ }
    }
    child.kill(name);
  };
  signal('SIGTERM');
  const forceKill = setTimeout(() => {
    if (turn.processGroup || child.exitCode === null && child.signalCode === null) signal('SIGKILL');
  }, 5_000);
  child.once('close', () => clearTimeout(forceKill));
  forceKill.unref();
}

export function resolveTaskCwd(type: 'task-chat-send' | 'task-chat-send-codex', taskId: string, cwdRepo: string, cwdPath = '.'): string {
  if (isUnsafeName(taskId)) throw new Error(`${type}: invalid taskId: ${taskId}`);
  if (cwdRepo && isUnsafeName(cwdRepo)) throw new Error(`${type}: invalid cwdRepo: ${cwdRepo}`);
  const worktreeDir = path.join(tasksRoot(), taskId, 'worktree');
  if (!fs.existsSync(worktreeDir)) throw new Error(`${type}: task worktree not found (create the task first): ${taskId}`);
  // "." always means the task worktree root. A repo selection is explicit in
  // cwdPath; cwdRepo remains accepted for persisted legacy chats.
  const baseDir = cwdRepo ? taskRepoDirectory(taskId, cwdRepo) : worktreeDir;
  if (!fs.existsSync(baseDir)) throw new Error(`${type}: worktree not found for repo ${cwdRepo}`);
  const relativePath = String(cwdPath || '.').trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '') || '.';
  if (relativePath.includes('\0') || path.posix.isAbsolute(relativePath) || relativePath.split('/').includes('..')) {
    throw new Error(`${type}: invalid cwdPath: ${cwdPath}`);
  }
  const baseReal = fs.realpathSync(baseDir);
  // A short-lived platform migration stored both the legacy cwdRepo and the
  // new worktree-root cwdPath (for example repo + repo/src). Accept those
  // persisted chats without resolving the repository segment twice.
  const normalizedPath = normalizeLegacyChatCwdPath(fs.realpathSync(worktreeDir), baseReal, cwdRepo, relativePath);
  const cwd = fs.realpathSync(path.resolve(baseReal, ...normalizedPath.split('/')));
  if (cwd !== baseReal && !cwd.startsWith(`${baseReal}${path.sep}`)) {
    throw new Error(`${type}: cwdPath escapes worktree: ${cwdPath}`);
  }
  if (!fs.statSync(cwd).isDirectory()) throw new Error(`${type}: cwdPath is not a directory: ${cwdPath}`);
  return cwd;
}

function resolveClaudeCwd(taskId: string, cwdRepo: string, cwdPath = '.'): string {
  return resolveTaskCwd('task-chat-send', taskId, cwdRepo, cwdPath);
}

export function parseClaudeRuntimeOptions(stdout: string): ClaudeRuntimeOptions | null {
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line) as Record<string, unknown>;
      if (event.type !== 'system' || event.subtype !== 'init') continue;
      const names = (value: unknown): string[] => Array.isArray(value)
        ? value.filter((item): item is string => typeof item === 'string' && /^[A-Za-z0-9:_-]+$/.test(item))
        : [];
      return {
        slashCommands: names(event.slash_commands),
        skills: names(event.skills),
        plugins: names(event.plugins),
      };
    } catch {
      // Claude may write diagnostics alongside its JSONL stream.
    }
  }
  return null;
}

async function probeClaudeRuntimeOptions(cwd: string, providerHome: string): Promise<ClaudeRuntimeOptions | null> {
  try {
    const { stdout } = await execFileAsync(
      'claude',
      ['-p', '/help', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'],
      {
        cwd,
        env: { ...gitEnv(), CLAUDE_CONFIG_DIR: providerHome },
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
      },
    );
    return parseClaudeRuntimeOptions(stdout);
  } catch {
    return null;
  }
}

export async function cachedClaudeRuntimeOptions(
  cwd: string,
  providerHome: string,
  loader: () => Promise<ClaudeRuntimeOptions | null> = () => probeClaudeRuntimeOptions(cwd, providerHome),
  ttlMs = CLAUDE_RUNTIME_OPTIONS_TTL_MS,
): Promise<ClaudeRuntimeOptions | null> {
  const key = `${fs.realpathSync(cwd)}\0${path.resolve(providerHome)}`;
  const now = Date.now();
  for (const [cachedKey, entry] of claudeRuntimeOptionsCache) {
    if (entry.expiresAt <= now) claudeRuntimeOptionsCache.delete(cachedKey);
  }
  const cached = claudeRuntimeOptionsCache.get(key);
  if (cached) return cached.value;

  const inflight = claudeRuntimeOptionsInflight.get(key);
  if (inflight) return inflight;

  const pending = loader()
    .then((value) => {
      claudeRuntimeOptionsCache.set(key, {
        expiresAt: Date.now() + ttlMs,
        value,
      });
      return value;
    })
    .finally(() => {
      claudeRuntimeOptionsInflight.delete(key);
    });
  claudeRuntimeOptionsInflight.set(key, pending);
  return pending;
}

export function mergeClaudeComposerCommands(
  discovered: ClaudeComposerCommand[],
  runtime?: ClaudeRuntimeOptions | null,
): ClaudeComposerCommand[] {
  const metadata = new Map<string, ClaudeComposerCommand>();
  for (const command of [...CLAUDE_FALLBACK_COMMANDS, ...discovered]) {
    if (command.source === 'plugin' && command.origin?.pluginName && !command.name.includes(':')) {
      const name = `${command.origin.pluginName}:${command.name}`;
      if (runtime?.slashCommands.includes(name)) metadata.set(name, { ...command, name });
    }
    const previous = metadata.get(command.name);
    if (command.source !== 'plugin' || !previous || previous.source === 'plugin') metadata.set(command.name, command);
  }
  if (!runtime) return [...metadata.values()]
    .filter((command) => command.name !== 'compact')
    .sort((left, right) => left.name.localeCompare(right.name));

  const merged = new Map<string, ClaudeComposerCommand>();
  const runtimeSkills = new Set(runtime?.skills ?? []);
  for (const name of runtime.slashCommands) {
    // /compact 由底部指示条按钮驱动，从 composer 命令面板隐藏，避免用户敲带
    // mention/附件的 /compact 被前置 prompt 打断 CLI 的 slash 前缀识别。
    if (name === 'compact') continue;
    const known = metadata.get(name);
    if (runtimeSkills.has(name)) {
      merged.set(name, {
        name,
        description: known?.description || 'Claude Skill',
        kind: 'agent',
        source: known?.source === 'plugin' ? 'plugin' : 'skill',
        ...(known?.origin ? { origin: known.origin } : {}),
        dispatch: 'claude',
      });
      continue;
    }
    merged.set(name, known ?? { name, description: 'Claude Code 命令', kind: 'agent', source: 'runtime', dispatch: 'claude' });
  }
  for (const command of discovered) {
    if (command.source === 'plugin' && !merged.has(command.name)) merged.set(command.name, command);
  }
  // Claude print mode supports `--permission-mode plan`, but does not expose
  // the TUI mode switch in system/init.slash_commands. Weacon owns this command.
  const plan = metadata.get('plan');
  if (plan) merged.set('plan', plan);
  return [...merged.values()].sort((left, right) => left.name.localeCompare(right.name));
}

function claudeComposerCommands(
  cwd: string,
  runtime?: ClaudeRuntimeOptions | null,
  providerHome = path.join(process.env.HOME || os.homedir(), '.claude'),
): ClaudeComposerCommand[] {
  if (runtime) return mergeClaudeComposerCommands(discoverClaudeCommands(cwd, providerHome), runtime);
  const cached = claudeRuntimeCommands.get(fs.realpathSync(cwd));
  const cachedRuntime = cached ? { slashCommands: cached, skills: [], plugins: [] } : null;
  return mergeClaudeComposerCommands(discoverClaudeCommands(cwd, providerHome), cachedRuntime);
}

async function refreshClaudeContextSnapshot(args: {
  actionId?: string;
  taskId: string;
  chatId: string;
  sessionId: string;
  cwd: string;
  providerHome: string;
  signal?: AbortSignal;
}): Promise<ReturnType<typeof parseClaudeContextResult>> {
  try {
    const probe = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      const child = execFile(
        'claude',
        ['-p', '/context', '--resume', args.sessionId, '--output-format', 'json', '--no-session-persistence'],
        {
          cwd: args.cwd,
          env: claudeProcessEnv(args.providerHome),
          // Large sessions can take noticeably longer to load than a normal
          // CLI capability probe. A real turn aborts this optional refresh.
          timeout: 45_000,
          maxBuffer: 1024 * 1024,
          signal: args.signal,
        },
        (error, stdout, stderr) => {
          if (error) reject(error);
          else resolve({ stdout, stderr });
        },
      );
      // `claude -p` waits briefly for piped input when stdin remains open.
      // This probe has no stdin payload, so close it explicitly.
      child.stdin?.end();
    });
    const snapshot = parseClaudeContextResult(String(probe.stdout));
    if (!snapshot) {
      logMsg(args.actionId, 'task-chat-send', 'claude context refresh unavailable', {
        taskId: args.taskId,
        chatId: args.chatId,
      }, 'warn');
      return null;
    }
    assertTemporaryChatActive();
    writeClaudeContextSnapshot(args.sessionId, args.providerHome, snapshot);
    return snapshot;
  } catch (err) {
    if (args.signal?.aborted) return null;
    logMsg(args.actionId, 'task-chat-send', 'claude context refresh failed', {
      taskId: args.taskId,
      chatId: args.chatId,
      error: err instanceof Error ? err.message : String(err),
    }, 'warn');
    return null;
  }
}

function startClaudeContextRefresh(args: {
  actionId?: string;
  taskId: string;
  chatId: string;
  sessionId: string;
  cwd: string;
  providerHome: string;
}): Promise<ReturnType<typeof parseClaudeContextResult>> {
  if (!temporaryChatIsActive()) return Promise.resolve(null);
  const existing = activeClaudeContextRefreshes.get(args.chatId);
  if (existing) return existing.done;

  const controller = new AbortController();
  let refresh: ActiveClaudeContextRefresh | undefined;
  const done = (async () => {
    try {
      return await refreshClaudeContextSnapshot({ ...args, signal: controller.signal });
    } finally {
      if (activeClaudeContextRefreshes.get(args.chatId) === refresh) {
        activeClaudeContextRefreshes.delete(args.chatId);
      }
    }
  })();
  const entry: ActiveClaudeContextRefresh = { taskId: args.taskId, controller, done };
  refresh = entry;
  activeClaudeContextRefreshes.set(args.chatId, entry);
  return done;
}

async function cancelClaudeContextRefresh(chatId: string): Promise<void> {
  const refresh = activeClaudeContextRefreshes.get(chatId);
  if (!refresh) return;
  refresh.controller.abort();
  await refresh.done;
}

async function cancelAllClaudeContextRefreshes(): Promise<void> {
  const refreshes = [...activeClaudeContextRefreshes.values()];
  for (const refresh of refreshes) refresh.controller.abort();
  await Promise.all(refreshes.map((refresh) => refresh.done));
}

/**
 * Run one turn of a claude code chat inside a task's worktree, streaming the
 * model's output back to the platform as many `progress` callbacks (one per
 * stream-json event). ASYNC: validate, spawn `claude`, return { started:true }
 * immediately.
 *
 * Multi-turn context is carried by claude's own session file: the first turn
 * uses --session-id <sessionId> (a platform-minted UUID) and later turns use
 * --resume <sessionId>. New sessions use a task-local CLAUDE_CONFIG_DIR;
 * existing sessions found in the legacy global config dir keep using it.
 *
 * Terminal stages are the CUSTOM `chat-done` / `chat-failed` (NOT done/failed)
 * so a chatty conversation never spams the notification bell — it still lands on
 * the execution trace and is streamed to the browser over SSE.
 */
export async function taskChatSend(payload: Record<string, unknown>, actionId?: string): Promise<ActionResult> {
  const type = 'task-chat-send';
  const operation = String(payload.operation ?? 'turn');
  const taskId = String(payload.taskId ?? '').trim();
  const chatId = String(payload.chatId ?? '').trim();
  const sessionId = String(payload.sessionId ?? '').trim();
  const text = String(payload.text ?? '');
  const resume = payload.resume === true; // platform: true when this session already exists
  const fullAccess = payload.fullAccess !== false;
  const platformSettings = payload.settings && typeof payload.settings === 'object'
    ? payload.settings as Record<string, unknown>
    : {};
  const cwdRepo = String(payload.cwdRepo ?? '').trim();
  const cwdPath = String(payload.cwdPath ?? '.').trim() || '.';
  // Platform sets this true only for a top-level main claude-code chat whose owner has
  // enabled the subagent MCP tool. When true we mount the weacon-subagent MCP server via
  // --mcp-config. Subagent turns (and collaboration turns) always send false, so a
  // subagent's own claude never sees dispatch_subagent — nesting is prevented physically.
  const subagentEnabled = payload.subagentEnabled === true;

  if (operation === 'steer-status') return steerStatus(type, payload);
  if (operation === 'steer') {
    const active = activeClaudeTurns.get(chatId);
    let resources: ResolvedChatResource[] = [];
    return deliverSteering(type, payload, async () => {
      checkSteeringTarget(payload.expectedRunId, active?.runId ?? null, active?.pendingInteraction);
      if (!active || active.taskId !== taskId || active.sessionId !== sessionId || !active.steering?.canSteer) throw new SteeringRejected('NO_ACTIVE_TURN');
      if (/^\s*\//.test(text)) throw new SteeringRejected('UNSUPPORTED_COMMAND');
      const mentions = (Array.isArray(payload.mentions) ? payload.mentions : []) as FileMention[];
      let content;
      try {
        const cwd = resolveCodexCwd(taskId, cwdRepo, cwdPath);
        validateFileMentions(cwd, mentions, 'Claude');
        resources = resolveChatResources(chatId, payload.resources);
        content = claudeSteeringContent(prependChatSessionMentions(text, payload.mentions, { taskId, chatId }), resources);
      } catch (error) { throw new SteeringRejected(String(error)); }
      checkSteeringTarget(payload.expectedRunId, activeClaudeTurns.get(chatId)?.runId ?? null, active.pendingInteraction);
      active.steeringResources ??= new Map();
      active.steeringResources.set(String(payload.messageId), resources);
      await active.steering.send(String(payload.messageId), sessionId, content, () => {
        acceptLateSteering(payload, (delivery) => { return active.report?.('message-accepted', { ...delivery, text, mentions: payload.mentions, resources: resources.map((resource) => resource.descriptor) }); });
      });
      if (active.responseReady) { active.responseReady = false; void active.report?.('response-resumed', {}); }
      return { nativeMessageId: String(payload.messageId) };
    }, (delivery) => { return active?.report?.('message-accepted', { ...delivery, text, mentions: payload.mentions, resources: resources.map((resource) => resource.descriptor) }); });
  }
  if (operation === 'history') {
    if (!sessionId) return { ok: false, type, error: 'task-chat-send: history requires sessionId' };
    if (!chatId) return { ok: false, type, error: 'task-chat-send: history requires chatId' };
    try {
      const claudeHome = claudeHomeForSession(taskId, sessionId);
      return { ok: true, type, result: restoreSteeringHistoryResources(taskId, chatId, await readNativeSessionHistory({ provider: 'claude-code', sessionId, home: claudeHome, chatId })) };
    } catch (err) {
      return { ok: false, type, error: err instanceof Error ? err.message : String(err) };
    }
  }
  if (operation === 'turn' && payload.taskAgentRuntime != null) {
    try { materializeTaskAgentRuntime(taskId, payload.taskAgentRuntime); }
    catch (error) { return { ok: false, type, error: error instanceof Error ? error.message : String(error) }; }
  }
  if (operation === 'interaction-state') {
    if (!chatId) return { ok: false, type, error: 'task-chat-send: interaction-state requires chatId' };
    const pending = readPendingInteraction(path.join(tasksRoot(), taskId), chatId);
    const active = activeClaudeTurns.get(chatId);
    const backgroundTasks = active?.backgroundTaskState
      ? listClaudeBackgroundTasks(active.backgroundTaskState)
      : [];
    return {
      ok: true,
      type,
      result: {
        pending,
        active: Boolean(active && pending && active.pendingInteraction?.requestId === pending.requestId),
        turnActive: Boolean(active),
        phase: !active
          ? 'idle'
          : active.pendingInteraction
            ? 'awaiting-user'
            : active.responseReady
              ? 'background'
              : 'responding',
        backgroundTasks,
        turnControl: { version: 1, actionId: active?.actionId ?? null, runId: active?.runId ?? null },
        ...steeringState(active?.steering?.canSteer ? active.runId ?? null : null, active?.pendingInteraction, ['image'], supportedClaudeSubagentStreamFlags().includes('--replay-user-messages')),
      },
    };
  }
  if (operation === 'answer-interaction') {
    if (!chatId) return { ok: false, type, error: 'task-chat-send: answer-interaction requires chatId' };
    const requestId = String(payload.requestId ?? '').trim();
    const active = activeClaudeTurns.get(chatId);
    const pending = active?.pendingInteraction;
    if (!active || !pending || pending.requestId !== requestId || active.sessionId !== sessionId) {
      return { ok: false, type, error: 'task-chat-send: interaction is no longer active' };
    }
    if (!active.child?.stdin?.writable) {
      return { ok: false, type, error: 'task-chat-send: Claude input stream is not writable' };
    }
    try {
      const answers = validateAskUserAnswers(pending.questions, payload.answers);
      for (const response of askUserControlResponses(pending, answers)) {
        active.child.stdin.write(`${JSON.stringify(response)}\n`);
      }
      active.resolvedInteraction = {
        fingerprint: pending.fingerprint ?? askUserQuestionFingerprint(pending.questions),
        answers,
      };
      active.pendingInteraction = undefined;
      clearPendingInteraction(path.join(tasksRoot(), taskId), chatId, requestId);
      const resolvedReport = active.report?.('interaction-resolved', { requestId, answers });
      void resolvedReport?.catch(() => undefined);
      return { ok: true, type, result: { requestId, answers } };
    } catch (err) {
      return { ok: false, type, error: err instanceof Error ? err.message : String(err) };
    }
  }

  let cwd: string;
  try {
    cwd = resolveClaudeCwd(taskId, cwdRepo, cwdPath);
  } catch (err) {
    return { ok: false, type, error: err instanceof Error ? err.message : String(err) };
  }
  if (operation === 'context') {
    if (!sessionId) return { ok: false, type, error: 'task-chat-send: context requires sessionId' };
    if (!chatId) return { ok: false, type, error: 'task-chat-send: context requires chatId' };
    if (activeClaudeTurns.has(chatId)) {
      return { ok: true, type, result: { refreshed: false, reason: 'active-turn' } };
    }
    const providerHome = claudeHomeForSession(taskId, sessionId);
    const snapshot = await startClaudeContextRefresh({
      actionId,
      taskId,
      chatId,
      sessionId,
      cwd,
      providerHome,
    });
    return snapshot
      ? { ok: true, type, result: { refreshed: true, context_window: snapshot.context_window } }
      : { ok: true, type, result: { refreshed: false, reason: 'unavailable' } };
  }
  if (operation === 'options') {
    try {
      const providerHome = claudeHomeForSession(taskId, sessionId);
      const [runtime, supportedEfforts] = await Promise.all([
        cachedClaudeRuntimeOptions(cwd, providerHome),
        supportedClaudeEfforts(),
      ]);
      const settings = readClaudeChatSettings(taskId, chatId);
      const efforts = supportedEfforts.length ? ['default', ...supportedEfforts] : [];
      const commands = claudeComposerCommands(cwd, runtime, providerHome).filter((command) => command.name !== 'effort');
      if (efforts.length) commands.push({ name: 'effort', description: '切换当前对话推理强度', kind: 'agent', source: 'builtin', dispatch: 'claude' });
      commands.sort((left, right) => left.name.localeCompare(right.name));
      const skills = commands.filter((command) => command.source === 'skill' || command.source === 'plugin').map((command) => command.name);
      return { ok: true, type, result: { interactive: true, commands, skills, plugins: runtime?.plugins ?? [], models: CLAUDE_MODELS, currentModel: settings.model ?? 'default', efforts, currentEffort: settings.effort ?? 'default', mentionKinds: ['file', 'skill'], resourceKinds: ['image'], resourceLimits: { maxCountPerTurn: 4, maxBytesPerResource: 10 * 1024 * 1024, acceptedMimeTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] } } };
    } catch (err) {
      return { ok: false, type, error: `${type}: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  if (operation === 'command') {
    const command = String(payload.command ?? '').trim();
    if (command === 'effort') {
      try {
        const rawArgs = payload.args && typeof payload.args === 'object' ? payload.args as Record<string, unknown> : {};
        const effort = normalizeClaudeEffort(rawArgs.effort);
        await validateClaudeEffortSupport(effort);
        const settings = writeClaudeChatEffort(taskId, chatId, effort ?? 'default');
        return { ok: true, type, result: { command, effort: settings.effort ?? 'default' } };
      } catch (err) {
        return { ok: false, type, error: `${type}: ${err instanceof Error ? err.message : String(err)}` };
      }
    }
    if (command === 'model') {
      if (activeClaudeTurns.has(chatId)) return { ok: false, type, error: `${type}: cannot change model while a Claude turn is running` };
      try {
        const rawArgs = payload.args && typeof payload.args === 'object' ? payload.args as Record<string, unknown> : {};
        const settings = writeClaudeChatModel(taskId, chatId, rawArgs.model);
        return { ok: true, type, result: { command, model: settings.model ?? 'default' } };
      } catch (err) {
        return { ok: false, type, error: `${type}: ${err instanceof Error ? err.message : String(err)}` };
      }
    }
    if (command !== 'stop' && command !== 'compact') return { ok: false, type, error: `${type}: unsupported command: ${command}` };
    if (command === 'compact') {
      if (!sessionId) return { ok: false, type, error: `${type}: compact requires sessionId` };
      if (activeClaudeTurns.has(chatId)) return { ok: false, type, error: `${type}: chat already has an active turn` };
      const rawArgs = payload.args && typeof payload.args === 'object' ? payload.args as Record<string, unknown> : {};
      const instructions = typeof rawArgs.instructions === 'string' ? rawArgs.instructions.trim() : '';
      const compactText = instructions ? `/compact ${instructions}` : '/compact';
      return taskChatSend({
        ...payload,
        operation: 'turn',
        text: compactText,
        resume: true,
        mentions: [],
        resources: [],
      }, actionId);
    }
    const active = activeClaudeTurns.get(chatId);
    if (!active || (sessionId && active.sessionId !== sessionId)) {
      return { ok: true, type, result: { command, interrupted: false, reason: 'not-active' } };
    }
    if ((payload.expectedActionId !== undefined && payload.expectedActionId !== active.actionId)
      || (payload.expectedRunId !== undefined && payload.expectedRunId !== active.runId)) {
      return { ok: true, type, result: { command, interrupted: false, reason: 'run-changed' } };
    }
    interruptCliTurn(active);
    return { ok: true, type, result: { command, interrupted: true } };
  }
  if (operation !== 'turn') return { ok: false, type, error: `task-chat-send: unsupported operation: ${operation}` };
  if (!chatId) return { ok: false, type, error: 'task-chat-send: missing chatId' };
  if (!sessionId) return { ok: false, type, error: 'task-chat-send: missing sessionId' };
  let chatSettings;
  try {
    chatSettings = readClaudeChatSettings(taskId, chatId);
    await validateClaudeEffortSupport(chatSettings.effort);
  } catch (err) {
    return { ok: false, type, error: `${type}: ${err instanceof Error ? err.message : String(err)}` };
  }
  let images;
  try {
    images = resolveChatResources(chatId, payload.resources);
  } catch (err) {
    return { ok: false, type, error: `task-chat-send: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!text.trim() && images.length === 0) return { ok: false, type, error: 'task-chat-send: empty turn' };
  const mentions = (Array.isArray(payload.mentions) ? payload.mentions : [])
    .filter((item): item is FileMention => Boolean(item) && typeof item === 'object' && (item as FileMention).kind === 'file');
  let promptText: string;
  let userReferenceDirectories: string[];
  try {
    validateFileMentions(cwd, mentions, 'Claude');
    userReferenceDirectories = readableUserReferenceDirectories({ taskId, chatId });
    promptText = prependChatSessionMentions(text, payload.mentions, { taskId, chatId });
  } catch (err) {
    return { ok: false, type, error: err instanceof Error ? err.message : String(err) };
  }
  if (activeClaudeTurns.has(chatId)) return { ok: false, type, error: `${type}: chat already has an active turn` };
  const backgroundTaskState: ClaudeBackgroundTaskState = {
    activeTaskIds: new Set<string>(),
    tasks: new Map(),
    snapshotSeen: false,
  };
  const initialInputUuid = chatMessageId(payload) ?? randomUUID();
  const activeTurn: ActiveCliTurn = {
    actionId,
    runId: steeringRunId(randomUUID())!,
    taskId,
    child: null,
    interrupted: false,
    sessionId,
    askUserToolUseIds: new Set<string>(),
    recoverableAskUserFailures: 0,
    backgroundTaskState,
    responseReady: false,
  };
  // Reserve the chat before the first await. Otherwise a context request can
  // slip in after cancellation observes no refresh but before this turn is
  // registered, leaving two concurrent `claude --resume` processes.
  activeClaudeTurns.set(chatId, activeTurn);
  admitChatCreationTurn(chatId, actionId);
  activateBotContext(taskId, chatId, 'claude-code', payload.botContext, actionId, cwd);
  // Context refresh is supplementary. A real user turn always wins and must
  // never race another `claude --resume` process on this session.
  await cancelClaudeContextRefresh(chatId);
  let systemPrompt: string | undefined;
  try {
    systemPrompt = await chatTurnSystemPrompt({ taskId, chatId, provider: 'claude-code', resume, sessionId,
      requirementSystemPrompt: String(payload.requirementSystemPrompt ?? '').trim(),
      turnContext: resume && payload.turnContext && !supportsClaudeAppendSystemPrompt() ? undefined : payload.turnContext });
  } catch (error) {
    if (activeClaudeTurns.get(chatId) === activeTurn) activeClaudeTurns.delete(chatId);
    return { ok: false, type, error: String(error) };
  }
  // Fire-and-forget the claude turn; stream events out via callbacks.
  void (async () => {
    const weaconUrl = process.env.WEACON_URL;
    let seq = 0;
    const turnReporter = createClaudeTurnReporter((stage, extra) => {
      if (!weaconUrl) return Promise.resolve(false);
      const turnOrigin = payload.turnOrigin === 'interactive' ? 'interactive' : undefined;
      return sendCallback(weaconUrl, {
        actionId,
        actionType: type,
        stage,
        payload: { chatId, taskId, sessionId, seq: seq++, ...(turnOrigin ? { turnOrigin } : {}), ...extra },
      });
    });
    const report = turnReporter.report;
    activeTurn.report = report;

    const nativeSessionExists = () => temporaryChatIsActive() && Boolean(
      locateClaudeSessionFile(sessionId, claudeHomeForSession(taskId, sessionId)),
    );

    const resources = images.map((image) => image.descriptor);
    await report('started', { cwd, text: promptText, mentions: payload.mentions, resources, runId: activeTurn.runId, messageId: initialInputUuid });

    // `claude -p <text> --output-format stream-json --verbose` prints one JSON
    // object per line to stdout (system/assistant/user/result events). First
    // turn pins the session id; later turns resume it. The task-local provider
    // home links shared auth/config entries while retaining local session data.
    let promptWithAttachments = attachmentPrompt(promptText, images);
    const args = [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-prompt-tool',
      'stdio',
      ...supportedClaudeSubagentStreamFlags(),
      resume ? '--resume' : '--session-id',
      sessionId,
    ];
    if (chatSettings.model) args.push('--model', chatSettings.model);
    if (chatSettings.effort) args.push('--effort', chatSettings.effort);
    const permissionMode = String(
      platformSettings.claudePermissionMode
      ?? (platformSettings.collaborationMode === 'plan' ? 'plan' : 'fullAccess'),
    );
    if (permissionMode === 'fullAccess') args.push('--dangerously-skip-permissions');
    else if (['acceptEdits', 'auto', 'manual', 'plan'].includes(permissionMode)) {
      args.push('--permission-mode', permissionMode);
    } else if (fullAccess) {
      // Compatibility with older platforms that only sent the fullAccess flag.
      args.push('--dangerously-skip-permissions');
    }
    if (images.length > 0) args.push('--add-dir', path.dirname(images[0].absolutePath));
    for (const directory of userReferenceDirectories) args.push('--add-dir', directory);
    if (botContextSkillPrompt(taskId, chatId)) args.push('--add-dir', path.dirname(botContextSkillFile()));
    const appendSystemPrompts: string[] = [];
    if (systemPrompt) appendSystemPrompts.push(systemPrompt);
    let subagentMcpConfig: { path: string; token: string } | null = null;
    if (subagentEnabled) {
      try { subagentMcpConfig = writeSubagentMcpConfig(taskId, chatId, payload); }
      catch (error) {
        if (activeClaudeTurns.get(chatId) === activeTurn) activeClaudeTurns.delete(chatId);
        await report('chat-failed', { ok: false, error: String(error), sessionExists: nativeSessionExists() });
        return;
      }
      if (subagentMcpConfig) {
        args.push('--mcp-config', subagentMcpConfig.path);
      }
    }
    if (appendSystemPrompts.length > 0) {
      const appendedPrompt = appendSystemPrompts.join('\n\n');
      if (supportsClaudeAppendSystemPrompt()) args.push('--append-system-prompt', appendedPrompt);
      else promptWithAttachments = `<system-context>\n${appendedPrompt}\n</system-context>\n\n${promptWithAttachments}`;
    }

    if (!temporaryChatIsActive()) {
      if (activeClaudeTurns.get(chatId) === activeTurn) activeClaudeTurns.delete(chatId);
      return;
    }
    const providerHome = claudeHomeForSession(taskId, resume ? sessionId : undefined);
    // Trust this task's workspace so its checked-in `.claude/settings.json`
    // permission entries are honored instead of being dropped with a warning.
    trustClaudeWorkspace(providerHome, cwd);
    let child;
    try {
      const env = claudeProcessEnv(providerHome, taskId, chatId);
      activeTurn.processGroup = isTemporaryChatScope() && process.platform !== 'win32';
      child = spawn('claude', args, {
        detached: activeTurn.processGroup,
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      // A PID proves creation before Node emits its asynchronous spawn event.
      if (child.pid !== undefined) turnReporter.spawned();
      activeTurn.child = child;
      journalTemporaryProcess(child, taskId);
      if (supportedClaudeSubagentStreamFlags().includes('--replay-user-messages') && child.stdin) activeTurn.steering = new ClaudeSteering(child.stdin);
      if (activeTurn.interrupted) interruptCliTurn(activeTurn);
      child.stdin?.write(`${JSON.stringify({
        type: 'user',
        uuid: initialInputUuid,
        session_id: sessionId,
        message: { role: 'user', content: [{ type: 'text', text: promptWithAttachments }] },
      })}\n`);
    } catch (err) {
      removeSubagentMcpConfig(subagentMcpConfig);
      if (activeClaudeTurns.get(chatId) === activeTurn) activeClaudeTurns.delete(chatId);
      const error = err instanceof Error ? err.message : String(err);
      logMsg(actionId, type, 'claude spawn failed', { taskId, chatId, error }, 'error');
      await report('chat-failed', { ok: false, error, sessionExists: nativeSessionExists() });
      return;
    }

    // Batch token-level partial/subagent events so the realtime callback path
    // does not create one HTTP request per token.
    let buf = '';
    let finalAnswer: string | null = null;
    let eventBatch: unknown[] = [];
    let eventBatchTimer: ReturnType<typeof setTimeout> | undefined;
    const flushEventBatch = async () => {
      if (eventBatchTimer) clearTimeout(eventBatchTimer);
      eventBatchTimer = undefined;
      if (eventBatch.length === 0) return;
      const events = eventBatch;
      eventBatch = [];
      await report('progress', { events });
    };
    const queueEvent = (event: unknown) => {
      eventBatch.push(event);
      if (!eventBatchTimer) {
        eventBatchTimer = setTimeout(() => void flushEventBatch(), 300);
        eventBatchTimer.unref();
      }
    };
    const flushLines = (final = false) => {
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        emitLine(line);
      }
      if (final && buf.trim()) {
        emitLine(buf.trim());
        buf = '';
      }
    };
    const emitLine = (line: string) => {
      let event: unknown = null;
      try {
        event = JSON.parse(line);
      } catch {
        // Non-JSON line (shouldn't happen with stream-json, but be safe): pass raw.
        event = { type: 'raw', text: line };
      }
      if (event && typeof event === 'object') {
        const record = event as Record<string, unknown>;
        if (record.type === 'user' && record.uuid === initialInputUuid) return;
        if (record.type === 'user' && typeof record.uuid === 'string') record.weaconMessageId = record.uuid;
        activeTurn.steering?.observe(record);
        const steeringResources = record.type === 'user' && typeof record.uuid === 'string' ? activeTurn.steeringResources?.get(record.uuid) : undefined;
        if (steeringResources && record.message && typeof record.message === 'object') {
          record.weaconResources = steeringResources.map((resource) => resource.descriptor);
          const message = record.message as Record<string, unknown>;
          if (Array.isArray(message.content)) message.content = message.content.filter((part) => !part || typeof part !== 'object' || part.type !== 'image');
        }
        updateClaudeBackgroundTaskIds(record, backgroundTaskState);
        if (activeTurn.responseReady && record.type === 'assistant') {
          activeTurn.responseReady = false;
          void report('response-resumed', {
            backgroundTasks: listClaudeBackgroundTasks(backgroundTaskState),
          });
        }
        for (const toolUseId of claudeAskUserToolUseIds(record)) {
          activeTurn.askUserToolUseIds?.add(toolUseId);
        }
        const interactionFailure = claudeAskUserFailure(
          record,
          activeTurn.askUserToolUseIds ?? new Set<string>(),
        );
        if (interactionFailure) {
          const pending = activeTurn.pendingInteraction;
          if (
            isRecoverableAskUserInputFailure(interactionFailure)
            && !pending
            && (activeTurn.recoverableAskUserFailures ?? 0) < 2
          ) {
            // Claude receives input-validation errors as tool results and can
            // correct the malformed AskUserQuestion in the same turn. Do not
            // kill the CLI before the model gets that retry opportunity.
            activeTurn.askUserToolUseIds?.delete(interactionFailure.toolUseId);
            activeTurn.recoverableAskUserFailures = (activeTurn.recoverableAskUserFailures ?? 0) + 1;
            queueEvent(event);
            void report('interaction-cleared', {
              toolUseId: interactionFailure.toolUseId,
              error: interactionFailure.error,
              recoverable: true,
            });
            return;
          }
          const error = `AskUserQuestion 交互失败，未收到用户回答：${interactionFailure.error}`;
          activeTurn.pendingInteraction = undefined;
          clearPendingInteraction(path.join(tasksRoot(), taskId), chatId, pending?.requestId);
          queueEvent(event);
          void report('interaction-cleared', {
            requestId: pending?.requestId,
            toolUseId: interactionFailure.toolUseId,
            error,
          });
          failCliTurn(activeTurn, error);
          return;
        }
        if (activeTurn.failureReason) return;
        const request = record.type === 'control_request' && record.request && typeof record.request === 'object'
          ? record.request as Record<string, unknown>
          : null;
        if (request?.subtype === 'can_use_tool' && request.tool_name === 'AskUserQuestion') {
          try {
            const requestId = String(record.request_id ?? '').trim();
            const toolUseId = String(request.tool_use_id ?? '').trim();
            if (!requestId || !toolUseId || !request.input || typeof request.input !== 'object') {
              throw new Error('AskUserQuestion control request is incomplete');
            }
            const interaction: ClaudePendingInteraction = {
              type: 'ask-user-question',
              requestId,
              toolUseId,
              taskId,
              chatId,
              sessionId,
              questions: parseAskUserQuestions(request.input as Record<string, unknown>),
              createdAt: new Date().toISOString(),
            };
            interaction.fingerprint = askUserQuestionFingerprint(interaction.questions);
            const resolved = activeTurn.resolvedInteraction;
            if (resolved?.fingerprint === interaction.fingerprint) {
              for (const response of askUserControlResponses(interaction, resolved.answers)) {
                child.stdin?.write(`${JSON.stringify(response)}\n`);
              }
              logMsg(actionId, type, 'answered late duplicate AskUserQuestion control request', {
                taskId,
                chatId,
                requestId,
                toolUseId,
              });
              return;
            }
            const pending = activeTurn.pendingInteraction;
            if (pending) {
              const outcome = coalesceClaudePendingInteraction(pending, interaction);
              if (outcome === 'duplicate') {
                persistPendingInteraction(path.join(tasksRoot(), taskId), pending);
                logMsg(actionId, type, 'collapsed duplicate AskUserQuestion control request', {
                  taskId,
                  chatId,
                  requestId,
                  toolUseId,
                  canonicalRequestId: pending.requestId,
                  aliasCount: pending.aliases?.length ?? 0,
                });
                return;
              }
              throw new Error(outcome === 'overflow'
                ? 'AskUserQuestion: too many duplicate interaction requests'
                : 'AskUserQuestion: a different interaction is already pending');
            }
            activeTurn.pendingInteraction = interaction;
            persistPendingInteraction(path.join(tasksRoot(), taskId), interaction);
            void report('interaction-request', { interaction });
            return;
          } catch (err) {
            const requestId = String(record.request_id ?? '').trim();
            child.stdin?.write(`${JSON.stringify({
              type: 'control_response',
              response: {
                subtype: 'error',
                request_id: requestId,
                error: err instanceof Error ? err.message : String(err),
              },
            })}\n`);
            return;
          }
        }
        if (request?.subtype === 'can_use_tool') {
          const requestId = String(record.request_id ?? '').trim();
          const toolName = String(request.tool_name ?? '').trim();
          const toolUseId = String(request.tool_use_id ?? '').trim();
          if (!requestId) {
            child.stdin?.write(`${JSON.stringify({
              type: 'control_response',
              response: {
                subtype: 'error',
                request_id: requestId,
                error: 'Claude tool permission control request is missing request_id',
              },
            })}\n`);
            return;
          }
          child.stdin?.write(`${JSON.stringify(unattendedToolControlResponse(
            requestId,
            toolName,
            toolUseId,
            request.input,
          ))}\n`);
          return;
        }
        finalAnswer = claudeFinalAnswer(record) ?? finalAnswer;
        if (record.type === 'system' && record.subtype === 'init' && Array.isArray(record.slash_commands)) {
          claudeRuntimeCommands.set(
            fs.realpathSync(cwd),
            record.slash_commands.filter((item): item is string => typeof item === 'string' && /^[A-Za-z0-9:_-]+$/.test(item)),
          );
        }
      }
      queueEvent(event);
      if (shouldMarkClaudeResponseReady(
        event,
        Boolean(activeTurn.pendingInteraction),
        Boolean(activeTurn.responseReady),
      )) {
        activeTurn.responseReady = true;
        void flushEventBatch();
        void report('response-ready', {
          backgroundTasks: listClaudeBackgroundTasks(backgroundTaskState),
        });
      }
      if (shouldCloseClaudeInput(
        event,
        backgroundTaskState.activeTaskIds,
        Boolean(activeTurn.pendingInteraction),
      )) {
        if (activeTurn.steering) activeTurn.steering.result(typeof (event as Record<string, unknown>).user_message_uuid === 'string' ? (event as Record<string, unknown>).user_message_uuid as string : undefined);
        else child.stdin?.end();
      }
    };

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      buf += chunk;
      flushLines(false);
    });

    let stderrTail = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-4096);
      void report('progress', { stream: 'stderr', text: chunk });
    });

    child.on('error', (err) => {
      const error = err instanceof Error ? err.message : String(err);
      logMsg(actionId, type, 'claude process error', { taskId, chatId, error }, 'error');
      void report('chat-failed', { ok: false, error, stderr: tail(stderrTail), sessionExists: nativeSessionExists() });
    });

    child.on('close', (code) => {
      activeTurn.steering?.dispose();
      removeSubagentMcpConfig(subagentMcpConfig);
      void (async () => {
        if (activeClaudeTurns.get(chatId) === activeTurn) activeClaudeTurns.delete(chatId);
        clearPendingInteraction(path.join(tasksRoot(), taskId), chatId);
        flushLines(true);
        await flushEventBatch();
        if (activeTurn.failureReason) {
          logMsg(actionId, type, 'chat turn failed after AskUserQuestion error', {
            taskId,
            chatId,
            sessionId,
            error: activeTurn.failureReason,
          }, 'error');
          void report('chat-failed', {
            ok: false,
            code,
            error: activeTurn.failureReason,
            sessionExists: nativeSessionExists(),
          });
        } else if (activeTurn.interrupted) {
          logMsg(actionId, type, 'chat turn interrupted', { taskId, chatId, sessionId });
          void report('chat-failed', {
            ok: false,
            code,
            interrupted: true,
            error: '当前对话已终止',
            sessionExists: nativeSessionExists(),
          });
        } else if (code === 0) {
          const snapshot = await startClaudeContextRefresh({ actionId, taskId, chatId, sessionId, cwd, providerHome });
          await report('progress', {
            event: { type: 'weacon_context', context_window: snapshot?.context_window ?? null },
          });
          logMsg(actionId, type, 'chat turn done', { taskId, chatId, sessionId });
          void report('chat-done', {
            ok: true,
            code,
            sessionId,
            answer: finalAnswer ?? undefined,
            sessionExists: nativeSessionExists(),
          });
        } else {
          logMsg(actionId, type, 'chat turn failed', { taskId, chatId, code }, 'error');
          void report('chat-failed', {
            ok: false,
            code,
            error: `claude exited with code ${code}`,
            stderr: tail(stderrTail),
            sessionExists: nativeSessionExists(),
          });
        }
      })();
    });
  })().catch(async (error) => {
    if (activeClaudeTurns.get(chatId) === activeTurn) activeClaudeTurns.delete(chatId);
    logMsg(actionId, type, 'claude setup failed', { chatId, error: String(error) }, 'error');
    if (!temporaryChatIsActive()) return;
    let sessionExists = false;
    try {
      const home = temporaryProviderHome(taskId, 'claude') ?? claudeHomeForSession(taskId, sessionId);
      sessionExists = Boolean(locateClaudeSessionFile(sessionId, home));
    } catch { /* No native session has been proven. */ }
    try { await activeTurn.report?.('chat-failed', { ok: false, error: String(error), sessionExists }); }
    catch (reportError) { logMsg(actionId, type, 'claude setup failure callback unavailable', { chatId, error: String(reportError) }, 'error'); }
  });

  return { ok: true, type, result: { started: true, chatId, sessionId } };
}

// ── task-chat-send-codex ──────────────────────────────────────────────────────

interface CodexMention {
  kind: 'file' | 'skill' | 'chat';
  path?: string;
  name?: string;
}

export function codexTurnPreferences(
  mode: unknown,
  settings: Record<string, unknown>,
  thread: Record<string, unknown>,
) {
  const model = typeof settings.model === 'string' && settings.model
    ? settings.model
    : String(thread.model ?? '');
  const effort = typeof settings.effort === 'string'
    ? settings.effort
    : settings.model ? '' : typeof thread.reasoningEffort === 'string' ? thread.reasoningEffort : '';
  return {
    ...(model ? { model } : {}),
    ...(effort ? { effort } : settings.model || typeof settings.effort === 'string' ? { effort: null } : {}),
    collaborationMode: {
      mode: mode === 'plan' ? 'plan' : 'default',
      settings: {
        model,
        reasoning_effort: effort || null,
        developer_instructions: null,
      },
    },
  };
}

function resolveCodexCwd(taskId: string, cwdRepo: string, cwdPath = '.'): string {
  return resolveTaskCwd('task-chat-send-codex', taskId, cwdRepo, cwdPath);
}

function simplifyCodexModels(value: unknown): unknown[] {
  const response = (value ?? {}) as Record<string, unknown>;
  const models = Array.isArray(response.data) ? response.data : [];
  return models.map((raw) => {
    const model = (raw ?? {}) as Record<string, unknown>;
    return {
      id: model.id,
      model: model.model,
      displayName: model.displayName,
      description: model.description,
      defaultReasoningEffort: model.defaultReasoningEffort,
      supportedReasoningEfforts: model.supportedReasoningEfforts,
      isDefault: model.isDefault,
      inputModalities: model.inputModalities,
    };
  });
}

function validateFileMentions(cwd: string, mentions: Array<{ kind: string; path?: string }>, provider = 'Codex'): void {
  const cwdReal = fs.realpathSync(cwd);
  for (const mention of mentions) {
    if (mention.kind !== 'file') continue;
    const relativePath = String(mention.path ?? '').replaceAll('\\', '/');
    if (!relativePath || path.posix.isAbsolute(relativePath) || relativePath === '..' || relativePath.startsWith('../')) {
      throw new Error(`Invalid ${provider} file mention: ${relativePath || '(empty)'}`);
    }
    const absolute = fs.realpathSync(path.resolve(cwdReal, ...relativePath.split('/')));
    if (absolute !== cwdReal && !absolute.startsWith(`${cwdReal}${path.sep}`)) {
      throw new Error(`${provider} file mention escapes worktree: ${relativePath}`);
    }
    if (!fs.statSync(absolute).isFile()) throw new Error(`${provider} file mention is not a file: ${relativePath}`);
  }
}

export async function resumeCodexThread(
  appServer: CodexAppServerManager,
  sessionId: string,
  cwd: string,
  fullAccess: boolean,
  config?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const thread = await appServer.request<Record<string, unknown>>('thread/resume', {
    threadId: sessionId,
    cwd,
    ...(config ? { config } : {}),
    approvalPolicy: fullAccess ? 'never' : 'on-request',
    sandbox: fullAccess ? 'danger-full-access' : 'workspace-write',
    excludeTurns: true,
  });
  appServer.setThreadFullAccess(sessionId, fullAccess);
  return thread;
}

export async function steerCodexTurn(
  appServer: Pick<CodexAppServerManager, 'activeTurnId' | 'request'>,
  sessionId: string,
  input: Array<Record<string, unknown>>,
  clientUserMessageId?: string,
): Promise<string> {
  const turnId = appServer.activeTurnId(sessionId);
  if (!turnId) throw new Error('task-chat-send-codex: Codex thread has no active turn');
  await appServer.request('turn/steer', {
    threadId: sessionId,
    expectedTurnId: turnId,
    input,
    ...(clientUserMessageId ? { clientUserMessageId } : {}),
  }, 30_000);
  return turnId;
}

async function runCodexAppServerInteraction(
  payload: Record<string, unknown>,
  actionId?: string,
): Promise<ActionResult> {
  const type = 'task-chat-send-codex';
  const operation = String(payload.operation ?? 'turn');
  const modernSteer = operation === 'steer' && Boolean(payload.messageId || payload.expectedRunId);
  const taskId = String(payload.taskId ?? '').trim();
  const chatId = String(payload.chatId ?? '').trim();
  let sessionId = String(payload.sessionId ?? '').trim();
  const cwdRepo = String(payload.cwdRepo ?? '').trim();
  const cwdPath = String(payload.cwdPath ?? '.').trim() || '.';
  const fullAccess = payload.fullAccess !== false;
  if (!taskId) return { ok: false, type, error: `${type}: missing taskId` };
  let cwd: string;
  try {
    cwd = resolveCodexCwd(taskId, cwdRepo, cwdPath);
  } catch (err) {
    if (modernSteer) return rejectSteering(type, payload, err);
    return { ok: false, type, error: err instanceof Error ? err.message : String(err) };
  }
  let codexHome = codexHomeForSession(taskId, sessionId || undefined);
  if (chatId && operation !== 'options') codexHome = personalApiHome(taskId, chatId, codexHome);
  if (payload.codexApi) {
    if (activeCodexAppServerChats.has(chatId) || personalApiPreparing.has(chatId)) return { ok: false, type, error: 'Codex thread already has an active turn' };
    personalApiPreparing.add(chatId);
    try {
      const config = payload.codexApi as Parameters<typeof requestPersonalApiConfig>[2];
      const runtime = await requestPersonalApiConfig(taskId, chatId, config);
      codexHome = preparePersonalApiHome(taskId, chatId, config.binding);
      await codexAppServerForHome(codexHome, taskId, chatId || undefined).configurePersonalApi({ ...runtime, effort: String((payload.settings as Record<string, unknown> | undefined)?.effort ?? '') });
    } catch (error) {
      return { ok: false, type, error: error instanceof Error ? error.message : '个人 API 配置失败' };
    } finally { personalApiPreparing.delete(chatId); }
  } else if (codexHome.includes(`${path.sep}personal-api${path.sep}`) && (operation === 'turn' || operation === 'command' && ['compact', 'review'].includes(String(payload.command)))) {
    return { ok: false, type, error: '个人 API 会话缺少本轮平台授权，禁止回退原来源' };
  }
  const appServer = codexAppServerForHome(codexHome, taskId, chatId || undefined);

  if (operation === 'steer-status') return steerStatus(type, payload);
  if (operation === 'interaction-state') {
    const pending = sessionId ? appServer.pendingUserInput(sessionId) : null;
    const supported = await supportsNativeSteering('codex');
    const currentRunId = codexSteeringReporters.has(`${chatId}:${sessionId}`) ? steeringRunId(appServer.activeTurnId(sessionId)) : null;
    return { ok: true, type, result: { pending, active: Boolean(pending && activeCodexAppServerChats.has(chatId)),
      ...steeringState(currentRunId, pending, ['image', 'file'], supported),
      turnControl: { version: 1, actionId: activeCodexActionIds.get(chatId) ?? null, runId: currentRunId } } };
  }
  if (operation === 'answer-interaction') {
    try {
      const requestId = String(payload.requestId ?? '').trim();
      if (!requestId) throw new Error(`${type}: missing requestId`);
      const interaction = appServer.answerUserInput(requestId, payload.answers);
      return { ok: true, type, result: { requestId, toolUseId: interaction.toolUseId, answers: payload.answers } };
    } catch (err) {
      return { ok: false, type, error: err instanceof Error ? err.message : String(err) };
    }
  }

  if (operation === 'options') {
    try {
      const [models, skills] = await Promise.all([
        appServer.request('model/list', { limit: 100, includeHidden: false }),
        appServer.request('skills/list', { cwds: [cwd] }),
      ]);
      const modelOptions = simplifyCodexModels(models);
      const selection = await readCodexComposerSelection(
        (method, params) => appServer.request<Record<string, unknown>>(method, params, 2_000),
        sessionId, cwd, modelOptions,
      );
      return { ok: true, type, result: { models: modelOptions, ...selection, skills: simplifyComposerSkills(skills, { cwd, providerHome: codexHome }), resourceKinds: ['image'], resourceLimits: { maxCountPerTurn: 4, maxBytesPerResource: 10 * 1024 * 1024, acceptedMimeTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] } } };
    } catch (err) {
      return { ok: false, type, error: err instanceof Error ? err.message : String(err) };
    }
  }

  if (!chatId) return { ok: false, type, error: `${type}: missing chatId` };
  if (operation === 'command') {
    if (!sessionId) return { ok: false, type, error: `${type}: command requires sessionId` };
    const command = String(payload.command ?? '').trim();
    try {
      if (command === 'goal') {
        await resumeCodexThread(appServer, sessionId, cwd, fullAccess);
        const rawArgs = payload.args && typeof payload.args === 'object' ? payload.args as Record<string, unknown> : {};
        const objective = typeof rawArgs.objective === 'string' ? rawArgs.objective.trim() : '';
        const response = objective === 'clear'
          ? await appServer.request('thread/goal/clear', { threadId: sessionId })
          : objective
            ? await appServer.request('thread/goal/set', { threadId: sessionId, objective })
            : await appServer.request('thread/goal/get', { threadId: sessionId });
        return { ok: true, type, result: { command, ...(response as Record<string, unknown>) } };
      }
      if (command === 'stop') {
        const turnId = appServer.activeTurnId(sessionId);
        if ((payload.expectedActionId !== undefined && payload.expectedActionId !== activeCodexActionIds.get(chatId))
          || (payload.expectedRunId !== undefined && payload.expectedRunId !== steeringRunId(turnId))) {
          return { ok: true, type, result: { command, interrupted: false, reason: 'run-changed' } };
        }
        if (!turnId && activeCodexAppServerChats.has(chatId)) {
          pendingCodexStops.add(chatId);
          return { ok: true, type, result: { command, interrupted: true, pending: true } };
        }
        if (!turnId) return { ok: true, type, result: { command, interrupted: false, reason: 'not-active' } };
        await appServer.request('turn/interrupt', { threadId: sessionId, turnId });
        return { ok: true, type, result: { command, interrupted: true, turnId } };
      }
      if (command !== 'compact' && command !== 'review') {
        return { ok: false, type, error: `${type}: unsupported command: ${command}` };
      }
      if (appServer.activeTurnId(sessionId)) {
        return { ok: false, type, error: `${type}: Codex thread already has an active turn` };
      }
      // History can be restored directly from disk after an Agent/app-server
      // restart, but thread-level commands require the new app-server process
      // to load the persisted thread first.
      await resumeCodexThread(appServer, sessionId, cwd, fullAccess);
      void streamCodexAppServerRun({
        actionId,
        type,
        taskId,
        chatId,
        sessionId,
        cwd,
        operation: 'command',
        appServer,
        codexHome,
        start: () => command === 'compact'
          ? appServer.request('thread/compact/start', { threadId: sessionId })
          : appServer.request('review/start', {
              threadId: sessionId,
              target: (payload.args as Record<string, unknown> | undefined)?.target ?? { type: 'uncommittedChanges' },
              delivery: (payload.args as Record<string, unknown> | undefined)?.delivery ?? 'inline',
            }),
        startedPayload: { command },
      });
      return { ok: true, type, result: { started: true, operation: 'command', command, chatId, sessionId } };
    } catch (err) {
      return { ok: false, type, error: err instanceof Error ? err.message : String(err) };
    }
  }

  if (operation !== 'turn' && operation !== 'steer') return { ok: false, type, error: `${type}: unsupported operation: ${operation}` };
  const text = String(payload.text ?? '');
  const requirementSystemPrompt = String(payload.requirementSystemPrompt ?? '').trim();
  let images;
  try {
    images = resolveChatResources(chatId, payload.resources);
  } catch (err) {
    if (modernSteer) return rejectSteering(type, payload, err);
    return { ok: false, type, error: `${type}: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!text.trim() && images.length === 0) return modernSteer ? rejectSteering(type, payload, 'EMPTY_MESSAGE') : { ok: false, type, error: `${type}: empty turn` };
  const rawMentions = Array.isArray(payload.mentions) ? payload.mentions : [];
  const mentions = rawMentions.map((item) => item as CodexMention);
  const settings = payload.settings && typeof payload.settings === 'object' ? payload.settings as Record<string, unknown> : {};

  if (operation === 'steer') {
    const modern = Boolean(payload.messageId || payload.expectedRunId);
    const steeringReporter = codexSteeringReporters.get(`${chatId}:${sessionId}`);
    const nativeTurnId = appServer.activeTurnId(sessionId);
    const send = async () => {
      if (modern) checkSteeringTarget(payload.expectedRunId, steeringReporter ? steeringRunId(nativeTurnId) : null, appServer.pendingUserInput(sessionId));
      if (!sessionId || !nativeTurnId) throw new SteeringRejected('NO_ACTIVE_TURN');
      if (modern && isCodexPlatformCommand(text)) throw new SteeringRejected('UNSUPPORTED_COMMAND');
      let input: Array<Record<string, unknown>>;
      try {
        validateFileMentions(cwd, mentions);
        const skillInputs = await resolveSkillInputs(appServer, cwd, mentions, text);
        let codexText = prependChatSessionMentions(text, rawMentions, { taskId, chatId });
        for (const mention of mentions) {
          if (mention.kind === 'skill' && mention.name) codexText = codexText.replaceAll(`@${mention.name}`, `$${mention.name}`);
        }
        const codexInputText = attachmentPrompt(codexText, images.filter((resource) => resource.descriptor.kind === 'file'));
        input = [
          ...(codexInputText.trim() ? [{ type: 'text', text: codexInputText, text_elements: [] }] : []),
          ...images.filter((resource) => resource.descriptor.kind === 'image').map((image) => ({ type: 'localImage', path: image.absolutePath })),
          ...skillInputs,
        ];
      } catch (error) { throw new SteeringRejected(String(error)); }
      if (appServer.activeTurnId(sessionId) !== nativeTurnId) throw new SteeringRejected('RUN_CHANGED');
      if (modern) checkSteeringTarget(payload.expectedRunId, steeringRunId(nativeTurnId), appServer.pendingUserInput(sessionId));
      await steerCodexTurn(appServer, sessionId, input, String(payload.messageId ?? payload.clientUserMessageId ?? '') || undefined);
      return { nativeTurnId };
    };
    if (modern) return deliverSteering(type, payload, send, (delivery) => { return steeringReporter?.('message-accepted', { ...delivery, text, mentions: payload.mentions, resources: images.map((image) => image.descriptor) }); });
    try { const result = await send(); return { ok: true, type, result: { steered: true, chatId, sessionId, turnId: result.nativeTurnId } }; }
    catch (error) { return { ok: false, type, error: String(error) }; }
  }

  if (activeCodexAppServerChats.has(chatId) || (sessionId && appServer.activeTurnId(sessionId))) {
    return { ok: false, type, error: `${type}: Codex thread already has an active turn` };
  }
  // Reserve synchronously before the async setup starts. A second Platform
  // dispatch can otherwise enter while thread/resume is still in flight.
  activeCodexAppServerChats.add(chatId);
  activeCodexActionIds.set(chatId, actionId);
  admitChatCreationTurn(chatId, actionId);
  activateBotContext(taskId, chatId, 'codex', payload.botContext, actionId, cwd);

  void (async () => {
    let streamOwnsReservation = false;
    let subagentRuntime: Awaited<ReturnType<typeof prepareSubagentThread>> | undefined;
    try {
      // Restart this Chat's idle process for a fresh turn credential.
      if (botContextSkillPrompt(taskId, chatId) || chatCreationTurnConfigured()) await appServer.shutdown();
      const systemPrompt = !sessionId ? await chatTurnSystemPrompt({ taskId, chatId, provider: 'codex',
        resume: false, requirementSystemPrompt, turnContext: payload.turnContext }) : undefined;
      subagentRuntime = await prepareSubagentThread(appServer, sessionId, taskId, chatId, 'codex', payload.subagentEnabled === true, payload);
      let threadSettings: Record<string, unknown>;
      let sidePromptFallback: string | undefined;
      if (sessionId) {
        threadSettings = await resumeCodexThread(appServer, sessionId, cwd, fullAccess, subagentRuntime.config);
        sidePromptFallback = await injectTurnContext(appServer, sessionId, payload.turnContext, botContextSkillPrompt(taskId, chatId), sideChatSystemPrompt(taskId, chatId, 'codex'));
      } else {
        threadSettings = await appServer.request<Record<string, unknown>>('thread/start', {
          cwd,
          approvalPolicy: fullAccess ? 'never' : 'on-request',
          sandbox: fullAccess ? 'danger-full-access' : 'workspace-write',
          serviceName: 'weacon',
          developerInstructions: systemPrompt,
          config: subagentRuntime.config,
        });
        const thread = (threadSettings.thread ?? {}) as Record<string, unknown>;
        sessionId = String(thread.id ?? '');
        if (!sessionId) throw new Error('Codex app-server did not return a thread id');
        appServer.setThreadFullAccess(sessionId, fullAccess);
      }
      const nativeGoal = text.match(/^\s*\/goal(?:\s+([\s\S]*))?\s*$/);
      if (nativeGoal) {
        const objective = (nativeGoal[1] ?? '').trim();
        if (objective === 'clear') {
          await appServer.request('thread/goal/clear', { threadId: sessionId });
        } else if (objective) {
          await appServer.request('thread/goal/set', { threadId: sessionId, objective });
        }
      }
      validateFileMentions(cwd, mentions);
      const skillInputs = await resolveSkillInputs(appServer, cwd, mentions, text);
      let codexText = prependChatSessionMentions(text, rawMentions, { taskId, chatId });
      for (const mention of mentions) {
        if (mention.kind === 'skill' && mention.name) {
          codexText = codexText.replaceAll(`@${mention.name}`, `$${mention.name}`);
        }
      }
      const codexInputText = prependSideChatFallback(attachmentPrompt(codexText, images.filter((resource) => resource.descriptor.kind === 'file')), sidePromptFallback);
      const input = [
        ...(codexInputText.trim() ? [{ type: 'text', text: codexInputText, text_elements: [] }] : []),
        ...images.filter((resource) => resource.descriptor.kind === 'image').map((image) => ({ type: 'localImage', path: image.absolutePath })),
        ...skillInputs,
      ];
      const turnParams: Record<string, unknown> = {
        threadId: sessionId,
        input,
        ...(chatMessageId(payload) ? { clientUserMessageId: chatMessageId(payload) } : {}),
        cwd,
        approvalPolicy: fullAccess ? 'never' : 'on-request',
        sandboxPolicy: fullAccess ? { type: 'dangerFullAccess' } : { type: 'workspaceWrite' },
        ...codexTurnPreferences(settings.collaborationMode, settings, threadSettings),
      };
      streamOwnsReservation = true;
      await streamCodexAppServerRun({
        actionId,
        type,
        taskId,
        chatId,
        sessionId,
        cwd,
        operation: 'turn',
        appServer,
        codexHome,
        start: () => appServer.request('turn/start', turnParams, 120_000),
        startedPayload: { text: codexText, messageId: chatMessageId(payload), subagentFullAccess: fullAccess, mentions, resources: images.map((image) => image.descriptor) },
      });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      logMsg(actionId, type, 'codex app-server turn failed', { taskId, chatId, sessionId, error }, 'error');
      const weaconUrl = process.env.WEACON_URL;
      if (weaconUrl) {
        await sendCallback(weaconUrl, {
          actionId,
          actionType: type,
          stage: 'chat-failed',
          payload: { chatId, taskId, sessionId: sessionId || undefined, seq: 0, operation: 'turn', ok: false, error },
        });
      }
    } finally {
      subagentRuntime?.dispose();
      if (!streamOwnsReservation) {
        pendingCodexStops.delete(chatId);
        activeCodexAppServerChats.delete(chatId);
        activeCodexActionIds.delete(chatId);
      }
    }
  })();
  return { ok: true, type, result: { started: true, operation: 'turn', chatId, sessionId: sessionId || undefined } };
}

export function createStartedGatedReporter(
  send: (stage: string, extra: Record<string, unknown>) => Promise<boolean>,
): {
  report: (stage: string, extra: Record<string, unknown>) => Promise<boolean>;
  accept: (startedPayload: Record<string, unknown>) => Promise<void>;
} {
  const pending: Array<{ stage: string; extra: Record<string, unknown> }> = [];
  let accepted = false;
  return {
    report(stage, extra) {
      if (accepted) return send(stage, extra);
      pending.push({ stage, extra });
      return Promise.resolve(false);
    },
    async accept(startedPayload) {
      if (accepted) return;
      await send('started', startedPayload);
      // Keep the gate closed while flushing. Notifications arriving during an
      // awaited callback append to pending and are drained in the same order.
      while (pending.length > 0) {
        const next = pending.shift();
        if (next) await send(next.stage, next.extra);
      }
      accepted = true;
    },
  };
}

export async function streamCodexAppServerRun(args: {
  actionId?: string;
  type: string;
  taskId: string;
  chatId: string;
  sessionId: string;
  cwd: string;
  operation: 'turn' | 'command';
  appServer: CodexAppServerManager;
  codexHome: string;
  start: () => Promise<unknown>;
  startedPayload: Record<string, unknown>;
}): Promise<void> {
  activeCodexAppServerChats.add(args.chatId);
  activeCodexActionIds.set(args.chatId, args.actionId);
  const weaconUrl = process.env.WEACON_URL;
  let seq = 0;
  let completed = false;
  let finalAnswer: string | null = null;
  const childThreadIds = readCodexChildThreadIds(args.sessionId, args.codexHome);
  let unsubscribe = () => {};
  const sendReport = (stage: string, extra: Record<string, unknown>) => {
    if (!weaconUrl) return Promise.resolve(false);
    return sendCallback(weaconUrl, {
      actionId: args.actionId,
      actionType: args.type,
      stage,
      payload: {
        chatId: args.chatId,
        taskId: args.taskId,
        sessionId: args.sessionId,
        seq: seq++,
        operation: args.operation,
        protocol: 'codex-app-server-v2',
        ...extra,
      },
    });
  };
  const startedGate = createStartedGatedReporter(sendReport);
  const report = startedGate.report;
  if (args.operation === 'turn') codexSteeringReporters.set(`${args.chatId}:${args.sessionId}`, report);
  const done = new Promise<void>((resolve) => {
    unsubscribe = args.appServer.subscribe((event) => {
      const eventThreadId = typeof event.params.threadId === 'string' ? event.params.threadId : '';
      const item = event.params.item as Record<string, unknown> | undefined;
      trackCodexChildren(args.sessionId, childThreadIds, event);
      if ((eventThreadId === args.sessionId || childThreadIds.has(eventThreadId))
        && ['collabToolCall', 'collabAgentToolCall'].includes(String(item?.type))) {
        // The encrypted collaboration arguments in the parent rollout do not
        // retain a usable child-thread link. Keep the richer live notification
        // so history can rebuild the execution tree after a refresh.
        if (eventThreadId === args.sessionId) appendCodexSubagentHistoryEvent(args.sessionId, args.codexHome, event);
      }
      const isParentThread = eventThreadId === args.sessionId;
      if (!isParentThread && !childThreadIds.has(eventThreadId)) return;
      if (!isParentThread) {
        if (['turn/started', 'turn/completed', 'item/started', 'item/completed', 'warning', 'configWarning'].includes(event.method)) {
          appendCodexSubagentHistoryEvent(args.sessionId, args.codexHome, event);
          void report('progress', { event });
        }
        return;
      }
      if (event.method === 'app-server/exited') {
        completed = true;
        unsubscribe();
        const requestIds = Array.isArray(event.params.pendingRequestIds)
          ? event.params.pendingRequestIds.filter((value): value is string => typeof value === 'string')
          : [];
        for (const requestId of requestIds) void report('interaction-cleared', { requestId });
        const error = typeof event.params.error === 'string' ? event.params.error : 'Codex app-server exited';
        void report('chat-failed', { ok: false, error }).finally(resolve);
        return;
      }
      if (event.method === 'item/tool/requestUserInput') {
        void report('interaction-request', { interaction: event.params.interaction });
        return;
      }
      if (event.method === 'item/tool/userInputResolved') {
        void report('interaction-resolved', {
          requestId: event.params.requestId,
          answers: event.params.answers,
        });
        return;
      }
      if (event.method === 'item/tool/userInputCleared') {
        void report('interaction-cleared', { requestId: event.params.requestId });
        return;
      }
      finalAnswer = codexFinalAnswer(event) ?? finalAnswer;
      if (event.method === 'turn/started' && pendingCodexStops.has(args.chatId)) {
        const turnId = args.appServer.activeTurnId(args.sessionId);
        if (turnId) {
          pendingCodexStops.delete(args.chatId);
          void interruptAppServerTurnBestEffort(args.appServer, args.sessionId, turnId, 'Codex');
        }
      }
      const forward = event.method === 'turn/started'
        || event.method === 'turn/completed'
        || event.method === 'turn/plan/updated'
        || event.method === 'thread/tokenUsage/updated'
        || event.method === 'thread/compacted'
        || event.method === 'item/started'
        || event.method === 'item/completed'
        || event.method === 'warning'
        || event.method === 'configWarning';
      if (forward) {
        const displayEvent = item?.type === 'userMessage'
          ? { ...event, params: { ...event.params, item: { ...item, content: withCodexImageHashes(item.content) } } }
          : event;
        void report('progress', { event: displayEvent, ...(item?.type === 'userMessage' && nativeClientMessageId(item) ? { messageId: nativeClientMessageId(item) } : {}) });
      }
      if (event.method !== 'turn/completed') return;
      completed = true;
      unsubscribe();
      const turn = (event.params.turn ?? {}) as Record<string, unknown>;
      const interrupted = turn.status === 'interrupted';
      const ok = turn.status !== 'failed' && !interrupted;
      void report(ok ? 'chat-done' : 'chat-failed', {
        ok,
        status: turn.status,
        answer: ok ? finalAnswer ?? undefined : undefined,
        interrupted: interrupted || undefined,
        error: ok ? undefined : interrupted ? '当前对话已终止' : turn.error,
      }).finally(resolve);
    });
  });
  try {
    await args.start();
    await startedGate.accept({ cwd: args.cwd, ...args.startedPayload });
    if (pendingCodexStops.has(args.chatId)) {
      const turnId = args.appServer.activeTurnId(args.sessionId);
      if (turnId) {
        pendingCodexStops.delete(args.chatId);
        await args.appServer.request('turn/interrupt', { threadId: args.sessionId, turnId });
      }
    }
    await done;
  } catch (err) {
    unsubscribe();
    if (completed) return;
    const error = err instanceof Error ? err.message : String(err);
    await sendReport('chat-failed', { ok: false, error });
  } finally {
    pendingCodexStops.delete(args.chatId);
    codexSteeringReporters.delete(`${args.chatId}:${args.sessionId}`);
    activeCodexAppServerChats.delete(args.chatId);
    activeCodexActionIds.delete(args.chatId);
  }
}

/** App-server interaction path; old agents/CLIs can still use the exec fallback. */
export async function taskChatSendCodex(payload: Record<string, unknown>, actionId?: string): Promise<ActionResult> {
  if (payload.operation === 'steer-status') return steerStatus('task-chat-send-codex', payload);
  if (String(payload.operation ?? 'turn') === 'history') {
    const taskId = String(payload.taskId ?? '').trim();
    const chatId = String(payload.chatId ?? '').trim();
    const sessionId = String(payload.sessionId ?? '').trim();
    if (!sessionId) return { ok: false, type: 'task-chat-send-codex', error: 'task-chat-send-codex: history requires sessionId' };
    if (!chatId) return { ok: false, type: 'task-chat-send-codex', error: 'task-chat-send-codex: history requires chatId' };
    try {
      const codexHome = codexHomeForSession(taskId, sessionId);
      return { ok: true, type: 'task-chat-send-codex', result: await readNativeSessionHistory({ provider: 'codex', sessionId, home: codexHome, chatId }) };
    } catch (err) {
      return { ok: false, type: 'task-chat-send-codex', error: err instanceof Error ? err.message : String(err) };
    }
  }
  if (String(payload.operation ?? 'turn') === 'turn' && payload.taskAgentRuntime != null) {
    try { materializeTaskAgentRuntime(String(payload.taskId ?? '').trim(), payload.taskAgentRuntime); }
    catch (error) { return { ok: false, type: 'task-chat-send-codex', error: error instanceof Error ? error.message : String(error) }; }
  }
  if (!(await supportsCodexAppServer())) {
    if (payload.codexApi) return { ok: false, type: 'task-chat-send-codex', error: '个人 API 不支持 exec fallback，请升级 Codex 并启用 app-server' };
    const operation = String(payload.operation ?? 'turn');
    if (operation === 'command' && String(payload.command ?? '').trim() === 'stop') {
      const chatId = String(payload.chatId ?? '').trim();
      const sessionId = String(payload.sessionId ?? '').trim();
      const active = activeCodexExecTurns.get(chatId);
      if (!active || (sessionId && active.sessionId && active.sessionId !== sessionId)) {
        return { ok: true, type: 'task-chat-send-codex', result: { command: 'stop', interrupted: false, reason: 'not-active' } };
      }
      if (payload.expectedActionId !== undefined || payload.expectedRunId !== undefined) {
        return { ok: true, type: 'task-chat-send-codex', result: { command: 'stop', interrupted: false, reason: 'unsupported-targeted-stop' } };
      }
      interruptCliTurn(active);
      return { ok: true, type: 'task-chat-send-codex', result: { command: 'stop', interrupted: true } };
    }
    if (operation !== 'turn') {
      return { ok: false, type: 'task-chat-send-codex', error: 'Codex app-server interactions are disabled' };
    }
    return taskChatSendCodexExec(payload, actionId);
  }
  return runCodexAppServerInteraction(payload, actionId);
}

/**
 * Run one Codex turn in a task worktree. Codex mints the thread id itself on the
 * first turn (`thread.started`); that id is copied to callback payload.sessionId
 * so the platform can persist it before a later `codex exec resume` turn.
 */
function taskChatSendCodexExec(payload: Record<string, unknown>, actionId?: string): ActionResult {
  const type = 'task-chat-send-codex';
  const taskId = String(payload.taskId ?? '').trim();
  const chatId = String(payload.chatId ?? '').trim();
  let sessionId = String(payload.sessionId ?? '').trim();
  const text = String(payload.text ?? '');
  const resume = payload.resume === true;
  const requirementSystemPrompt = String(payload.requirementSystemPrompt ?? '').trim();
  const fullAccess = payload.fullAccess !== false;
  const cwdRepo = String(payload.cwdRepo ?? '').trim();
  const cwdPath = String(payload.cwdPath ?? '.').trim() || '.';

  if (isUnsafeName(taskId)) return { ok: false, type, error: `${type}: invalid taskId: ${taskId}` };
  if (!chatId) return { ok: false, type, error: `${type}: missing chatId` };
  let images;
  try {
    images = resolveChatResources(chatId, payload.resources);
  } catch (err) {
    return { ok: false, type, error: `${type}: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!text.trim() && images.length === 0) return { ok: false, type, error: `${type}: empty turn` };
  if (resume && !sessionId) return { ok: false, type, error: `${type}: missing sessionId for resume` };
  if (cwdRepo && isUnsafeName(cwdRepo)) return { ok: false, type, error: `${type}: invalid cwdRepo: ${cwdRepo}` };

  let cwd = '';
  let promptText = text;
  try {
    cwd = resolveCodexCwd(taskId, cwdRepo, cwdPath);
    promptText = prependChatSessionMentions(text, payload.mentions, { taskId, chatId });
  } catch (err) {
    return { ok: false, type, error: err instanceof Error ? err.message : String(err) };
  }
  if (activeCodexExecTurns.has(chatId)) return { ok: false, type, error: `${type}: chat already has an active turn` };
  let subagentContext: ReturnType<typeof createSubagentContext> | null = null;
  try { if (payload.subagentEnabled === true) subagentContext = createSubagentContext(taskId, chatId, 'codex', payload); }
  catch (error) { return { ok: false, type, error: String(error) }; }
  const activeTurn: ActiveCliTurn = { taskId, child: null, interrupted: false, sessionId };
  activeCodexExecTurns.set(chatId, activeTurn);
  admitChatCreationTurn(chatId, actionId);
  activateBotContext(taskId, chatId, 'codex', payload.botContext, actionId, cwd);

  void (async () => {
    const weaconUrl = process.env.WEACON_URL;
    let seq = 0;
    const report = (stage: string, extra: Record<string, unknown>) => {
      if (!weaconUrl) return Promise.resolve(false);
      return sendCallback(weaconUrl, {
        actionId,
        actionType: type,
        stage,
        payload: { chatId, taskId, sessionId: sessionId || undefined, seq: seq++, ...extra },
      });
    };

    await report('started', { cwd, text: promptText, messageId: chatMessageId(payload), subagentFullAccess: fullAccess, mentions: payload.mentions, resources: images.map((image) => image.descriptor) });
    const imageArgs = images.filter((resource) => resource.descriptor.kind === 'image').flatMap((image) => ['--image', image.absolutePath]);
    const promptWithAttachments = attachmentPrompt(promptText, images.filter((resource) => resource.descriptor.kind === 'file'));
    const permissionArgs = fullAccess ? ['--dangerously-bypass-approvals-and-sandbox'] : [];
    const mcpArgs = codexSubagentConfigArgs(subagentContext);
    const args = resume
      ? ['exec', 'resume', '--json', ...permissionArgs, ...imageArgs, sessionId, promptWithAttachments]
      : ['exec', '--json', ...permissionArgs, ...imageArgs, promptWithAttachments];

    args.unshift(...mcpArgs);
    let child;
    try {
      const providerHome = codexHomeForSession(taskId, resume ? sessionId : undefined);
      const systemPrompt = await chatTurnSystemPrompt({ taskId, chatId, provider: 'codex', resume, sessionId, providerHome,
        requirementSystemPrompt, turnContext: resume ? undefined : payload.turnContext });
      if (systemPrompt) args.unshift('-c', `developer_instructions=${JSON.stringify(systemPrompt)}`);
      const env = { ...gitEnv(), ...taskContextEnv(taskId, 'codex', chatId), CODEX_HOME: providerHome };
      assertTemporaryChatActive();
      activeTurn.processGroup = isTemporaryChatScope() && process.platform !== 'win32';
      child = spawn('codex', args, { cwd, env, detached: activeTurn.processGroup, stdio: ['ignore', 'pipe', 'pipe'] });
      activeTurn.child = child;
      journalTemporaryProcess(child, taskId);
      if (activeTurn.interrupted) interruptCliTurn(activeTurn);
    } catch (err) {
      if (activeCodexExecTurns.get(chatId) === activeTurn) activeCodexExecTurns.delete(chatId);
      const error = err instanceof Error ? err.message : String(err);
      subagentContext?.dispose();
      logMsg(actionId, type, 'codex spawn failed', { taskId, chatId, error }, 'error');
      await report('chat-failed', { ok: false, error });
      return;
    }

    let buf = '';
    let finalAnswer: string | null = null;
    const emitLine = (line: string) => {
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(line) as Record<string, unknown>;
      } catch {
        event = { type: 'raw', text: line };
      }
      if (event.type === 'thread.started' && typeof event.thread_id === 'string') {
        sessionId = event.thread_id;
      }
      finalAnswer = codexFinalAnswer(event) ?? finalAnswer;
      void report('progress', { event });
    };
    const flushLines = (final = false) => {
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) emitLine(line);
      }
      if (final && buf.trim()) emitLine(buf.trim());
      if (final) buf = '';
    };

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      buf += chunk;
      flushLines();
    });

    let stderrTail = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-4096);
      void report('progress', { stream: 'stderr', text: chunk });
    });

    let processError = false;
    child.on('error', (err) => {
      processError = true;
      const error = err instanceof Error ? err.message : String(err);
      logMsg(actionId, type, 'codex process error', { taskId, chatId, error }, 'error');
      void report('chat-failed', { ok: false, error, stderr: tail(stderrTail) });
    });
    child.on('close', (code) => {
      subagentContext?.dispose();
      if (activeCodexExecTurns.get(chatId) === activeTurn) activeCodexExecTurns.delete(chatId);
      flushLines(true);
      if (processError) return;
      if (activeTurn.interrupted) {
        logMsg(actionId, type, 'codex chat turn interrupted', { taskId, chatId, sessionId });
        void report('chat-failed', { ok: false, code, interrupted: true, error: '当前对话已终止' });
      } else if (code === 0) {
        logMsg(actionId, type, 'codex chat turn done', { taskId, chatId, sessionId });
        void report('chat-done', { ok: true, code, sessionId, answer: finalAnswer ?? undefined });
      } else {
        const error = `codex exited with code ${code}`;
        logMsg(actionId, type, 'codex chat turn failed', { taskId, chatId, code }, 'error');
        void report('chat-failed', { ok: false, code, error, stderr: tail(stderrTail) });
      }
    });
  })();

  return { ok: true, type, result: { started: true, chatId, sessionId: sessionId || undefined } };
}

// ── task-list ─────────────────────────────────────────────────────────────────

/**
 * List the tasks materialized on this machine: directory names under
 * ~/.weacon/tasks, each with its worktree repo subdirs. Read-only; tolerates a
 * missing tasks dir (returns []). The platform DB is the source of truth for
 * task metadata — this is a reconciliation / fallback view of on-disk state.
 */
export function taskList(): ActionResult {
  const type = 'task-list';
  let tasks: { taskId: string; repos: string[] }[] = [];
  try {
    const root = tasksRoot();
    const ids = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
    tasks = ids.map((taskId) => {
      let repos: string[] = [];
      try {
        repos = readTaskWorktreeRepos(taskId).map((repo) => repo.name);
      } catch {
        repos = [];
      }
      return { taskId, repos };
    });
  } catch {
    tasks = [];
  }
  return { ok: true, type, result: { tasks } };
}
