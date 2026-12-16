import fs from 'node:fs';
import path from 'node:path';

const MAX_CONCURRENT_REPO_CLONES = 3;

let activeRepoClones = 0;
let shuttingDown = false;
const waitingRepoClones: Array<(slot: (() => void) | undefined) => void> = [];

/**
 * Bound machine-wide clone pressure inside one agent process. Callers acquire
 * repository-name locks before entering this queue, so queued repositories
 * remain visible as busy and cannot race delete/link operations.
 */
export function acquireRepoCloneSlot(): Promise<(() => void) | undefined> {
  return new Promise((resolve) => {
    if (shuttingDown) {
      resolve(undefined);
      return;
    }
    const start = () => {
      activeRepoClones += 1;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        activeRepoClones -= 1;
        const next = waitingRepoClones.shift();
        if (next) startWaitingClone(next);
      });
    };

    if (activeRepoClones < MAX_CONCURRENT_REPO_CLONES) start();
    else waitingRepoClones.push((slot) => {
      if (!slot) resolve(undefined);
      else start();
    });
  });
}

function startWaitingClone(waiter: (slot: (() => void) | undefined) => void): void {
  if (shuttingDown) waiter(undefined);
  else waiter(() => undefined);
}

/** Prevent queued work from starting while the agent is shutting down. */
export function shutdownRepoCloneScheduler(): void {
  shuttingDown = true;
  for (const waiter of waitingRepoClones.splice(0)) waiter(undefined);
}

export function repoCloneQueueSnapshot(): { active: number; queued: number; concurrency: number } {
  return {
    active: activeRepoClones,
    queued: waitingRepoClones.length,
    concurrency: MAX_CONCURRENT_REPO_CLONES,
  };
}

function executableOnPath(command: string, pathEnv: string | undefined): boolean {
  for (const directory of (pathEnv ?? '').split(path.delimiter).filter(Boolean)) {
    try {
      fs.accessSync(path.join(directory, command), fs.constants.X_OK);
      return true;
    } catch {
      // Keep searching the remaining PATH entries.
    }
  }
  return false;
}

/** Prefer both resource controls, but never make optional host tools required. */
export function repoCloneCommand(
  gitArgs: string[],
  platform = process.platform,
  pathEnv = process.env.PATH,
): { command: string; args: string[]; resourceControl: 'ionice+nice' | 'nice' | 'none' } {
  if (platform !== 'linux') return { command: 'git', args: gitArgs, resourceControl: 'none' };
  const hasNice = executableOnPath('nice', pathEnv);
  if (hasNice && executableOnPath('ionice', pathEnv)) {
    return {
      command: 'ionice',
      args: ['-c', '2', '-n', '7', 'nice', '-n', '10', 'git', ...gitArgs],
      resourceControl: 'ionice+nice',
    };
  }
  if (hasNice) {
    return {
      command: 'nice',
      args: ['-n', '10', 'git', ...gitArgs],
      resourceControl: 'nice',
    };
  }
  return { command: 'git', args: gitArgs, resourceControl: 'none' };
}
