import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { findSessionLocator } from '../local-chats/store.js';
import { resolveLocator, validateNativeFile } from '../local-chats/locator.js';
import { tasksRoot } from '../identity.js';
import { legacyClaudeHome, legacyCodexHome, legacyTraexHome } from './provider-homes.js';

export interface SearchSession {
  chatId: string;
  taskId: string;
  sessionId: string;
  provider: 'claude-code' | 'codex' | 'traex' | 'pi';
  localSession?: { locatorId: string; providerHomeKey?: string; sessionId?: string };
}
export interface SearchBudget {
  deadline: number;
  entries: number;
  reasons: Set<string>;
}
export function checkBudget(budget: SearchBudget): void {
  if (Date.now() >= budget.deadline) throw new Error('deadline');
  if (budget.entries > 40_000) throw new Error('directory-limit');
}
function under(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
function providerDirectory(provider: SearchSession['provider']): string {
  return provider === 'claude-code' ? 'claude' : provider;
}
function dataDirectory(provider: SearchSession['provider']): string {
  return provider === 'claude-code' ? 'projects' : provider === 'traex' ? path.join('cli', 'sessions') : 'sessions';
}
function legacyHome(provider: SearchSession['provider']): string | null {
  if (provider === 'claude-code') return legacyClaudeHome();
  if (provider === 'codex') return legacyCodexHome();
  if (provider === 'traex') return legacyTraexHome();
  return null; // Pi's native locator only supports task-local sessions.
}

/** Read-only counterpart to *HomeForSession: those helpers create homes and sync configuration. */
async function storageRoot(session: SearchSession, legacy: boolean): Promise<string | null> {
  const provider = providerDirectory(session.provider);
  const home = legacy ? legacyHome(session.provider) : path.join(tasksRoot(), session.taskId, 'sessions', provider);
  if (!home) return null;
  try {
    const realHome = await fs.realpath(home);
    if (!legacy) {
      // Normal task homes and the existing requirement provider-sessions symlink are allowed.
      const expected = path.join(await fs.realpath(tasksRoot()), session.taskId, 'sessions', provider);
      if (realHome !== expected) {
        const featureRoot = await fs.realpath(path.join(os.homedir(), '.weacon', 'feature'));
        const relative = path.relative(featureRoot, realHome).split(path.sep);
        if (relative.length !== 3 || !/^\d+$/.test(relative[0]) || relative[1] !== 'provider-sessions' || relative[2] !== provider) {
          throw new Error('unsafe session home');
        }
      }
    }
    const root = await fs.realpath(path.join(realHome, dataDirectory(session.provider)));
    if (!under(realHome, root)) throw new Error('unsafe session storage');
    return root;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Same native naming/depth rules as session-history's locators, batched and asynchronously bounded. */
export async function locateSearchSessions(sessions: SearchSession[], budget: SearchBudget): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const localIds = new Set<string>();
  for (const session of sessions) {
    const known = findSessionLocator(session.taskId, session.sessionId, session.provider);
    if (!session.localSession && !known) continue;
    localIds.add(session.chatId);
    try {
      const local = resolveLocator(session.localSession ?? known, session.provider, session.sessionId, session.chatId);
      if (local.taskId !== session.taskId) throw new Error('local Task mismatch');
      found.set(session.chatId, validateNativeFile(local));
    } catch { budget.reasons.add('unsafe-or-unavailable-local-session'); }
  }
  for (const legacy of [false, true]) {
    const groups = new Map<string, { root: string; provider: SearchSession['provider']; sessions: SearchSession[] }>();
    for (const session of sessions) {
      checkBudget(budget);
      if (found.has(session.chatId) || localIds.has(session.chatId)) continue;
      try {
        const root = await storageRoot(session, legacy);
        if (!root) continue;
        const key = `${session.provider}:${root}`;
        let group = groups.get(key);
        if (!group) { group = { root, provider: session.provider, sessions: [] }; groups.set(key, group); }
        group.sessions.push(session);
      } catch { budget.reasons.add('unsafe-or-unreadable-session'); }
    }
    for (const group of groups.values()) {
      const wanted = new Map<string, SearchSession[]>();
      for (const session of group.sessions) wanted.set(session.sessionId, [...(wanted.get(session.sessionId) ?? []), session]);
      const stack = [{ directory: group.root, depth: 0 }];
      while (stack.length && wanted.size) {
        checkBudget(budget);
        const current = stack.pop()!;
        let directory;
        try { directory = await fs.opendir(current.directory); }
        catch { budget.reasons.add('unreadable-session-directory'); continue; }
        try {
          for await (const entry of directory) {
            budget.entries += 1;
            checkBudget(budget);
            const file = path.join(current.directory, entry.name);
            const maxDepth = group.provider === 'claude-code' ? 1 : group.provider === 'pi' ? 0 : 4;
            if (entry.isDirectory() && current.depth < maxDepth) stack.push({ directory: file, depth: current.depth + 1 });
            if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
            let id = entry.name.slice(0, -6);
            if (group.provider === 'codex' || group.provider === 'traex') {
              let suffix = id.includes('-') ? id.slice(id.indexOf('-') + 1) : '';
              while (!wanted.has(suffix) && suffix.includes('-')) suffix = suffix.slice(suffix.indexOf('-') + 1);
              id = suffix;
            }
            const rows = wanted.get(id);
            if (!rows || (group.provider === 'claude-code' && current.depth !== 1)) continue;
            try {
              const real = await fs.realpath(file);
              if (!under(group.root, real)) throw new Error('unsafe session file');
              // Never follow directory symlinks swapped in after the directory entry was read.
              if (real !== file) throw new Error('session path changed');
              for (const row of rows) found.set(row.chatId, real);
              wanted.delete(id);
              if (!wanted.size) break;
            } catch { budget.reasons.add('unsafe-or-unreadable-session'); }
          }
        } catch (error) {
          if (error instanceof Error && ['deadline', 'directory-limit'].includes(error.message)) throw error;
          budget.reasons.add('unreadable-session-directory');
        }
      }
    }
  }
  return found;
}
