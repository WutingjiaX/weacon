import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * weacon-cli must be a per-machine singleton: only one supervisor may own the
 * weacon-agent child + the local control port at a time. We enforce this with a
 * pidfile under the shared ~/.weacon work root.
 *
 *   ~/.weacon/weacon-cli.pid  ← holds the pid of the live supervisor
 *
 * On start we probe any recorded pid with `process.kill(pid, 0)` (signal 0 does
 * not kill — it only tests whether the process exists). A live pid means another
 * supervisor is already running, so the new instance backs off. A missing file
 * or a stale pid (process gone) means we can take over.
 */
function weaconHome(): string {
  return path.join(os.homedir(), '.weacon');
}

function pidFilePath(): string {
  return path.join(weaconHome(), 'weacon-cli.pid');
}

/** Absolute path to the daemon's log file under the shared work root. */
export function logFilePath(): string {
  return path.join(weaconHome(), 'weacon-cli.log');
}

/** Ensure ~/.weacon exists and return its path. */
export function ensureWeaconHome(): string {
  const home = weaconHome();
  fs.mkdirSync(home, { recursive: true });
  return home;
}

/** Whether a pid currently maps to a live process on this machine. */
function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // ESRCH = no such process (stale). EPERM = exists but not ours → still alive.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Read the recorded daemon pid, returning it only if that process is still
 * alive. A missing file or a stale pid (process gone) yields null. Used by
 * `start` to back off and by `stop` to find the daemon to kill.
 */
export function readLivePid(): number | null {
  try {
    const pid = parseInt(fs.readFileSync(pidFilePath(), 'utf8').trim(), 10);
    return isPidAlive(pid) ? pid : null;
  } catch {
    return null;
  }
}

export interface SingletonLock {
  /** true if this process now owns the machine-wide lock. */
  acquired: boolean;
  /** pid of the already-running supervisor, when acquired === false. */
  existingPid?: number;
}

/**
 * Try to become the machine-wide weacon-cli. Writes our pid to the pidfile and
 * returns { acquired: true } when we win, or { acquired: false, existingPid }
 * when another live supervisor already holds it. Also registers an exit hook to
 * clean up our own pidfile so a clean shutdown doesn't leave a stale lock.
 */
export function acquireSingletonLock(): SingletonLock {
  const file = pidFilePath();
  try {
    const existing = parseInt(fs.readFileSync(file, 'utf8').trim(), 10);
    if (isPidAlive(existing) && existing !== process.pid) {
      return { acquired: false, existingPid: existing };
    }
  } catch {
    /* no pidfile yet — first run on this machine */
  }

  fs.mkdirSync(weaconHome(), { recursive: true });
  fs.writeFileSync(file, `${process.pid}\n`, 'utf8');

  // Best-effort cleanup: only remove the pidfile if it's still ours.
  const cleanup = () => {
    try {
      const owner = parseInt(fs.readFileSync(file, 'utf8').trim(), 10);
      if (owner === process.pid) fs.unlinkSync(file);
    } catch {
      /* already gone */
    }
  };
  process.on('exit', cleanup);

  return { acquired: true };
}
