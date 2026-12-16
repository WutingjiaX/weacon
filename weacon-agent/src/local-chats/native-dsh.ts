import fs from 'node:fs';
import path from 'node:path';
import { historyFromDsh, isHumanDshMessage } from '../dsh/events.js';
import { record, safeId, textBlocks, type NativeEvent } from '../dsh/types.js';
import { completionRows } from './completion-reader.js';
import type { LocalLocator } from './store.js';

export const LOCAL_DSH_SESSION_VERSION = 4;
const TRANSCRIPT_NAME = `session.v${LOCAL_DSH_SESSION_VERSION}.jsonl`;

/** The opt-in native profile runs the pinned DSH SDK with plaintext V4 persistence. */
export function locateLocalDshFile(sessionId: string, home: string): string | null {
  const sessions = path.join(home, 'sessions');
  const id = safeId(sessionId);
  let projects: fs.Dirent[];
  try {
    const stat = fs.lstatSync(sessions);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('unsafe native DSH session root');
    projects = fs.readdirSync(sessions, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  let found: string | null = null;
  for (const project of projects) {
    if (!project.isDirectory() || project.isSymbolicLink()) continue;
    const directory = path.join(sessions, project.name, id);
    try {
      const stat = fs.lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      const target = path.join(directory, TRANSCRIPT_NAME);
      const file = fs.lstatSync(target);
      if (!file.isFile() || file.isSymbolicLink()) throw new Error('unsafe native DSH session file');
      if (found) throw new Error('native session identity mismatch in DSH storage');
      found = target;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return found;
}

export interface LocalDshHeader { id: string; cwd?: string; isSeeded: boolean; createdAt: number }

export function localDshHeader(value: unknown, sessionId: string): LocalDshHeader {
  const row = record(value);
  if (row.type !== 'session' || row.version !== LOCAL_DSH_SESSION_VERSION || row.id !== sessionId
    || typeof row.isSeeded !== 'boolean' || !Number.isSafeInteger(row.createdAt) || Number(row.createdAt) < 0) {
    throw new Error('native session identity mismatch in DSH header');
  }
  if (row.origin !== undefined || row.delegationDepth !== 0) throw new Error('subagent session is not a top-level chat');
  return { id: sessionId, cwd: typeof row.cwd === 'string' ? row.cwd : undefined, isSeeded: row.isSeeded, createdAt: Number(row.createdAt) };
}

export function localDshEvent(value: unknown): NativeEvent | undefined {
  const row = record(value);
  if (row.type !== 'session' && typeof row.type === 'string' && Number.isSafeInteger(row.seq)
    && Number(row.seq) >= 0 && Number.isSafeInteger(row.time) && record(row.data) === row.data) return row as NativeEvent;
}

export function localDshFirstQuery(event: NativeEvent): string | undefined {
  return isHumanDshMessage(event) ? textBlocks(event.data.content).trim() || undefined : undefined;
}

export function localDshUserContent(event: NativeEvent): boolean {
  return Boolean(localDshFirstQuery(event)) || (isHumanDshMessage(event) && Array.isArray(event.data.content)
    && event.data.content.some(part => ['image', 'file'].includes(String(record(part).type))));
}

export async function readLocalDshHistory(locator: LocalLocator) {
  const events: NativeEvent[] = [];
  let header: LocalDshHeader | undefined;
  for await (const { row } of completionRows(locator, 0)) {
    if (!header) { header = localDshHeader(row, locator.sessionId); continue; }
    const event = localDshEvent(row);
    if (!event || event.seq !== events.length) throw new Error('invalid DSH native event history');
    events.push(event);
  }
  if (!header) throw new Error('DSH native history has not been persisted');
  return historyFromDsh(events, locator.chatId!, locator.taskId!, locator.sessionId);
}
