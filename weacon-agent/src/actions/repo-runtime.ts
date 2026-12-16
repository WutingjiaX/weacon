import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { weaconHome } from '../identity.js';

interface RepoLockRecord {
  token: string;
  actionId?: string;
  ownerPid: number;
  childPid?: number;
  tempDir: string;
  createdAt: string;
}

export interface RepoLock {
  tempDir: string;
  attachChild: (child: ChildProcess) => void;
  release: () => void;
}

const activeChildren = new Map<number, ChildProcess>();

function locksRoot(): string {
  return path.join(weaconHome(), 'repo-locks');
}

function cloningRoot(): string {
  return path.join(weaconHome(), 'repo-cloning');
}

function lockPath(name: string): string {
  return path.join(locksRoot(), `${name}.json`);
}

function readLock(name: string): RepoLockRecord | undefined {
  try {
    return JSON.parse(fs.readFileSync(lockPath(name), 'utf8')) as RepoLockRecord;
  } catch {
    return undefined;
  }
}

function processExists(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function removeStaleLock(name: string, record: RepoLockRecord | undefined): void {
  if (record?.tempDir) {
    try { fs.rmSync(record.tempDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  try { fs.rmSync(lockPath(name), { force: true }); } catch { /* best effort */ }
}

function writeLockRecord(name: string, record: RepoLockRecord): void {
  const temp = path.join(locksRoot(), `.${name}-${record.token}.tmp`);
  fs.writeFileSync(temp, JSON.stringify(record), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, lockPath(name));
}

/** True while a live git child owns this repository name. Cleans stale locks. */
export function isRepoBusy(name: string): boolean {
  const file = lockPath(name);
  if (!fs.existsSync(file)) return false;
  const record = readLock(name);
  if (record && (processExists(record.ownerPid) || processExists(record.childPid))) return true;
  removeStaleLock(name, record);
  return false;
}

/** Current live repository locks, used by repo-list as UI-safe source of truth. */
export function listBusyRepos(): string[] {
  try {
    return fs.readdirSync(locksRoot(), { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => entry.name.slice(0, -'.json'.length))
      .filter((name) => isRepoBusy(name))
      .sort();
  } catch {
    return [];
  }
}

/**
 * Atomically reserve a repository name across agent restarts. The clone writes
 * outside reposRoot and is renamed into place only after git exits successfully.
 */
export function acquireRepoLock(name: string, actionId?: string): RepoLock | undefined {
  fs.mkdirSync(locksRoot(), { recursive: true });
  fs.mkdirSync(cloningRoot(), { recursive: true });

  if (isRepoBusy(name)) return undefined;

  const token = crypto.randomUUID();
  const tempDir = path.join(cloningRoot(), `${name}-${token}`);
  let record: RepoLockRecord = { token, actionId, ownerPid: process.pid, tempDir, createdAt: new Date().toISOString() };
  try {
    fs.writeFileSync(lockPath(name), JSON.stringify(record), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return undefined;
    throw err;
  }

  let childPid: number | undefined;
  const ownsLock = () => readLock(name)?.token === token;
  const release = () => {
    if (childPid) activeChildren.delete(childPid);
    if (ownsLock()) {
      try { fs.rmSync(lockPath(name), { force: true }); } catch { /* best effort */ }
    }
  };

  return {
    tempDir,
    attachChild(child) {
      if (!child.pid) throw new Error('repo-clone: git child has no pid');
      childPid = child.pid;
      activeChildren.set(child.pid, child);
      record = { ...record, childPid: child.pid };
      if (ownsLock()) writeLockRecord(name, record);
      child.once('close', () => activeChildren.delete(child.pid!));
    },
    release,
  };
}

/** Stop active repository operations before the agent exits or is updated. */
export async function shutdownRepoOperations(): Promise<void> {
  const children = [...activeChildren.values()].filter((child) => child.exitCode === null && child.signalCode === null);
  if (children.length === 0) return;

  await Promise.all(children.map((child) => new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolve();
    };
    const killTimer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      finish();
    }, 5_000);
    child.once('close', finish);
    try { child.kill('SIGTERM'); } catch { finish(); }
  })));
}
