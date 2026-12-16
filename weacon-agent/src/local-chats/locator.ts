import { locatePiSessionFile } from './native-pi.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fallbackMessageText, locateClaudeSessionFile, locateCodexSessionFile, locateTraexSessionFile, responseMessageText } from '../actions/session-history.js';
import { nativeUserItem } from '../actions/message-attribution.js';
import { isLocalProvider, nativeStorageRoot } from './providers.js';
import { traexUserQuery } from './native-traex.js';
import { localDshEvent, localDshFirstQuery, localDshHeader, locateLocalDshFile } from './native-dsh.js';
import { antigravityNativeUserQuery, antigravityRuntimeState, locateAntigravitySessionFile, validAntigravityObservation, type AntigravityObservation } from './native-antigravity.js';
import { fingerprint, homeRegistrations, readLocator, saveLocator, type LocalLocator, type LocalProvider } from './store.js';

export interface HookRecord {
  eventId: string; provider: LocalProvider; providerHome: string; providerHomeKey: string;
  bindingFingerprint: string; sessionId: string; cwd: string; event: string; observedAt: string; transcriptPath?: string;
  desktopLaunchRef?: string;
  antigravity?: AntigravityObservation;
}
export function isUnder(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
export function validateRecord(record: HookRecord): void {
  if (!record || !isLocalProvider(record.provider)
    || !/^[a-zA-Z0-9_-]{8,128}$/.test(record.sessionId) || !/^[a-f0-9-]{36}$/i.test(record.eventId)
    || (!['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd', 'NativeUpdate'].includes(record.event)
      && !(record.provider === 'antigravity' && ['PreInvocation', 'PostInvocation'].includes(record.event)))
    || (record.antigravity !== undefined && (record.provider !== 'antigravity' || !validAntigravityObservation(record.antigravity)
      || (record.antigravity.kind === 'native-invocation' ? !['PreInvocation', 'PostInvocation'].includes(record.event)
        : record.antigravity.kind === 'acp-start' ? record.event !== 'PreInvocation'
        : record.antigravity.kind === 'native-idle' ? record.event !== 'NativeUpdate' : record.event !== 'Stop')))
    || (record.desktopLaunchRef !== undefined && (typeof record.desktopLaunchRef !== 'string'
      || !/^[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}$/i.test(record.desktopLaunchRef)))
    || typeof record.cwd !== 'string' || !path.isAbsolute(record.cwd) || record.cwd.includes('\0')
    || !Number.isFinite(Date.parse(record.observedAt)) || record.bindingFingerprint !== fingerprint()) throw new Error('invalid or stale hook event');
  if (!homeRegistrations().some((row) => row.provider === record.provider && row.providerHome === record.providerHome
    && row.providerHomeKey === record.providerHomeKey && row.bindingFingerprint === record.bindingFingerprint)) {
    throw new Error('unregistered or disabled Provider Home');
  }
}
export function registerLocator(record: HookRecord): LocalLocator {
  validateRecord(record);
  const registration = homeRegistrations().find((row) => row.provider === record.provider
    && row.providerHome === record.providerHome && row.providerHomeKey === record.providerHomeKey && row.bindingFingerprint === record.bindingFingerprint);
  if (!registration || fs.realpathSync(registration.providerHome) !== registration.realHome) throw new Error('unregistered or changed Provider Home');
  const locatorId = crypto.createHash('sha256').update(JSON.stringify([record.bindingFingerprint, record.provider, record.providerHomeKey, record.sessionId])).digest('hex');
  let old: LocalLocator | undefined;
  try { old = readLocator(locatorId); } catch { /* first observation */ }
  const cwd = path.normalize(record.cwd);
  if (!fs.statSync(cwd).isDirectory()) throw new Error('cwd is not a directory');
  const locator: LocalLocator = old ?? { ...registration, locatorId, sessionId: record.sessionId, cwd, realCwd: fs.realpathSync(cwd), sequence: 0 };
  // Upgrade existing registrations without replaying their historical completed turns.
  locator.notificationsSince ??= registration.notificationsSince ?? record.observedAt;
  // Provider-native lookup is authoritative; the Hook never supplies an arbitrary readable file.
  const nativeFile = record.provider === 'claude-code'
    ? locateClaudeSessionFile(record.sessionId, registration.realHome)
    : record.provider === 'pi' ? locatePiSessionFile(record.sessionId, registration.realHome)
    : record.provider === 'dsh' ? locateLocalDshFile(record.sessionId, registration.realHome)
    : record.provider === 'antigravity' ? locateAntigravitySessionFile(record.sessionId, registration.realHome)
    : record.provider === 'traex' ? locateTraexSessionFile(record.sessionId, registration.realHome) : locateCodexSessionFile(record.sessionId, registration.realHome);
  if (!nativeFile) throw new Error('native session not written yet');
  const real = fs.realpathSync(nativeFile);
  const storage = fs.realpathSync(nativeStorageRoot(registration.realHome, record.provider));
  const stat = fs.lstatSync(nativeFile);
  if (!isUnder(storage, real) || stat.isSymbolicLink() || !stat.isFile()
    || (record.transcriptPath && fs.realpathSync(record.transcriptPath) !== real)) throw new Error('unsafe native session');
  if (locator.nativeFile && (locator.nativeFile !== real || locator.nativeDevice !== stat.dev || locator.nativeInode !== stat.ino)) throw new Error('native session identity changed');
  locator.nativeFile = real; locator.nativeDevice = stat.dev; locator.nativeInode = stat.ino;
  const metadata = nativeSessionMetadata(locator); // Native identity is mandatory before remote registration.
  if (!old && metadata.cwd && path.isAbsolute(metadata.cwd) && !metadata.cwd.includes('\0')) locator.cwd = path.normalize(metadata.cwd);
  if (!old && metadata.branchName && metadata.branchName !== 'HEAD') locator.initialBranch = { branchKind: 'branch', branchName: metadata.branchName };
  locator.latestCwd = cwd;
  saveLocator(locator);
  return locator;
}
export function resolveLocator(input: unknown, provider?: string, sessionId?: string, chatId?: string): LocalLocator {
  if (!input || typeof input !== 'object') throw new Error('local session locator required');
  const value = input as Record<string, unknown>;
  const locator = readLocator(String(value.locatorId ?? ''));
  if ((provider && provider !== locator.provider) || (sessionId && sessionId !== locator.sessionId)
    || (value.sessionId && value.sessionId !== locator.sessionId) || (value.providerHomeKey && value.providerHomeKey !== locator.providerHomeKey)
    || (chatId && chatId !== locator.chatId)) throw new Error('local session locator identity mismatch');
  validateNativeFile(locator);
  return locator;
}
export function validateNativeFile(locator: LocalLocator): string {
  if (!locator.nativeFile || fs.realpathSync(locator.providerHome) !== locator.realHome) throw new Error('local session unavailable');
  const file = locator.nativeFile;
  const stat = fs.lstatSync(file);
  const root = fs.realpathSync(nativeStorageRoot(locator.realHome, locator.provider));
  if (!stat.isFile() || stat.isSymbolicLink() || stat.dev !== locator.nativeDevice || stat.ino !== locator.nativeInode
    || fs.realpathSync(file) !== file || !isUnder(root, file)) throw new Error('local session file changed');
  return file;
}
/** Read bounded native rows, accepting only actual user input, never Hook-supplied prompt text. */
export function nativeSessionMetadata(locator: LocalLocator): { firstQuery?: string; cwd?: string; branchName?: string } {
  const file = locator.nativeFile!;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  let text: string;
  try {
    const stat = fs.fstatSync(fd);
    if (stat.dev !== locator.nativeDevice || stat.ino !== locator.nativeInode) throw new Error('native session identity changed');
    const buffer = Buffer.alloc(2 * 1024 * 1024); const count = fs.readSync(fd, buffer, 0, buffer.length, 0); text = buffer.subarray(0, count).toString('utf8');
  }
  finally { fs.closeSync(fd); }
  let identity = false;
  let first: string | undefined;
  let hasTraexNativeInput = false;
  let hasTraexInputMetadata = false;
  let cwd: string | undefined;
  let branchName: string | undefined;
  let dshReadingOwn = false;
  for (const line of text.split('\n')) {
    let row: Record<string, unknown>;
    try { row = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (locator.provider === 'antigravity') {
      if (row.conversationId !== undefined && row.conversationId !== locator.sessionId) throw new Error('native session identity mismatch');
      // Antigravity's native path includes the exact top-level conversation ID.
      identity = true;
      if (!first) first = antigravityNativeUserQuery(row);
    } else if (locator.provider === 'dsh') {
      if (!identity) {
        const header = localDshHeader(row, locator.sessionId);
        cwd = header.cwd;
        dshReadingOwn = !header.isSeeded;
        identity = true;
        continue;
      }
      const event = localDshEvent(row);
      if (event?.type === 'session/end-seed' && event.data.inherited === true) dshReadingOwn = true;
      if (dshReadingOwn && event && !first) first = localDshFirstQuery(event);
    } else if (locator.provider === 'pi') {
      if (row.type === 'session') {
        if (row.id !== locator.sessionId) throw new Error('native session identity mismatch');
        identity = true; if (typeof row.cwd === 'string') cwd = row.cwd;
      }
      const message = row.message as Record<string, unknown> | undefined;
      if (!first && row.type === 'message' && message?.role === 'user') first = responseMessageText(message.content).trim() || undefined;
    } else if (locator.provider === 'claude-code') {
      if (row.sessionId === locator.sessionId && row.isSidechain !== true) identity = true;
      if (!cwd && typeof row.cwd === 'string') cwd = row.cwd;
      if (!branchName && typeof row.gitBranch === 'string') branchName = row.gitBranch;
      if (row.isSidechain === true || row.parentSessionId) throw new Error('subagent session is not a top-level chat');
      if (row.type !== 'user' || row.isMeta === true) continue;
      const message = row.message as Record<string, unknown> | undefined;
      const content = message?.content;
      const value = typeof content === 'string' ? content : Array.isArray(content)
        ? content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n') : '';
      if (!first && value.trim() && !/^<(?:local-command|command-name|system-reminder)/.test(value)) first = value;
    } else {
      const payload = row.payload as Record<string, unknown> | undefined;
      if (row.type === 'session_meta') {
        if (payload?.id !== locator.sessionId) throw new Error('native session ID mismatch');
        if (payload.source && typeof payload.source === 'object') throw new Error('subagent session is not a top-level chat');
        identity = true;
        if (typeof payload.cwd === 'string') cwd = payload.cwd;
        const git = payload.git as Record<string, unknown> | undefined;
        if (typeof git?.branch === 'string') branchName = git.branch;
      }
      if (locator.provider === 'traex') {
        if (row.type === 'history_mutation' && payload?.item_metadata !== undefined) hasTraexInputMetadata = true;
        const query = traexUserQuery(row);
        if (query && !hasTraexNativeInput && (query.order !== undefined || !first)) {
          first = query.text;
          hasTraexNativeInput = query.order !== undefined;
        }
      }
      if (locator.provider === 'codex' && row.type === 'event_msg' && !first) {
        const user = payload?.type === 'item_completed' ? nativeUserItem(payload) : undefined;
        const value = user ? fallbackMessageText(responseMessageText(user.content))
          : payload?.type === 'user_message' && typeof payload.message === 'string' ? payload.message : '';
        if (value.trim()) first = value;
      }
    }
  }
  if (!identity) throw new Error('native session identity not confirmed');
  if (locator.provider === 'traex' && hasTraexInputMetadata && !hasTraexNativeInput) first = undefined;
  return { firstQuery: first?.trim().slice(0, 4000), cwd, branchName };
}
export function nativeFirstQuery(locator: LocalLocator): string | undefined { return nativeSessionMetadata(locator).firstQuery; }

/** The latest complete native lifecycle record is evidence; Hook prompt/Stop alone are not. */
export function nativeRuntimeState(locator: LocalLocator, event: string): 'running' | 'idle' | 'ended' | 'unknown' {
  const file = validateNativeFile(locator);
  if (locator.provider === 'antigravity') return antigravityRuntimeState(locator);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  let text: string; let modified: number;
  try {
    const stat = fs.fstatSync(fd);
    if (stat.ino !== locator.nativeInode || stat.dev !== locator.nativeDevice) throw new Error('native session identity changed');
    modified = stat.mtimeMs;
    const start = Math.max(0, stat.size - 1024 * 1024);
    const buffer = Buffer.alloc(stat.size - start);
    const count = fs.readSync(fd, buffer, 0, buffer.length, start);
    text = buffer.subarray(0, count).toString('utf8');
    if (start) text = text.slice(text.indexOf('\n') + 1);
  } finally { fs.closeSync(fd); }
  let state: 'running' | 'idle' | 'ended' | 'unknown' = 'unknown';
  for (const line of text.split('\n')) {
    let row: Record<string, unknown>; try { row = JSON.parse(line); } catch { continue; }
    const payload = row.payload as Record<string, unknown> | undefined;
    if ((locator.provider === 'codex' || locator.provider === 'traex') && row.type === 'event_msg') {
      if (payload?.type === 'task_started') state = 'running';
      else if (['task_complete', 'task_completed', 'turn_aborted'].includes(String(payload?.type))) state = 'idle';
      else if (payload?.type === 'error') state = 'unknown';
    }
    if (locator.provider === 'pi') {
      const message = row.message as Record<string, unknown> | undefined;
      if (row.type === 'message' && message?.role === 'user') state = 'running';
      if (row.type === 'custom' && row.customType === 'weacon-local-settled') state = 'idle';
    }
    if (locator.provider === 'dsh') {
      if (row.type === 'turn/start') state = 'running';
      if (row.type === 'turn/end') state = 'idle';
    }
    if (locator.provider === 'claude-code') {
      const message = row.message as Record<string, unknown> | undefined;
      if (row.type === 'user' && row.isMeta !== true) state = 'running';
      if (row.type === 'assistant' && message?.stop_reason === 'tool_use') state = 'running';
      if (row.type === 'assistant' && ['end_turn', 'stop_sequence'].includes(String(message?.stop_reason))) state = 'idle';
    }
  }
  if (state === 'running' && Date.now() - modified > 5 * 60_000) state = 'unknown';
  if (event === 'SessionEnd' && state !== 'running') state = 'ended';
  return state;
}
