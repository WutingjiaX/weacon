import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { tasksRoot } from './identity.js';

const MANIFEST_NAME = 'worktree-repos.json';
const manifestUpdates = new Map<string, Promise<void>>();

function isManagedContext(root: string, name: string): boolean {
  if (name !== '.weacon-context') return false;
  const directory = path.join(root, name);
  if (!fs.lstatSync(directory).isDirectory() || fs.lstatSync(directory).isSymbolicLink()) return false;
  // Preserve an actual hidden Git repository, even if it uses this reserved name.
  if (fs.existsSync(path.join(directory, '.git'))) return false;
  const sessions = path.join(directory, 'user-sessions');
  return fs.existsSync(sessions) && fs.lstatSync(sessions).isDirectory() && !fs.lstatSync(sessions).isSymbolicLink();
}

export interface TaskWorktreeRepo {
  name: string;
  targetPath: string;
}

function taskDirectory(taskId: string): string {
  return path.join(tasksRoot(), taskId);
}

export function taskWorktreeRoot(taskId: string): string {
  return path.join(taskDirectory(taskId), 'worktree');
}

function manifestPath(taskId: string): string {
  return path.join(taskDirectory(taskId), MANIFEST_NAME);
}

export function writeTaskWorktreeRepos(taskId: string, repos: TaskWorktreeRepo[]): void {
  const target = manifestPath(taskId);
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify({ version: 1, repos }, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.renameSync(temporary, target);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

export async function appendTaskWorktreeRepo(taskId: string, repo: TaskWorktreeRepo): Promise<void> {
  const previous = manifestUpdates.get(taskId) ?? Promise.resolve();
  const update = previous.catch(() => undefined).then(() => {
    const repos = readTaskWorktreeRepos(taskId);
    if (repos.some((item) => item.name === repo.name && item.targetPath === repo.targetPath)) {
      // A legacy task has no manifest. Because task-add-repo materializes the
      // worktree before recording it, the directory fallback can already contain
      // this exact entry; persist that discovered layout instead of failing.
      writeTaskWorktreeRepos(taskId, repos);
      return;
    }
    if (repos.some((item) => item.name === repo.name || item.targetPath === repo.targetPath)) {
      throw new Error(`worktree repo already recorded: ${repo.name}`);
    }
    writeTaskWorktreeRepos(taskId, [...repos, repo]);
  });
  manifestUpdates.set(taskId, update);
  try {
    await update;
  } finally {
    if (manifestUpdates.get(taskId) === update) manifestUpdates.delete(taskId);
  }
}

/** Read only the persisted manifest; null distinguishes legacy tasks from empty tasks. */
export function readTaskWorktreeManifest(taskId: string): TaskWorktreeRepo[] | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath(taskId), 'utf8')) as {
      version?: unknown;
      repos?: unknown;
    } | null;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.repos)) throw new Error('invalid worktree repo manifest');
    return parsed.repos.map((value) => {
      const repo = value as Partial<TaskWorktreeRepo> | null;
      if (!repo || typeof repo.name !== 'string' || !repo.name || typeof repo.targetPath !== 'string' || !repo.targetPath) {
        throw new Error('invalid worktree repo manifest entry');
      }
      return { name: repo.name, targetPath: repo.targetPath };
    });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

export function readTaskWorktreeRepos(taskId: string): TaskWorktreeRepo[] {
  const manifest = readTaskWorktreeManifest(taskId);
  if (manifest !== null) return manifest;
  const root = taskWorktreeRoot(taskId);
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .filter((entry) => !isManagedContext(root, entry.name))
    .map((entry) => ({ name: entry.name, targetPath: entry.name }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

export function taskRepoDirectory(taskId: string, repoName: string): string {
  const repo = readTaskWorktreeRepos(taskId).find((item) => item.name === repoName);
  if (!repo) throw new Error(`worktree not found for repo ${repoName}`);
  const root = fs.realpathSync(taskWorktreeRoot(taskId));
  const directory = fs.realpathSync(path.join(root, ...repo.targetPath.split('/')));
  const relative = path.relative(root, directory);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`repo escapes task worktree: ${repoName}`);
  }
  return directory;
}

/**
 * Normalize chats written during the cwd protocol transition. Those rows can
 * contain both a legacy cwdRepo and a worktree-root cwdPath, which would
 * otherwise apply the repository target path twice.
 */
export function normalizeLegacyChatCwdPath(
  worktreeReal: string,
  baseReal: string,
  cwdRepo: string,
  relativePath: string,
): string {
  if (!cwdRepo) return relativePath;
  const repoPrefix = path.relative(worktreeReal, baseReal).split(path.sep).join('/');
  if (relativePath !== repoPrefix && !relativePath.startsWith(`${repoPrefix}/`)) return relativePath;
  return relativePath.slice(repoPrefix.length).replace(/^\//, '') || '.';
}

export function taskRepoDirectories(taskId: string): Record<string, string> {
  return Object.fromEntries(readTaskWorktreeRepos(taskId).map((repo) => [repo.name, taskRepoDirectory(taskId, repo.name)]));
}
