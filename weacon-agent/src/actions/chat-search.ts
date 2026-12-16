import fs from 'node:fs';
import fsp from 'node:fs/promises';
import type { ActionResult } from './index.js';
import { checkBudget, locateSearchSessions, type SearchBudget, type SearchSession } from './chat-search-locator.js';
import { prefilterSessions, scanSession, type OpenSession, type SearchMatch } from './chat-search-scan.js';
import { sessionGrep } from './session-grep.js';

const TYPE = 'chat-search';
const ID = /^[A-Za-z0-9_-]{8,128}$/;
const PROVIDERS = new Set(['claude-code', 'codex', 'traex', 'pi']);
const MAX_BYTES = 2 * 1024 * 1024 * 1024;
let activeSearches = 0;

function parse(payload: Record<string, unknown>): { query: string; sessions: SearchSession[]; limit: number } {
  if (typeof payload.query !== 'string' || !payload.query.trim() || Array.from(payload.query).length > 200 || /[\x00-\x1f\x7f]/.test(payload.query)) throw new Error('invalid query');
  if (!Array.isArray(payload.sessions) || payload.sessions.length > 400) throw new Error('invalid sessions');
  const seen = new Set<string>();
  const sessions = payload.sessions.map((value): SearchSession => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid session');
    const row = value as Record<string, unknown>;
    for (const key of ['chatId', 'taskId', 'sessionId']) {
      if (typeof row[key] !== 'string' || !ID.test(row[key] as string)) throw new Error(`invalid ${key}`);
    }
    if (typeof row.provider !== 'string' || !PROVIDERS.has(row.provider)) throw new Error('invalid provider');
    if (seen.has(row.chatId as string)) throw new Error('duplicate chatId');
    seen.add(row.chatId as string);
    const localSession = row.localSession;
    if (localSession !== undefined && (!localSession || typeof localSession !== 'object'
      || !/^[a-f0-9]{64}$/.test(String((localSession as Record<string, unknown>).locatorId ?? '')))) throw new Error('invalid localSession');
    return { chatId: row.chatId as string, taskId: row.taskId as string, sessionId: row.sessionId as string, provider: row.provider as SearchSession['provider'],
      ...(localSession ? { localSession: localSession as SearchSession['localSession'] } : {}) };
  });
  const limit = payload.limit ?? 40;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('invalid limit');
  return { query: payload.query, sessions, limit };
}

/** Pure read-only synchronous action protocol; implementation yields during filesystem/process IO. */
export async function chatSearch(payload: Record<string, unknown>): Promise<ActionResult> {
  if (payload.mode === 'bot-context-grep') {
    if (activeSearches >= 2) return { ok: false, type: TYPE, error: 'grep busy; retry later' };
    activeSearches++;
    try { return await sessionGrep(payload); } finally { activeSearches--; }
  }
  let input: ReturnType<typeof parse>;
  try { input = parse(payload); }
  catch (error) { return { ok: false, type: TYPE, error: `${TYPE}: ${error instanceof Error ? error.message : 'invalid input'}` }; }
  const started = Date.now();
  const budget: SearchBudget = { deadline: started + 4_000, entries: 0, reasons: new Set() };
  const matches: SearchMatch[] = [];
  const files: OpenSession[] = [];
  let missingSessions = 0;
  let scannedSessions = 0;
  function result(): ActionResult {
    return { ok: true, type: TYPE, result: {
      searchVersion: 1, matches, truncated: budget.reasons.size > 0, scannedSessions, missingSessions,
      elapsedMs: Date.now() - started,
      ...(budget.reasons.size ? { partialReason: [...budget.reasons].join(',') } : {}),
    } };
  }
  if (activeSearches >= 2) { budget.reasons.add('busy'); return result(); }
  activeSearches += 1;
  try {
    const located = await locateSearchSessions(input.sessions, budget);
    missingSessions = input.sessions.length - located.size;
    if (missingSessions) budget.reasons.add('missing-sessions');
    let totalBytes = 0;
    for (const session of input.sessions) {
      checkBudget(budget);
      const source = located.get(session.chatId);
      if (!source) continue;
      let file: fsp.FileHandle | undefined;
      try {
        // Compare inode before/after open; NOFOLLOW also rejects a replaced final symlink.
        const before = await fsp.lstat(source);
        if (!before.isFile() || before.isSymbolicLink() || await fsp.realpath(source) !== source) throw new Error('unsafe session');
        file = await fsp.open(source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
        const stat = await file.stat();
        if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || await fsp.realpath(source) !== source) throw new Error('changed session');
        if (!Number.isSafeInteger(stat.size) || totalBytes + stat.size > MAX_BYTES) { budget.reasons.add('byte-limit'); continue; }
        totalBytes += stat.size;
        files.push({ chatId: session.chatId, file, size: stat.size });
        file = undefined; // owned by files until finally
      } catch { missingSessions += 1; budget.reasons.add('unreadable-or-changed-session'); }
      finally { await file?.close(); }
    }
    checkBudget(budget);
    const candidates = await prefilterSessions(files, input.query, budget);
    checkBudget(budget);
    for (const [index, entry] of files.entries()) {
      if (matches.length >= input.limit) { budget.reasons.add('result-limit'); break; }
      checkBudget(budget);
      if (candidates && !candidates.has(index)) {
        // rg alone establishes absence; positive candidates are counted only after snippet scanning.
        const stat = await entry.file.stat();
        if (stat.size !== entry.size) budget.reasons.add('changed-session');
        scannedSessions += 1;
        continue;
      }
      try {
        const remaining = Math.min(3, input.limit - matches.length);
        const scan = await scanSession(entry, input.query, remaining, budget);
        matches.push(...scan.matches);
        scannedSessions += 1;
        if (scan.capped) budget.reasons.add(remaining < 3 ? 'result-limit' : 'per-chat-limit');
        const stat = await entry.file.stat();
        if (stat.size !== entry.size) budget.reasons.add('changed-session');
      } catch (error) {
        if (error instanceof Error && ['deadline', 'directory-limit'].includes(error.message)) throw error;
        budget.reasons.add('unreadable-or-changed-session');
      }
    }
  } catch (error) {
    budget.reasons.add(error instanceof Error && ['deadline', 'directory-limit'].includes(error.message) ? error.message : 'search-failed');
  } finally {
    await Promise.allSettled(files.map((entry) => entry.file.close()));
    activeSearches -= 1;
  }
  return result();
}
