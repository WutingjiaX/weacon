import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { readTaskWorktreeManifest, taskWorktreeRoot } from '../task-worktree-layout.js';
import type { ActionResult } from './index.js';
import { GitCommandQueueBusyError, GitCommandScheduler } from './git-command-scheduler.js';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 15_000;
const GIT_FETCH_TIMEOUT_MS = 5_000;
const DIFF_LIMIT = 1024 * 1024;
const STATUS_LIMIT = 1024 * 1024;
const MAX_BACKGROUND_FETCH_STATES = 256;
const backgroundFetches = new Map<string, { inFlight: boolean; lastResult: boolean | null; lastAccessedAt: number }>();
const gitRootChecks = new Map<string, Promise<string>>();
const commands = new GitCommandScheduler();

interface ChangedFile {
  path: string;
  status: string;
  additions: number | null;
  deletions: number | null;
}

function pruneBackgroundFetchStates() {
  if (backgroundFetches.size <= MAX_BACKGROUND_FETCH_STATES) return;
  const removable = [...backgroundFetches.entries()]
    .filter(([, state]) => !state.inFlight)
    .sort((left, right) => left[1].lastAccessedAt - right[1].lastAccessedAt);
  for (const [directory] of removable) {
    if (backgroundFetches.size <= MAX_BACKGROUND_FETCH_STATES) break;
    backgroundFetches.delete(directory);
  }
}

function safeSegment(value: unknown, label: string): string {
  const result = String(value ?? '').trim();
  if (!result || result === '.' || result === '..' || result.includes('/') || result.includes('\\') || result.includes('\0')) {
    throw new Error(`task-git: invalid ${label}`);
  }
  return result;
}

function safeFilePath(value: unknown): string {
  const raw = String(value ?? '').trim().replaceAll('\\', '/');
  if (!raw || raw.startsWith('/') || raw.includes('\0')) throw new Error('task-git: invalid file path');
  const normalized = path.posix.normalize(raw).replace(/^\.\//, '');
  if (normalized === '..' || normalized.startsWith('../')) throw new Error('task-git: file path escapes repo');
  return normalized;
}

class GitWorkspaceError extends Error {}

function isMissingPath(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

function gitWorkspace(taskId: string): (name: string) => string {
  let manifest: ReturnType<typeof readTaskWorktreeManifest>;
  try {
    manifest = readTaskWorktreeManifest(taskId);
  } catch {
    throw new GitWorkspaceError('无法读取任务仓库清单');
  }
  const worktree = taskWorktreeRoot(taskId);
  return (name) => {
    // Only legacy Tasks without a manifest use the repo name as the path.
    const target = manifest === null ? name : manifest.find((repo) => repo.name === name)?.targetPath;
    if (!target) throw new GitWorkspaceError('仓库未登记在本机任务清单');
    if (path.isAbsolute(target) || target.includes('\\') || target.includes('\0') || target.split('/').includes('..')) {
      throw new GitWorkspaceError('仓库登记路径无效');
    }

    try {
      const root = fs.realpathSync(worktree);
      const directory = fs.realpathSync(path.join(root, target));
      const relative = path.relative(root, directory);
      if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new GitWorkspaceError('仓库目录超出任务工作区');
      }
      // Require the directory's own Git metadata so Git cannot discover a
      // parent repository when a nested checkout was removed or replaced.
      if (!fs.statSync(directory).isDirectory()) throw new GitWorkspaceError('仓库路径不是 Git 工作目录');
      const metadata = fs.statSync(path.join(directory, '.git'), { throwIfNoEntry: false });
      if (!metadata || (!metadata.isFile() && !metadata.isDirectory())) {
        throw new GitWorkspaceError('仓库路径不是 Git 工作目录');
      }
      return directory;
    } catch (error) {
      if (error instanceof GitWorkspaceError) throw error;
      throw new GitWorkspaceError(isMissingPath(error) ? '仓库目录不存在' : '无法访问仓库目录');
    }
  };
}

function verifyGitRoot(directory: string): Promise<string> {
  const pending = gitRootChecks.get(directory);
  if (pending) return pending;
  const verified = git(directory, ['rev-parse', '--show-toplevel'])
    .then((output) => fs.promises.realpath(output.replace(/\r?\n$/, '')).catch(() => null), (error: unknown) => {
      if (error instanceof Error && 'code' in error && typeof error.code === 'number') return null;
      throw error;
    })
    .then((topLevel) => {
      if (topLevel !== directory) throw new GitWorkspaceError('仓库路径不是有效的 Git 工作目录');
      return directory;
    })
    .finally(() => {
      gitRootChecks.delete(directory);
    });
  gitRootChecks.set(directory, verified);
  return verified;
}

async function queryRepositories<T>(
  names: string[],
  query: (name: string) => T | Promise<T>,
) {
  const results = await Promise.all(names.map(async (name) => {
    try {
      return { ok: true as const, repository: await query(name) };
    } catch (error) {
      if (error instanceof GitCommandQueueBusyError) throw error;
      return {
        ok: false as const,
        failure: { name, error: error instanceof GitWorkspaceError ? error.message : 'Git 查询失败，请刷新重试' },
      };
    }
  }));
  const repositories = results.flatMap((result) => result.ok ? [result.repository] : []);
  const repositoryErrors = results.flatMap((result) => result.ok ? [] : [result.failure]);
  return { repositories, ...(repositoryErrors.length ? { repositoryErrors } : {}) };
}

async function queryGitWorkspace(
  operation: 'summary' | 'status' | 'remote-status',
  payload: Record<string, unknown>,
) {
  const names = Array.isArray(payload.repos) ? payload.repos.map((value) => safeSegment(value, 'repo')) : [];
  if (!names.length) return { repositories: [] };
  const lookup = gitWorkspace(safeSegment(payload.taskId, 'taskId'));
  if (operation === 'remote-status') {
    return queryRepositories(names, (name) => ({ name, ...backgroundFetchStatus(lookup(name), false) }));
  }
  if (operation === 'status') {
    return queryRepositories(names, async (name) => repoStatus(await verifyGitRoot(lookup(name)), name));
  }
  return queryRepositories(names, async (name) => repoSummary(
    await verifyGitRoot(lookup(name)), name, payload.refreshRemote !== false,
  ));
}

async function git(directory: string, args: string[], timeout = GIT_TIMEOUT_MS): Promise<string> {
  return commands.run(async () => {
    const { stdout } = await execFileAsync('git', ['-C', directory, ...args], {
      encoding: 'utf8',
      timeout,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return String(stdout);
  });
}

async function boundedGitStatus(directory: string): Promise<{ output: string; truncated: boolean }> {
  return commands.status(directory, () => new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', directory, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let truncated = false;
    let timedOut = false;
    let stderr = '';
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, GIT_TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => {
      const remaining = STATUS_LIMIT - size;
      if (remaining > 0) {
        chunks.push(chunk.subarray(0, remaining));
        size += Math.min(chunk.length, remaining);
      }
      if (chunk.length > remaining && !truncated) {
        truncated = true;
        child.kill('SIGTERM');
      }
    });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error('git status timed out'));
      if (code !== 0 && !truncated) return reject(new Error(stderr.trim() || `git status exited ${code}`));
      let output = Buffer.concat(chunks);
      if (truncated) {
        const lastRecord = output.lastIndexOf(0);
        output = lastRecord < 0 ? Buffer.alloc(0) : output.subarray(0, lastRecord + 1);
      }
      resolve({ output: output.toString('utf8'), truncated });
    });
  }));
}

function parseStatus(output: string): Array<{ path: string; status: string }> {
  const records = output.split('\0');
  const files: Array<{ path: string; status: string }> = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (!record) continue;
    const code = record.slice(0, 2);
    const filePath = record.slice(3);
    if (code.includes('R') || code.includes('C')) index += 1; // The next NUL field is the old path.
    files.push({ path: filePath, status: code.trim() || code });
  }
  return files;
}

function parseNumstat(output: string): Map<string, { additions: number | null; deletions: number | null }> {
  const records = output.split('\0');
  const stats = new Map<string, { additions: number | null; deletions: number | null }>();
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (!record) continue;
    const firstTab = record.indexOf('\t');
    const secondTab = record.indexOf('\t', firstTab + 1);
    if (firstTab < 0 || secondTab < 0) continue;
    const added = record.slice(0, firstTab);
    const deleted = record.slice(firstTab + 1, secondTab);
    let filePath = record.slice(secondTab + 1);
    if (!filePath) {
      index += 2;
      filePath = records[index] ?? '';
    }
    stats.set(filePath, {
      additions: added === '-' ? null : Number(added),
      deletions: deleted === '-' ? null : Number(deleted),
    });
  }
  return stats;
}

async function untrackedStats(directory: string, filePath: string) {
  const absolute = path.resolve(directory, ...filePath.split('/'));
  if (absolute !== directory && !absolute.startsWith(`${directory}${path.sep}`)) throw new Error('task-git: file escapes repo');
  const stat = await fs.promises.lstat(absolute);
  if (!stat.isFile()) return { additions: 0, deletions: 0 };
  const content = await fs.promises.readFile(absolute);
  if (content.includes(0)) return { additions: null, deletions: null };
  const additions = content.length === 0 ? 0 : content.toString('utf8').split('\n').length - (content.at(-1) === 10 ? 1 : 0);
  return { additions, deletions: 0 };
}

function backgroundFetchStatus(directory: string, start: boolean) {
  let state = backgroundFetches.get(directory);
  if (!state && start) {
    pruneBackgroundFetchStates();
    state = { inFlight: false, lastResult: null, lastAccessedAt: Date.now() };
    backgroundFetches.set(directory, state);
  }
  if (!state) return { remoteSynced: null, remoteSyncing: false };

  const fetchState = state;
  fetchState.lastAccessedAt = Date.now();
  if (start && !fetchState.inFlight) {
    fetchState.inFlight = true;
    void git(directory, ['fetch', '--quiet'], GIT_FETCH_TIMEOUT_MS)
      .then(() => { fetchState.lastResult = true; }, () => { fetchState.lastResult = false; })
      .finally(() => {
        fetchState.inFlight = false;
        pruneBackgroundFetchStates();
      });
  }
  return { remoteSynced: fetchState.lastResult, remoteSyncing: fetchState.inFlight };
}

async function upstreamDivergence(directory: string, refreshRemote: boolean) {
  const upstream = await git(directory, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])
    .then((output) => output.trim(), () => '');
  if (!upstream) return { ahead: null, behind: null, remoteSynced: null, remoteSyncing: false };

  const output = await git(directory, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}']);
  const [aheadText, behindText] = output.trim().split(/\s+/);
  return { ahead: Number(aheadText), behind: Number(behindText), ...backgroundFetchStatus(directory, refreshRemote) };
}

async function currentBranch(directory: string): Promise<string> {
  // `git branch --show-current` requires Git 2.22. `symbolic-ref` works on
  // older Git versions and also reports an unborn branch before the first
  // commit. A detached HEAD is the expected failure case here.
  return git(directory, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
    .then((output) => output.trim(), () => '(detached HEAD)');
}

interface GitCommit {
  hash: string;
  shortHash: string;
  author: string;
  authoredAt: string;
  subject: string;
}

function parseCommits(logOutput: string): GitCommit[] {
  return logOutput.split('\x1e').filter(Boolean).map((record) => {
    const [hash, shortHash, author, authoredAt, subject] = record.split('\x1f');
    return { hash, shortHash, author, authoredAt, subject };
  });
}

async function recentCommits(directory: string, limit: number): Promise<GitCommit[]> {
  const output = await git(directory, ['log', `-${limit}`, '--date=iso-strict', '--pretty=format:%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1e'])
    .catch(async (error) => {
      const hasHead = await git(directory, ['rev-parse', '--verify', 'HEAD']).then(() => true, () => false);
      if (!hasHead) return '';
      throw error;
    });
  return parseCommits(output);
}

async function repoSummary(directory: string, name: string, refreshRemote: boolean) {
  const [branchOutput, statusResult, divergence] = await Promise.all([
    currentBranch(directory),
    boundedGitStatus(directory),
    upstreamDivergence(directory, refreshRemote),
  ]);
  const statusFiles = parseStatus(statusResult.output);
  let trackedStats = new Map<string, { additions: number | null; deletions: number | null }>();
  try {
    trackedStats = parseNumstat(await git(directory, ['diff', '--numstat', '-z', 'HEAD', '--']));
  } catch {
    const [cached, unstaged] = await Promise.all([
      git(directory, ['diff', '--cached', '--numstat', '-z', '--']),
      git(directory, ['diff', '--numstat', '-z', '--']),
    ]);
    trackedStats = parseNumstat(`${cached}${unstaged}`);
  }
  const files: ChangedFile[] = await Promise.all(statusFiles.map(async (file) => {
    const stats = trackedStats.get(file.path) ?? (file.status === '??' ? await untrackedStats(directory, file.path) : null);
    return { ...file, additions: stats?.additions ?? 0, deletions: stats?.deletions ?? 0 };
  }));
  return {
    name,
    branch: branchOutput || '(detached HEAD)',
    ...divergence,
    files,
    ...(statusResult.truncated ? { truncated: true } : {}),
  };
}

async function repoStatus(directory: string, name: string) {
  const statusResult = await boundedGitStatus(directory);
  return {
    name,
    files: parseStatus(statusResult.output).map((file) => ({ ...file, additions: null, deletions: null })),
    ...(statusResult.truncated ? { truncated: true } : {}),
  };
}

async function limitedDiff(directory: string, filePath: string, untracked: boolean, baseline = 'HEAD'): Promise<{ diff: string; truncated: boolean }> {
  const absolute = path.resolve(directory, ...filePath.split('/'));
  if (absolute !== directory && !absolute.startsWith(`${directory}${path.sep}`)) throw new Error('task-git: file escapes repo');
  const args = untracked
    ? ['-C', directory, 'diff', '--no-index', '--', '/dev/null', absolute]
    : ['-C', directory, 'diff', '--no-ext-diff', '--binary', baseline, '--', filePath];
  return commands.run(() => new Promise((resolve, reject) => {
    const child = spawn('git', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let size = 0;
    let truncated = false;
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), GIT_TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => {
      if (size < DIFF_LIMIT) {
        const remaining = DIFF_LIMIT - size;
        chunks.push(chunk.subarray(0, remaining));
        size += Math.min(chunk.length, remaining);
        if (chunk.length > remaining) truncated = true;
      } else {
        truncated = true;
      }
    });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 && !(untracked && code === 1)) return reject(new Error(stderr.trim() || `git diff exited ${code}`));
      const diff = Buffer.concat(chunks).toString('utf8')
        .replaceAll(`a${absolute}`, `a/${filePath}`)
        .replaceAll(`b${absolute}`, `b/${filePath}`)
        .replaceAll(absolute, filePath);
      resolve({ diff, truncated });
    });
  }));
}

/** Read-only Git summary/diff for repositories inside one task worktree. */
export async function taskGit(payload: Record<string, unknown>): Promise<ActionResult> {
  const type = 'task-git';
  try {
    const operation = String(payload.operation ?? 'summary');
    if (operation === 'summary' || operation === 'status' || operation === 'remote-status') {
      return { ok: true, type, result: await queryGitWorkspace(operation, payload) };
    }
    if (operation === 'commits') {
      const repo = safeSegment(payload.repo, 'repo');
      const directory = await verifyGitRoot(gitWorkspace(safeSegment(payload.taskId, 'taskId'))(repo));
      const requestedLimit = Number(payload.limit ?? 10);
      const limit = Number.isInteger(requestedLimit) ? Math.min(50, Math.max(1, requestedLimit)) : 10;
      const commits = await recentCommits(directory, limit);
      return { ok: true, type, result: { repo, commits } };
    }
    if (operation === 'diff') {
      const repo = safeSegment(payload.repo, 'repo');
      const filePath = safeFilePath(payload.path);
      const directory = await verifyGitRoot(gitWorkspace(safeSegment(payload.taskId, 'taskId'))(repo));
      const status = parseStatus((await boundedGitStatus(directory)).output)
        .find((file) => file.path === filePath);
      if (!status) throw new Error('task-git: file has no workspace changes');
      let result: { diff: string; truncated: boolean };
      try {
        result = await limitedDiff(directory, filePath, status.status === '??');
      } catch (error) {
        // An unborn branch has no HEAD. Its tracked changes are represented by
        // the index, so use an empty-tree baseline in that one case.
        const hasHead = await git(directory, ['rev-parse', '--verify', 'HEAD']).then(() => true, () => false);
        if (status.status === '??' || hasHead) throw error;
        const emptyTree = (await git(directory, ['hash-object', '-t', 'tree', '/dev/null'])).trim();
        result = await limitedDiff(directory, filePath, false, emptyTree);
      }
      return { ok: true, type, result: { repo, path: filePath, ...result } };
    }
    throw new Error(`task-git: unsupported operation: ${operation}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, type, error: error instanceof GitWorkspaceError ? `task-git: ${message}` : message };
  }
}
