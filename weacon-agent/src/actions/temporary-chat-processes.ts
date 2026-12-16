import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { isTemporaryChatScope, currentTemporaryChatScope, assertTemporaryChatActive, temporaryChatRoot } from './temporary-chat.js';

interface RuntimeRecord { pid: number; boot: string; started: string }
function bootIdentity(): string {
  if (process.platform === 'linux') return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  if (process.platform === 'darwin') return execFileSync('sysctl', ['-n', 'kern.boottime'], { encoding: 'utf8' }).trim();
  throw new Error('temporary process recovery requires Linux or macOS');
}
function processIdentity(pid: number): string | null {
  try {
    if (process.platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    }
    return execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch (error) {
    if (process.platform !== 'linux' || (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
function liveGroup(pid: number): boolean {
  const listing = execFileSync('ps', ['-eo', 'pgid=,stat='], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  return listing.split('\n').some((line) => {
    const [group, state] = line.trim().split(/\s+/);
    return Number(group) === pid && state && !state.startsWith('Z');
  });
}
/** Journal process groups outside current/ so a crashed Agent cannot erase live writers. */
export function journalTemporaryProcess(child: ChildProcess, taskId: string): void {
  if (!isTemporaryChatScope() || !child.pid || process.platform === 'win32') return;
  assertTemporaryChatActive(); // Validate the generation before publication.
  if (currentTemporaryChatScope()?.taskId !== taskId) throw new Error('temporary process Task scope mismatch');
  const directory = path.join(temporaryChatRoot(taskId, currentTemporaryChatScope()?.mainChatId), 'runtimes');
  try {
    const started = processIdentity(child.pid);
    if (!started) return; // It already exited, and cannot later write a session.
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const fd = fs.openSync(path.join(directory, `${child.pid}.json`), 'w', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify({ pid: child.pid, boot: bootIdentity(), started })); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
  } catch (error) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited */ }
    throw error;
  }
}
export async function stopJournaledTemporaryProcesses(taskId: string, mainChatId?: string): Promise<void> {
  const directory = path.join(temporaryChatRoot(taskId, mainChatId), 'runtimes');
  if (!fs.existsSync(directory)) return;
  const boot = bootIdentity();
  for (const name of fs.readdirSync(directory)) {
    if (!/^\d+\.json$/.test(name)) throw new Error('invalid temporary runtime journal');
    const file = path.join(directory, name);
    const record = JSON.parse(fs.readFileSync(file, 'utf8')) as RuntimeRecord;
    if (!Number.isSafeInteger(record.pid) || record.pid <= 1 || `${record.pid}.json` !== name || !record.boot || !record.started) throw new Error('invalid temporary runtime identity');
    if (record.boot !== boot) { fs.rmSync(file); continue; }
    const identity = processIdentity(record.pid);
    if (identity && identity !== record.started) { fs.rmSync(file); continue; }
    // A group whose leader exited retains its PGID until the last member exits.
    if (liveGroup(record.pid)) {
      try { process.kill(-record.pid, 'SIGKILL'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      const deadline = Date.now() + 5_000;
      while (liveGroup(record.pid)) {
        if (Date.now() >= deadline) throw new Error('temporary process group did not exit; retry the same requestId');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    fs.rmSync(file);
  }
  fs.rmdirSync(directory);
}
