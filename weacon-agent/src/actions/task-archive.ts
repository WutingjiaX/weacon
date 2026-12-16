import { assertNoDesktopTerminal } from '../desktop/terminal.js';
import { withTerminalTaskLock } from '../terminal-task-lock.js';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { tasksRoot } from '../identity.js';
import { logMsg } from '../logger.js';
import { resolveManagedRepository } from '../repositories/registry.js';
import { readTaskWorktreeManifest, readTaskWorktreeRepos, taskWorktreeRoot, type TaskWorktreeRepo } from '../task-worktree-layout.js';
import type { ActionResult } from './index.js';
import { beginTaskUserReferenceArchive, endTaskUserReferenceArchive, markTaskUserReferenceArchiveDestructive } from './user-session-references.js';

export interface ArchivedWorktreeCommit extends TaskWorktreeRepo {
  commit: string;
}

const execFileAsync = promisify(execFile);
const activeTaskArchives = new Map<string, { signature: string; archive: Promise<ActionResult> }>();
export function isTaskArchiveActive(taskId: string): boolean { return activeTaskArchives.has(taskId); }
const ARCHIVE_COMMITS_FILE = 'archive-worktree-commits.json';

function safeName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !/[\\/\0]/.test(value) && value !== '.' && value !== '..';
}

function repos(value: unknown): TaskWorktreeRepo[] {
  if (!Array.isArray(value)) throw new Error('invalid archive repository list');
  const names = new Set<string>(), targets = new Set<string>();
  return value.map((entry: unknown) => {
    const repo = entry as Partial<TaskWorktreeRepo> | null;
    if (!repo || !safeName(repo.name) || typeof repo.targetPath !== 'string') {
      throw new Error('invalid archive repository entry');
    }
    const targetPath = repo.targetPath.replace(/^\.\//, '').replace(/\/+$/, '');
    if (!targetPath || /[\\\0]/.test(targetPath) || path.posix.isAbsolute(targetPath)
      || targetPath.split('/').some((part) => !part || part === '.' || part === '..')) {
      throw new Error(`invalid archive targetPath: ${repo.name}`);
    }
    if (names.has(repo.name) || targets.has(targetPath)) throw new Error('duplicate archive repository name or targetPath');
    names.add(repo.name); targets.add(targetPath);
    return { name: repo.name, targetPath };
  });
}

function assertSameRepos(actual: TaskWorktreeRepo[], expected: TaskWorktreeRepo[]): void {
  const targets = new Map(expected.map((repo) => [repo.name, repo.targetPath]));
  if (actual.length !== expected.length || actual.some((repo) => targets.get(repo.name) !== repo.targetPath)) {
    throw new Error('archive repository manifest conflicts with expected repositories or commit snapshot');
  }
}

function archiveCommitsPath(taskId: string): string {
  return path.join(tasksRoot(), taskId, ARCHIVE_COMMITS_FILE);
}

function readArchivedWorktreeCommits(taskId: string): ArchivedWorktreeCommit[] | null {
  let content: string;
  try { content = fs.readFileSync(archiveCommitsPath(taskId), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const parsed = JSON.parse(content) as { version?: unknown; commits?: unknown } | null;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.commits)) throw new Error('invalid archive commit snapshot');
  const layout = repos(parsed.commits);
  return layout.map((repo, index) => {
    const commit = (parsed.commits as Array<{ commit?: unknown }>)[index].commit;
    if (typeof commit !== 'string' || !/^[0-9a-f]{40,64}$/i.test(commit)) throw new Error('invalid archive commit snapshot entry');
    return { ...repo, commit };
  });
}

function writeArchivedWorktreeCommits(taskId: string, commits: ArchivedWorktreeCommit[]): void {
  const target = archiveCommitsPath(taskId);
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify({ version: 1, commits }, null, 2)}\n`, { mode: 0o600 });
  try { fs.renameSync(temporary, target); }
  catch (error) { fs.rmSync(temporary, { force: true }); throw error; }
}

async function git(directory: string, args: string[], timeout = 30_000): Promise<string> {
  const { WEACON_AUTH: _bindingCredential, ...safeEnv } = process.env;
  const { stdout } = await execFileAsync('git', ['-C', directory, ...args], {
    timeout, maxBuffer: 4 * 1024 * 1024,
    env: {
      ...safeEnv, HOME: process.env.HOME || os.homedir(),
      GIT_SSH_COMMAND: process.env.WEACON_GIT_SSH_COMMAND ?? 'ssh -o StrictHostKeyChecking=accept-new',
    },
  });
  return stdout;
}

/** Never rediscover directories during cleanup, especially after partial removal. */
function repoDirectory(worktreeRoot: string, repo: TaskWorktreeRepo): string {
  const root = fs.realpathSync(worktreeRoot);
  const directory = fs.realpathSync(path.join(root, ...repo.targetPath.split('/')));
  const relative = path.relative(root, directory);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`repo escapes task worktree: ${repo.name}`);
  }
  return directory;
}

interface Removal { directory: string; source: string }

async function preflightRemoval(worktreeRoot: string, repo: TaskWorktreeRepo): Promise<Removal> {
  const directory = repoDirectory(worktreeRoot, repo);
  const source = resolveManagedRepository(repo.name).path;
  const [top, common, sourceCommon, registered] = await Promise.all([
    git(directory, ['rev-parse', '--show-toplevel']),
    git(directory, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    git(source, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    git(source, ['worktree', 'list', '--porcelain', '-z']),
  ]);
  if (fs.realpathSync(top.trim()) !== directory
    || fs.realpathSync(common.trim()) !== fs.realpathSync(sourceCommon.trim())
    || fs.realpathSync(source) === directory
    || !registered.split('\0').includes(`worktree ${directory}`)) {
    throw new Error(`repository is not the expected managed worktree: ${repo.name}`);
  }
  return { directory, source };
}

async function archiveTaskOnce(taskId: string, expected: TaskWorktreeRepo[] | null, actionId?: string): Promise<ActionResult> {
  const type = 'task-archive';
  try {
    await assertNoDesktopTerminal(taskId);
  } catch (error) {
    return { ok: false, type, error: `${type}: ${String(error)}` };
  }
  try {
    beginTaskUserReferenceArchive(taskId);
    const worktreeRoot = taskWorktreeRoot(taskId);
    const manifest = readTaskWorktreeManifest(taskId);
    const local = manifest === null ? null : repos(manifest);
    if (local !== null && expected !== null) assertSameRepos(local, expected);
    let commits = readArchivedWorktreeCommits(taskId);
    const fromSnapshot = commits !== null;
    if (commits !== null) {
      if (expected !== null) assertSameRepos(commits, expected);
      if (local !== null) assertSameRepos(commits, local);
      if (!fs.existsSync(worktreeRoot)) {
        endTaskUserReferenceArchive(taskId, true);
        return { ok: true, type, result: { commits, alreadyRemoved: true } };
      }
    } else if (!fs.existsSync(worktreeRoot)) {
      throw new Error('worktree is missing before its commit snapshot was recorded');
    }
    // Only old callers without either manifest use the conservative directory fallback.
    const layout = commits ?? local ?? expected ?? repos(readTaskWorktreeRepos(taskId));
    const removals: Removal[] = [];
    const snapshot: ArchivedWorktreeCommit[] = [];
    for (const repo of layout) {
      const candidate = path.join(worktreeRoot, ...repo.targetPath.split('/'));
      // Missing paths are only allowed when retrying an already persisted snapshot.
      if (fromSnapshot && !fs.existsSync(candidate)) {
        // A dangling symlink is not a completed removal.
        try { fs.lstatSync(candidate); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw error;
        }
      }
      removals.push(await preflightRemoval(worktreeRoot, repo));
      if (!fromSnapshot) {
        const commit = (await git(removals[removals.length - 1].directory, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
        if (!/^[0-9a-f]{40,64}$/i.test(commit)) throw new Error(`invalid Git HEAD: ${repo.name}`);
        snapshot.push({ ...repo, commit });
      }
    }
    if (commits === null) {
      commits = snapshot;
      // Persist only after all path, Git identity and HEAD checks have passed.
      writeArchivedWorktreeCommits(taskId, commits);
    }
    markTaskUserReferenceArchiveDestructive(taskId);
    removals.sort((a, b) => b.directory.split(path.sep).length - a.directory.split(path.sep).length);
    for (const { directory, source } of removals) {
      await git(source, ['worktree', 'remove', '--force', directory], 5 * 60_000);
    }
    fs.rmSync(worktreeRoot, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
    endTaskUserReferenceArchive(taskId, true);
    logMsg(actionId, type, 'task worktrees archived', { taskId, commits });
    return { ok: true, type, result: { commits } };
  } catch (error) {
    try { endTaskUserReferenceArchive(taskId, false); }
    catch (recoveryError) {
      return { ok: false, type, error: `${type}: ${String(error)}; reference recovery failed: ${String(recoveryError)}` };
    }
    return { ok: false, type, error: `${type}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export function taskArchive(payload: Record<string, unknown>, actionId?: string): Promise<ActionResult> {
  const taskId = String(payload.taskId ?? '').trim();
  try {
    if (!safeName(taskId)) throw new Error(`invalid taskId: ${taskId}`);
    // Validate before entering the lifecycle; malformed concurrent calls must not
    // receive another request's success or recover its in-progress archive fence.
    const expected = Object.hasOwn(payload, 'expectedRepos') ? repos(payload.expectedRepos) : null;
    const signature = JSON.stringify(expected === null ? null : [...expected].sort((a, b) => a.name.localeCompare(b.name)));
    const existing = activeTaskArchives.get(taskId);
    if (existing) {
      if (existing.signature !== signature) throw new Error('concurrent archive repository lists conflict');
      return existing.archive;
    }
    const archive = withTerminalTaskLock(taskId, () => archiveTaskOnce(taskId, expected, actionId));
    activeTaskArchives.set(taskId, { signature, archive });
    const clear = () => { if (activeTaskArchives.get(taskId)?.archive === archive) activeTaskArchives.delete(taskId); };
    void archive.then(clear, clear);
    return archive;
  } catch (error) {
    return Promise.resolve({ ok: false, type: 'task-archive', error: `task-archive: ${error instanceof Error ? error.message : String(error)}` });
  }
}
