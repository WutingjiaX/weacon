import fs from 'node:fs';
import { temporaryProviderHome, isTemporaryChatScope } from './temporary-chat.js';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { tasksRoot } from '../identity.js';
import { locateClaudeSessionFile, locateCodexSessionFile, locateTraexSessionFile } from './session-history.js';
import { scopedAgentProviderHome, syncTaskAgentSkillOverlay, taskAgentRuntimeActive } from './task-agent-runtime.js';

const CLAUDE_SHARED_CONFIG = ['.credentials.json', 'settings.json', 'agents', 'commands', 'plugins', 'skills'];
const CODEX_SHARED_CONFIG = ['auth.json', 'config.toml', 'hooks.json', 'plugins', 'skills'];
const TRAEX_SHARED_CONFIG = ['traecli.toml', 'plugins', 'skills', 'model-provider'];
const PI_SHARED_CONFIG = ['auth.json', 'settings.json', 'models.json', 'keybindings.json', 'extensions', 'skills', 'prompts', 'themes'];
const TASK_LOCAL_CONFIG = ['env.json'];
const CLAUDE_GLOBAL_STATE_KEYS = [
  'autoConnectIde',
  'autoInstallIdeExtension',
  'diffTool',
  'externalEditorContext',
  'permissionExplainerEnabled',
  'teammateDefaultModel',
  'mcpServers',
] as const;

function entryExists(file: string): boolean {
  try {
    fs.lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

function assertTaskId(taskId: string): void {
  if (!taskId || taskId.includes('/') || taskId.includes('\\') || taskId === '.' || taskId === '..') {
    throw new Error(`invalid taskId: ${taskId || '(empty)'}`);
  }
}

function backupPath(target: string): string {
  const base = `${target}.task-backup`;
  if (!entryExists(base)) return base;
  for (let index = 1; ; index += 1) {
    const candidate = `${base}.${index}`;
    if (!entryExists(candidate)) return candidate;
  }
}

function backupTaskLocalEntry(target: string): void {
  if (!entryExists(target) || fs.lstatSync(target).isSymbolicLink()) return;
  fs.renameSync(target, backupPath(target));
}

function linkGlobalConfig(targetHome: string, sourceHome: string, names: string[]): void {
  for (const name of names) {
    const source = path.join(sourceHome, name);
    const target = path.join(targetHome, name);
    if (entryExists(target)) {
      if (fs.lstatSync(target).isSymbolicLink()) {
        const linkedSource = path.resolve(path.dirname(target), fs.readlinkSync(target));
        if (linkedSource === path.resolve(source)) continue;
        fs.unlinkSync(target);
      } else {
        backupTaskLocalEntry(target);
      }
    }
    if (!fs.existsSync(source)) continue;
    fs.symlinkSync(source, target, fs.statSync(source).isDirectory() ? 'dir' : 'file');
  }
}

function retireTaskLocalConfig(targetHome: string): void {
  for (const name of TASK_LOCAL_CONFIG) {
    const target = path.join(targetHome, name);
    if (!entryExists(target)) continue;
    if (fs.lstatSync(target).isSymbolicLink()) fs.unlinkSync(target);
    else backupTaskLocalEntry(target);
  }
}

function ensureProviderHome(taskId: string, provider: 'claude' | 'codex' | 'traex' | 'pi'): string {
  assertTaskId(taskId);
  const temporary = temporaryProviderHome(taskId, provider);
  if (temporary) {
    fs.mkdirSync(temporary, { recursive: true, mode: 0o700 });
    return temporary;
  }
  const worktree = path.join(tasksRoot(), taskId, 'worktree');
  if (entryExists(worktree)) {
    const realWorktree = fs.realpathSync(worktree);
    const featureRoot = path.join(os.homedir(), '.weacon', 'feature');
    const relative = path.relative(featureRoot, realWorktree).split(path.sep);
    if (relative.length === 2 && /^\d+$/.test(relative[0]) && relative[1] === 'chat') {
      ensureFeatureProviderSessions(taskId, relative[0]);
    }
  }
  const home = path.join(tasksRoot(), taskId, 'sessions', provider);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const scopedHome = scopedAgentProviderHome(taskId, provider);
  if (!scopedHome) return home;
  fs.mkdirSync(scopedHome, { recursive: true, mode: 0o700 });
  // Keep the native histories discoverable through existing history, fork and deletion paths.
  const sessionPath = { claude: 'projects', codex: 'sessions', traex: 'cli/sessions', pi: 'sessions' }[provider];
  const source = path.join(home, sessionPath);
  const target = path.join(scopedHome, sessionPath);
  fs.mkdirSync(source, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  if (!entryExists(target)) fs.symlinkSync(source, target, 'dir');
  return scopedHome;
}

export function legacyClaudeHome(): string {
  return process.env.WEACON_CLAUDE_CONFIG_DIR
    || process.env.CLAUDE_CONFIG_DIR
    || path.join(os.homedir(), '.claude');
}

function legacyClaudeStateFile(): string {
  const configured = process.env.WEACON_CLAUDE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR;
  return configured
    ? path.join(configured, '.claude.json')
    : path.join(os.homedir(), '.claude.json');
}

export function legacyCodexHome(): string {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

export function legacyTraexHome(): string {
  return process.env.TRAE_HOME || path.join(os.homedir(), '.trae');
}

export function legacyPiHome(): string {
  return process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent');
}

/** Place a hidden feature task's provider state under its requirement root. */
export function ensureFeatureProviderSessions(taskId: string, featureId: string): string {
  assertTaskId(taskId);
  if (!/^\d+$/.test(featureId)) throw new Error(`invalid featureId: ${featureId || '(empty)'}`);
  const taskDir = path.join(tasksRoot(), taskId);
  const legacy = path.join(taskDir, 'sessions');
  const target = path.join(os.homedir(), '.weacon', 'feature', featureId, 'provider-sessions');
  fs.mkdirSync(taskDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  if (entryExists(legacy) && fs.lstatSync(legacy).isSymbolicLink()) {
    const resolved = path.resolve(path.dirname(legacy), fs.readlinkSync(legacy));
    if (resolved === path.resolve(target)) return target;
    throw new Error(`feature sessions link points outside its workspace: ${legacy}`);
  }
  if (entryExists(legacy)) {
    const staging = path.join(path.dirname(target), `.provider-sessions-migration-${taskId}`);
    if (entryExists(staging)) throw new Error(`feature sessions migration staging already exists: ${staging}`);
    fs.renameSync(legacy, staging);
    try {
      fs.mkdirSync(target, { recursive: true, mode: 0o700 });
      fs.cpSync(staging, target, { recursive: true, force: true });
      fs.symlinkSync(target, legacy, 'dir');
    } catch (error) {
      fs.rmSync(legacy, { force: true });
      fs.renameSync(staging, legacy);
      throw error;
    }
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* migrated data remains under feature root */ }
    return target;
  }
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  fs.symlinkSync(target, legacy, 'dir');
  return target;
}

export function taskPiHome(taskId: string): string {
  const home = ensureProviderHome(taskId, 'pi');
  const shared = legacyPiHome();
  linkGlobalConfig(home, shared, taskAgentRuntimeActive(taskId) ? PI_SHARED_CONFIG.filter((name) => name !== 'skills') : PI_SHARED_CONFIG);
  syncTaskAgentSkillOverlay(taskId, home, path.join(shared, 'skills'));
  return home;
}

/** Link Pi's user package stores only after the Pi-specific prewarmer has
 * successfully initialized them. Unlike linkGlobalConfig(), this deliberately
 * checks the source first so an absent global cache can never displace a
 * working task-local cache on every turn. */
export function activatePrewarmedPiDependencies(taskId: string): string {
  const home = taskPiHome(taskId);
  const shared = legacyPiHome();
  if (path.resolve(home) === path.resolve(shared)) return home;
  for (const name of ['npm', 'git']) {
    const source = path.join(shared, name);
    if (!entryExists(source)) continue;
    const target = path.join(home, name);
    if (entryExists(target)) {
      if (fs.lstatSync(target).isSymbolicLink()) {
        const linkedSource = path.resolve(path.dirname(target), fs.readlinkSync(target));
        if (linkedSource === path.resolve(source)) continue;
        fs.unlinkSync(target);
      } else {
        backupTaskLocalEntry(target);
      }
    }
    fs.symlinkSync(source, target, 'dir');
  }
  return home;
}

export function piHomeForSession(taskId: string, _sessionId?: string): string {
  return taskPiHome(taskId);
}

export function taskClaudeHome(taskId: string): string {
  const home = ensureProviderHome(taskId, 'claude');
  const shared = legacyClaudeHome();
  linkGlobalConfig(home, shared, taskAgentRuntimeActive(taskId) ? CLAUDE_SHARED_CONFIG.filter((name) => name !== 'skills') : CLAUDE_SHARED_CONFIG);
  syncTaskAgentSkillOverlay(taskId, home, path.join(shared, 'skills'));
  retireTaskLocalConfig(home);
  if (isTemporaryChatScope() || scopedAgentProviderHome(taskId, 'claude')) {
    const taskState = path.join(tasksRoot(), taskId, 'sessions', 'claude', '.claude.json');
    initializeClaudeStateAt(home, fs.existsSync(taskState) ? taskState : legacyClaudeStateFile());
  }
  return home;
}

/** Seed a new task with safe user defaults; Claude owns the file afterwards. */
export function initializeTaskClaudeState(taskId: string): string {
  return initializeClaudeStateAt(taskClaudeHome(taskId), legacyClaudeStateFile());
}

function initializeClaudeStateAt(home: string, source: string): string {
  const target = path.join(home, '.claude.json');
  if (entryExists(target)) return target;

  let globalState: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(source, 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      globalState = parsed as Record<string, unknown>;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(
        `cannot initialize task Claude state from ${source}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const seeded: Record<string, unknown> = {};
  for (const key of CLAUDE_GLOBAL_STATE_KEYS) {
    if (Object.hasOwn(globalState, key)) seeded[key] = globalState[key];
  }
  const temporary = `${target}.weacon-${process.pid}-${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(seeded, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporary, target);
  } finally {
    try { fs.rmSync(temporary, { force: true }); } catch { /* best effort */ }
  }
  return target;
}

/**
 * The directory Claude actually keys workspace trust by: the enclosing git
 * repository's main worktree root, not the raw cwd. For a linked git worktree
 * that root is the *main* repo (the parent of `--git-common-dir`), so a task's
 * ephemeral worktree cwd never matches unless we trust that root too. Returns
 * null when cwd is not inside a git repo (then only the cwd is trusted).
 */
export function claudeGitTrustRoot(cwd: string): string | null {
  try {
    const commonDir = execFileSync('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!commonDir) return null;
    // `--git-common-dir` may be relative to cwd; resolve then drop the `.git`.
    return path.dirname(path.resolve(cwd, commonDir));
  } catch {
    return null; // not a git repo, or git unavailable
  }
}

/**
 * Mark workspace paths as trusted in the task-local Claude state so that
 * project-level `.claude/settings.json` permission entries are honored instead
 * of being dropped with a "workspace has not been trusted" warning.
 *
 * Claude keys trust by the enclosing git repo's main worktree root (falling back
 * to cwd for non-git dirs). Because every task uses its own `.claude.json` seeded
 * without any `projects` entries, that key is unseen and checked-in project
 * settings get ignored. We trust both the cwd and the git repo root so the match
 * holds regardless of which Claude picks. Only task-local homes are touched — a
 * resumed session that resolves back to the shared/global home is skipped so we
 * never silently trust workspaces on the user's behalf there.
 *
 * Concurrency: chats of the same task share one `.claude.json`. This does a
 * read-modify-rename, so a concurrent turn's runtime stats could be clobbered —
 * but only on the first spawn for a key (already-trusted short-circuits), and
 * only same-instant stat increments are lost, which Claude rewrites anyway.
 */
export function trustClaudeWorkspace(providerHome: string, cwd: string): void {
  if (path.resolve(providerHome) === path.resolve(legacyClaudeHome())) return;
  if (!cwd || !path.isAbsolute(cwd)) return;

  const keys = new Set<string>([cwd]);
  const repoRoot = claudeGitTrustRoot(cwd);
  if (repoRoot && path.isAbsolute(repoRoot)) keys.add(repoRoot);

  const target = path.join(providerHome, '.claude.json');
  let state: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      state = parsed as Record<string, unknown>;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return;
  }

  const projects = (state.projects && typeof state.projects === 'object' && !Array.isArray(state.projects))
    ? state.projects as Record<string, Record<string, unknown>>
    : {};
  let changed = false;
  for (const key of keys) {
    const existing = (projects[key] && typeof projects[key] === 'object' && !Array.isArray(projects[key]))
      ? projects[key]
      : {};
    if (existing.hasTrustDialogAccepted === true) continue; // already trusted
    projects[key] = {
      ...existing,
      hasTrustDialogAccepted: true,
      projectOnboardingSeenCount: Math.max(1, Number(existing.projectOnboardingSeenCount) || 0),
    };
    changed = true;
  }
  if (!changed) return; // idempotent: every key already trusted
  state.projects = projects;

  const temporary = `${target}.weacon-${process.pid}-${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporary, target);
  } catch {
    // Best effort: a failed trust write just falls back to the prior warning.
  } finally {
    try { fs.rmSync(temporary, { force: true }); } catch { /* best effort */ }
  }
}

/** Weacon-owned per-chat settings, kept alongside the task-local Claude home. */
export function claudeChatSettingsFile(taskId: string, chatId: string): string {
  assertTaskId(taskId);
  if (!chatId || chatId.includes('/') || chatId.includes('\\') || chatId === '.' || chatId === '..') {
    throw new Error(`invalid chatId: ${chatId || '(empty)'}`);
  }
  return path.join(taskClaudeHome(taskId), 'chats', `${chatId}.json`);
}

export function taskCodexHome(taskId: string): string {
  const home = ensureProviderHome(taskId, 'codex');
  const shared = legacyCodexHome();
  linkGlobalConfig(home, shared, taskAgentRuntimeActive(taskId) ? CODEX_SHARED_CONFIG.filter((name) => name !== 'skills') : CODEX_SHARED_CONFIG);
  syncTaskAgentSkillOverlay(taskId, home, path.join(shared, 'skills'));
  retireTaskLocalConfig(home);
  return home;
}

export function taskTraexHome(taskId: string): string {
  const home = ensureProviderHome(taskId, 'traex');
  const shared = legacyTraexHome();
  linkGlobalConfig(home, shared, taskAgentRuntimeActive(taskId) ? TRAEX_SHARED_CONFIG.filter((name) => name !== 'skills') : TRAEX_SHARED_CONFIG);
  syncTaskAgentSkillOverlay(taskId, home, path.join(shared, 'skills'));
  const cliHome = path.join(home, 'cli');
  fs.mkdirSync(cliHome, { recursive: true, mode: 0o700 });
  linkGlobalConfig(cliHome, path.join(shared, 'cli'), ['auth.json']);
  retireTaskLocalConfig(home);
  return home;
}

/** New sessions use task-local storage; existing global sessions stay resumable. */
export function claudeHomeForSession(taskId: string, sessionId?: string): string {
  const local = taskClaudeHome(taskId);
  if (!isTemporaryChatScope() && sessionId && !locateClaudeSessionFile(sessionId, local) && locateClaudeSessionFile(sessionId, legacyClaudeHome())) {
    return legacyClaudeHome();
  }
  return local;
}

/** New threads use task-local storage; existing global rollouts stay resumable. */
export function codexHomeForSession(taskId: string, sessionId?: string): string {
  const local = taskCodexHome(taskId);
  if (!isTemporaryChatScope() && sessionId && !locateCodexSessionFile(sessionId, local) && locateCodexSessionFile(sessionId, legacyCodexHome())) {
    return legacyCodexHome();
  }
  return local;
}

export function traexHomeForSession(taskId: string, sessionId?: string): string {
  const local = taskTraexHome(taskId);
  if (!isTemporaryChatScope() && sessionId && !locateTraexSessionFile(sessionId, local) && locateTraexSessionFile(sessionId, legacyTraexHome())) {
    return legacyTraexHome();
  }
  return local;
}
