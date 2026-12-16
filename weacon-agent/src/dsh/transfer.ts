import fs from 'node:fs';
import path from 'node:path';
import { tasksRoot } from '../identity.js';
import { safeId, record } from './types.js';
import { readOnlyLaunch } from './options.js';
import { dshEnvironment } from './config.js';
import { queryDsh } from './runtime.js';

/** DSH can retain compressed and versioned records, so expose the actual
 * containing directory instead of guessing a current session.jsonl file. */
export function locateDshSessionDirectory(home: string, sessionId: string): string | null {
  safeId(sessionId);
  const sessions = path.join(home, 'sessions');
  if (!fs.existsSync(sessions)) return null;
  const boundary = fs.realpathSync(sessions);
  for (const project of fs.readdirSync(sessions, { withFileTypes: true })) {
    if (!project.isDirectory() || project.isSymbolicLink()) continue;
    const directory = path.join(sessions, project.name, sessionId);
    if (!fs.existsSync(directory) || !fs.lstatSync(directory).isDirectory() || fs.lstatSync(directory).isSymbolicLink()) continue;
    const real = fs.realpathSync(directory);
    if (!real.startsWith(`${boundary}${path.sep}`)) throw new Error('dsh session escapes Home namespace');
    if (fs.readdirSync(directory, { withFileTypes: true }).some(file => file.isFile()
      && /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/.test(file.name))) return real;
  }
  return null;
}

/** Resolve only the dedicated Task/Chat namespace; never accept a supplied absolute path. */
export function locateDshHome(taskId: string, sessionId: string): string | null {
  safeId(taskId); safeId(sessionId);
  const providerRoot = path.join(tasksRoot(), taskId, 'sessions', 'dsh');
  const root = path.join(providerRoot, 'chats');
  if (!fs.existsSync(root)) return null;
  const boundary = fs.realpathSync(root);
  const index = path.join(providerRoot, 'native-index', `${sessionId}.json`);
  let chats: string[];
  if (fs.existsSync(index)) chats = [safeId(record(JSON.parse(fs.readFileSync(index, 'utf8'))).chatId)];
  else chats = fs.readdirSync(root);
  for (const chat of chats) {
    const home = path.join(root, chat);
    if (!fs.existsSync(home)) continue;
    if (!fs.lstatSync(home).isDirectory() || fs.lstatSync(home).isSymbolicLink()) continue;
    const real = fs.realpathSync(home);
    if (!real.startsWith(`${boundary}${path.sep}`)) throw new Error('dsh home escapes Task namespace');
    if (locateDshSessionDirectory(home, sessionId)) return home;
  }
  return null;
}
export async function exportDshSession(taskId: string, sessionId: string, output: string, signal?: AbortSignal): Promise<void> {
  const home = locateDshHome(taskId, sessionId);
  if (!home) throw new Error('dsh native session not found');
  await queryDsh({ ...readOnlyLaunch('export', home, home, sessionId), output }, dshEnvironment([]), 5 * 60_000, signal);
}

/** Older public downloads also wrote a shared export cache. Delete only an
 * exact bundle whose header proves it belongs to the native session removed. */
export function removeOwnedDshExport(file: string, sessionId: string): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const bytes = Buffer.alloc(64 * 1024);
    const size = fs.readSync(fd, bytes, 0, bytes.length, 0);
    const newline = bytes.subarray(0, size).indexOf(10);
    if (newline < 0) return;
    const header = record(JSON.parse(bytes.subarray(0, newline).toString('utf8')));
    if (header.type === 'dsh-bundle-v1' && header.version === 1 && header.rootSessionId === sessionId) fs.rmSync(file);
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}
