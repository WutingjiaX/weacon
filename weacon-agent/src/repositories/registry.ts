import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { weaconHome, reposRoot } from '../identity.js';
import { acquireRepoLock, type RepoLock } from '../actions/repo-runtime.js';
import { renameSibling } from '../rename-sibling.js';

export type RepositorySource = 'cloned' | 'linked';
export type RepositoryStatus = 'ready' | 'missing' | 'invalid';

interface LinkedRepositoryRecord {
  name: string;
  path: string;
  remoteUrl: string | null;
  gitCommonDir: string;
  createdAt: string;
}

interface RepositoryRegistry {
  version: 1;
  repositories: LinkedRepositoryRecord[];
}

export interface ManagedRepository {
  name: string;
  source: RepositorySource;
  path: string;
  remoteUrl: string | null;
  defaultBranch: string | null;
  status: RepositoryStatus;
  error?: string;
}

export interface DiscoveredRepository {
  name: string;
  path: string;
  remoteUrl: string | null;
  defaultBranch: string | null;
  available: boolean;
  unavailableReason?: string;
}

const DISCOVERY_CONCURRENCY = 8;
const DISCOVERY_DEADLINE_MS = 6_000;

function registryPath(): string {
  return path.join(weaconHome(), 'repositories.json');
}

function registryLockPath(): string {
  return path.join(weaconHome(), 'repositories.lock');
}

function validName(name: string): boolean {
  return Boolean(name) && !name.includes('/') && !name.includes('\\') && name !== '.' && name !== '..';
}

function git(repoPath: string, args: string[]): string {
  return String(execFileSync('git', ['-C', repoPath, ...args], {
    encoding: 'utf8',
    timeout: 10_000,
    maxBuffer: 256 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })).trim();
}

function gitAsync(repoPath: string, args: string[], signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', repoPath, ...args], {
      encoding: 'utf8',
      maxBuffer: 256 * 1024,
      signal,
    }, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout).trim());
    });
  });
}

async function mapWithConcurrency<T, R>(
  values: T[],
  concurrency: number,
  signal: AbortSignal,
  map: (value: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  const worker = async () => {
    while (!signal.aborted) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= values.length) return;
      results[index] = await map(values[index]);
    }
  };
  await Promise.all(Array.from(
    { length: Math.min(concurrency, values.length) },
    () => worker(),
  ));
  return results;
}

function readRegistry(): RepositoryRegistry {
  const file = registryPath();
  if (!fs.existsSync(file)) return { version: 1, repositories: [] };
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<RepositoryRegistry>;
  if (parsed.version !== 1 || !Array.isArray(parsed.repositories)) {
    throw new Error('repository registry has an unsupported format');
  }
  return { version: 1, repositories: parsed.repositories };
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function withRegistryWriteLock<T>(write: () => T): T {
  fs.mkdirSync(weaconHome(), { recursive: true });
  const lock = registryLockPath();
  const acquire = (): void => {
    try {
      fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }), {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let ownerPid = 0;
      try {
        ownerPid = Number((JSON.parse(fs.readFileSync(lock, 'utf8')) as { pid?: unknown }).pid);
      } catch {
        // An unreadable lock cannot safely authorize concurrent mutation.
      }
      if (ownerPid > 0 && !processExists(ownerPid)) {
        fs.rmSync(lock, { force: true });
        acquire();
        return;
      }
      throw new Error('repository registry is busy; retry the operation');
    }
  };
  acquire();
  try {
    return write();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

function writeRegistry(registry: RepositoryRegistry): void {
  fs.mkdirSync(weaconHome(), { recursive: true });
  const file = registryPath();
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(registry, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temporary, file);
}

function canonicalGitCommonDir(repoPath: string): string {
  const commonDir = git(repoPath, ['rev-parse', '--git-common-dir']);
  return fs.realpathSync(path.resolve(repoPath, commonDir));
}

function expandHome(inputPath: string): string {
  if (inputPath === '~') return os.homedir();
  if (inputPath.startsWith('~/')) return path.join(os.homedir(), inputPath.slice(2));
  return inputPath;
}

function remoteUrl(repoPath: string): string | null {
  try {
    return git(repoPath, ['config', '--get', 'remote.origin.url']) || null;
  } catch {
    return null;
  }
}

export function repositoryDefaultBranch(repoPath: string): string | null {
  const symbolicRef = (ref: string): string | null => {
    try {
      return git(repoPath, ['symbolic-ref', '--quiet', '--short', ref]) || null;
    } catch {
      return null;
    }
  };
  const remoteHead = symbolicRef('refs/remotes/origin/HEAD');
  if (remoteHead) return remoteHead.startsWith('origin/') ? remoteHead.slice('origin/'.length) : remoteHead;
  return symbolicRef('HEAD');
}

function inspectRecord(record: LinkedRepositoryRecord): ManagedRepository {
  const base = {
    name: record.name,
    source: 'linked' as const,
    path: record.path,
    remoteUrl: record.remoteUrl,
    defaultBranch: null,
  };
  try {
    if (!fs.existsSync(record.path)) return { ...base, status: 'missing', error: '关联路径不存在' };
    const realPath = fs.realpathSync(record.path);
    const commonDir = canonicalGitCommonDir(realPath);
    if (commonDir !== record.gitCommonDir) {
      return { ...base, path: realPath, status: 'invalid', error: '关联路径已指向另一个 Git 仓库' };
    }
    return {
      ...base,
      path: realPath,
      remoteUrl: remoteUrl(realPath),
      defaultBranch: repositoryDefaultBranch(realPath),
      status: 'ready',
    };
  } catch (error) {
    return { ...base, status: 'invalid', error: error instanceof Error ? error.message : String(error) };
  }
}

function inspectClonedRepository(name: string, repoPath: string): ManagedRepository {
  try {
    return {
      name,
      source: 'cloned',
      path: repoPath,
      remoteUrl: remoteUrl(repoPath),
      defaultBranch: repositoryDefaultBranch(repoPath),
      status: 'ready',
    };
  } catch (error) {
    return {
      name,
      source: 'cloned',
      path: repoPath,
      remoteUrl: null,
      defaultBranch: null,
      status: 'invalid',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function listManagedRepositories(): ManagedRepository[] {
  const repositories: ManagedRepository[] = [];
  try {
    for (const entry of fs.readdirSync(reposRoot(), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const repoPath = path.join(reposRoot(), entry.name);
      repositories.push(inspectClonedRepository(entry.name, repoPath));
    }
  } catch {
    // A missing clone root is an empty collection.
  }
  for (const record of readRegistry().repositories) repositories.push(inspectRecord(record));
  return repositories.sort((a, b) => a.name.localeCompare(b.name));
}

async function discoveredRepository(
  childPath: string,
  managedNames: Set<string>,
  managedCommonDirs: Map<string, string>,
  signal: AbortSignal,
): Promise<DiscoveredRepository | null> {
  try {
    const [identity, origin, remoteHead, head] = await Promise.allSettled([
      gitAsync(childPath, ['rev-parse', '--show-toplevel', '--is-bare-repository', '--git-common-dir'], signal),
      gitAsync(childPath, ['config', '--get', 'remote.origin.url'], signal),
      gitAsync(childPath, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], signal),
      gitAsync(childPath, ['symbolic-ref', '--quiet', '--short', 'HEAD'], signal),
    ]);
    if (identity.status !== 'fulfilled') return null;
    const [topLevelValue, bare, commonDirValue] = identity.value.split('\n');
    const topLevel = await fs.promises.realpath(topLevelValue);
    if (topLevel !== childPath || bare === 'true' || !commonDirValue) return null;
    const commonDir = await fs.promises.realpath(path.resolve(childPath, commonDirValue));
    const name = path.basename(childPath);
    const managedName = managedCommonDirs.get(commonDir);
    const unavailableReason = managedName
      ? `已关联为 ${managedName}`
      : managedNames.has(name)
        ? `名称 ${name} 已被其他仓库使用`
        : undefined;
    const remoteHeadValue = remoteHead.status === 'fulfilled' ? remoteHead.value : '';
    const headValue = head.status === 'fulfilled' ? head.value : '';
    return {
      name,
      path: childPath,
      remoteUrl: origin.status === 'fulfilled' ? origin.value || null : null,
      defaultBranch: remoteHeadValue
        ? remoteHeadValue.replace(/^origin\//, '')
        : headValue || null,
      available: unavailableReason === undefined,
      ...(unavailableReason ? { unavailableReason } : {}),
    };
  } catch {
    return null;
  }
}

/** Inspect the direct child directories of a user-selected directory. */
export async function discoverRepositories(inputPath: string): Promise<DiscoveredRepository[]> {
  const expandedPath = expandHome(inputPath.trim());
  if (!path.isAbsolute(expandedPath)) {
    throw new Error('repo-scan: payload.path must be absolute or start with ~/');
  }
  let root: string;
  try {
    root = await fs.promises.realpath(expandedPath);
  } catch {
    throw new Error(`repo-scan: directory does not exist: ${inputPath}`);
  }
  if (!(await fs.promises.stat(root)).isDirectory()) throw new Error('repo-scan: path is not a directory');

  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), DISCOVERY_DEADLINE_MS);
  try {
    const managedNames = new Set<string>();
    const managedCommonDirs = new Map<string, string>();
    for (const record of readRegistry().repositories) {
      managedNames.add(record.name);
      managedCommonDirs.set(record.gitCommonDir, record.name);
    }
    let clonedEntries: fs.Dirent[] = [];
    try {
      clonedEntries = await fs.promises.readdir(reposRoot(), { withFileTypes: true });
    } catch {
      // A missing clone root is an empty collection.
    }
    for (const entry of clonedEntries) {
      if (controller.signal.aborted) break;
      if (!entry.isDirectory()) continue;
      managedNames.add(entry.name);
      try {
        managedCommonDirs.set(await fs.promises.realpath(path.join(reposRoot(), entry.name, '.git')), entry.name);
      } catch {
        // Invalid managed entries cannot identify a discovered repository.
      }
    }
    if (controller.signal.aborted) {
      throw new Error('repo-scan: scan timed out; choose a directory with fewer repositories');
    }

    const entries = await fs.promises.readdir(root, { withFileTypes: true });
    const candidates = (await mapWithConcurrency(entries, 32, controller.signal, async (entry) => {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) return null;
      try {
        const childPath = await fs.promises.realpath(path.join(root, entry.name));
        if (!(await fs.promises.stat(childPath)).isDirectory()) return null;
        await fs.promises.access(path.join(childPath, '.git'));
        return childPath;
      } catch {
        return null;
      }
    })).filter((candidate): candidate is string => typeof candidate === 'string');
    const uniqueCandidates = [...new Set(candidates)];
    const inspected = await mapWithConcurrency(
      uniqueCandidates,
      DISCOVERY_CONCURRENCY,
      controller.signal,
      (childPath) => discoveredRepository(childPath, managedNames, managedCommonDirs, controller.signal),
    );
    if (controller.signal.aborted) {
      throw new Error('repo-scan: scan timed out; choose a directory with fewer repositories');
    }
    return inspected
      .filter((repository): repository is DiscoveredRepository => repository !== null)
      .sort((left, right) => left.name.localeCompare(right.name));
  } finally {
    clearTimeout(deadline);
  }
}

/**
 * Resolve and inspect only the requested repositories. This is intended for
 * asynchronous task setup: unlike listManagedRepositories(), unrelated repos
 * cannot add synchronous Git probes to the operation's critical path.
 * Cloned repositories retain precedence over a stale duplicate linked record,
 * matching listManagedRepositories().find().
 */
export function resolveManagedRepositories(names: string[]): Map<string, ManagedRepository> {
  const requested = new Set(names);
  const repositories = new Map<string, ManagedRepository>();
  try {
    for (const entry of fs.readdirSync(reposRoot(), { withFileTypes: true })) {
      if (!entry.isDirectory() || !requested.has(entry.name)) continue;
      repositories.set(entry.name, inspectClonedRepository(entry.name, path.join(reposRoot(), entry.name)));
    }
  } catch {
    // A missing clone root is an empty collection.
  }
  for (const record of readRegistry().repositories) {
    if (requested.has(record.name) && !repositories.has(record.name)) {
      repositories.set(record.name, inspectRecord(record));
    }
  }
  return repositories;
}

export function resolveManagedRepository(name: string): ManagedRepository {
  const repository = listManagedRepositories().find((item) => item.name === name);
  if (!repository) throw new Error(`repo not found on this machine: ${name}`);
  if (repository.status !== 'ready') throw new Error(`repo ${name} is ${repository.status}: ${repository.error ?? 'unknown error'}`);
  return repository;
}

export function linkExistingRepository(inputPath: string, requestedName?: string): ManagedRepository {
  if (!path.isAbsolute(inputPath)) throw new Error('repo-link: payload.path must be absolute');
  const realPath = fs.realpathSync(inputPath);
  if (!fs.statSync(realPath).isDirectory()) throw new Error('repo-link: path is not a directory');
  const topLevel = fs.realpathSync(git(realPath, ['rev-parse', '--show-toplevel']));
  if (topLevel !== realPath) throw new Error(`repo-link: path must be the Git top-level: ${topLevel}`);
  if (git(realPath, ['rev-parse', '--is-bare-repository']) === 'true') {
    throw new Error('repo-link: bare repositories are not supported');
  }
  const name = requestedName?.trim() || path.basename(realPath);
  if (!validName(name)) throw new Error(`repo-link: invalid repo name: ${name}`);
  const gitCommonDir = canonicalGitCommonDir(realPath);
  const record: LinkedRepositoryRecord = {
    name,
    path: realPath,
    remoteUrl: remoteUrl(realPath),
    gitCommonDir,
    createdAt: new Date().toISOString(),
  };
  withRegistryWriteLock(() => {
    const existing = listManagedRepositories();
    if (existing.some((item) => item.name === name)) throw new Error(`repo already exists: ${name}`);
    const sameRepository = existing.some((item) => {
      try {
        return canonicalGitCommonDir(item.path) === gitCommonDir;
      } catch {
        return false;
      }
    });
    if (sameRepository) throw new Error(`Git repository is already managed: ${realPath}`);
    const registry = readRegistry();
    writeRegistry({ ...registry, repositories: [...registry.repositories, record] });
  });
  return inspectRecord(record);
}

export function unlinkRepository(name: string): ManagedRepository {
  let record: LinkedRepositoryRecord | undefined;
  withRegistryWriteLock(() => {
    const registry = readRegistry();
    record = registry.repositories.find((item) => item.name === name);
    if (!record) throw new Error(`repo-unlink: linked repo not found: ${name}`);
    writeRegistry({ ...registry, repositories: registry.repositories.filter((item) => item.name !== name) });
  });
  if (!record) throw new Error(`repo-unlink: linked repo not found: ${name}`);
  return inspectRecord(record);
}

/** Folder rename only: existing task/worktree references are deliberately not migrated. */
export function renameRepositoryFolder(name: string, newName: string): { name: string; path: string; oldPath: string } {
  if (!validName(name) || !validName(newName) || !newName.trim() || /[\0]/.test(name + newName)) {
    throw new Error('仓库名称无效');
  }
  const locks: RepoLock[] = [];
  try {
    for (const lockName of [...new Set([name, newName])].sort()) {
      const lock = acquireRepoLock(lockName);
      if (!lock) throw new Error(`repo operation already in progress: ${lockName}`);
      locks.push(lock);
    }
    return withRegistryWriteLock(() => {
      const repository = resolveManagedRepository(name);
      if (name !== newName && listManagedRepositories().some((repo) => repo.name === newName)) {
        throw new Error(`repo already exists: ${newName}`);
      }
      const oldPath = repository.path;
      if (!fs.lstatSync(oldPath).isDirectory() || oldPath === path.parse(oldPath).root) {
        throw new Error('仓库路径不是可重命名的目录');
      }
      const registry = readRegistry();
      const newPath = renameSibling(oldPath, newName);
      try {
        if (repository.source === 'linked') {
          const record = registry.repositories.find((item) => item.name === name)!;
          const relativeCommonDir = path.relative(oldPath, record.gitCommonDir);
          const commonDirMoved = relativeCommonDir === ''
            || (!relativeCommonDir.startsWith(`..${path.sep}`) && relativeCommonDir !== '..' && !path.isAbsolute(relativeCommonDir));
          writeRegistry({ ...registry, repositories: registry.repositories.map((item) => item === record
            ? { ...item, name: newName, path: newPath,
              gitCommonDir: commonDirMoved ? path.join(newPath, relativeCommonDir) : item.gitCommonDir }
            : item) });
        }
      } catch (error) {
        if (newPath !== oldPath) renameSibling(newPath, path.basename(oldPath));
        throw error;
      }
      return { name: newName, path: newPath, oldPath };
    });
  } finally {
    for (const lock of locks.reverse()) lock.release();
  }
}
