import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { weaconHome, tasksRoot } from '../identity.js';
import { agyCommand, agyEnvironment, row } from './acp.js';

const execute = promisify(execFile);
const NATIVE_ID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const nativeIdPattern = new RegExp(`^${NATIVE_ID}$`, 'i');
const conversationRow = new RegExp(`^\\s*(${NATIVE_ID})\\s+.+?\\s+\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}(?::\\d{2})?\\s+(active|idle)(?:\\s|$)`, 'i');
const scopeId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

type DeletionPhase = 'native-pending' | 'native-deleted';
type PreflightCode = 'ANTIGRAVITY_DELETE_UNSUPPORTED' | 'ANTIGRAVITY_DELETE_SCOPE_MISMATCH' | 'ANTIGRAVITY_DELETE_REJECTED';
type NativeConversation = { id: string; active: boolean };
type DeletionState = { sessionId: string; phase: DeletionPhase };
const deleting = new Map<string, { requestedId: string; result: Promise<void> }>();

export class AntigravityDeletionRejected extends Error {
  constructor(message: string, readonly code?: PreflightCode) { super(message); }
}

function checkDirectories(root: string, parts: string[]): string {
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error('Antigravity 会话删除路径无效');
  }
  return current;
}

function deletionMarker(taskId: string, chatId: string): string {
  return path.join(checkDirectories(weaconHome(), ['antigravity-chat-deletions', taskId]), `${chatId}.json`);
}

function projectionDirectory(taskId: string, chatId: string): string {
  return checkDirectories(path.dirname(tasksRoot()), ['tasks', taskId, 'sessions', 'antigravity', chatId]);
}

function readRecord(file: string): Record<string, unknown> | null {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error('Antigravity 会话删除记录无效');
  return row(JSON.parse(fs.readFileSync(file, 'utf8')));
}

function readDeletion(file: string): DeletionState | null {
  const state = readRecord(file);
  if (!state) return null;
  const { sessionId, phase } = state;
  if (typeof sessionId !== 'string' || (sessionId && !nativeIdPattern.test(sessionId))
    || (phase !== 'native-pending' && phase !== 'native-deleted')) throw new Error('Antigravity 会话删除记录无效');
  return { sessionId, phase };
}

function writeDeletion(file: string, value: DeletionState): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch { /* keep the original failure */ }
    throw error;
  }
}

export function assertAntigravityChatNotDeleting(taskId: unknown, chatId: unknown): void {
  if (typeof taskId !== 'string' || !scopeId.test(taskId)) throw new Error('invalid Antigravity taskId');
  if (typeof chatId !== 'string' || !scopeId.test(chatId)) throw new Error('invalid Antigravity chatId');
  if (deleting.has(`${taskId}/${chatId}`) || fs.lstatSync(deletionMarker(taskId, chatId), { throwIfNoEntry: false })) {
    throw new Error('Antigravity 对话正在删除或已删除');
  }
}

function command(args: string[], timeout: number) {
  return execute(agyCommand(), ['conversations', ...args], {
    env: { ...agyEnvironment(), LANG: 'C', LC_ALL: 'C', TERM: 'dumb', NO_COLOR: '1' },
    timeout,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
}

async function findNativeConversation(sessionId: string): Promise<NativeConversation | undefined> {
  let output: string;
  try { ({ stdout: output } = await command(['list', '--limit', '0'], 5_000)); }
  catch (error) {
    const failure = error as { code?: string; stderr?: string; stdout?: string };
    if (failure.code === 'ENOENT' || /unknown (?:command|subcommand|flag)/i.test(`${failure.stderr ?? ''}\n${failure.stdout ?? ''}`)) {
      throw new AntigravityDeletionRejected('当前开发机的 Antigravity CLI 不支持删除原生对话，请升级到 1.5.19 或更高版本', 'ANTIGRAVITY_DELETE_UNSUPPORTED');
    }
    throw new AntigravityDeletionRejected('无法确认 Antigravity 原生会话状态', 'ANTIGRAVITY_DELETE_REJECTED');
  }
  const lines = output.trim().split(/\r?\n/);
  if (lines.length === 1 && lines[0] === 'No saved conversations found.') return undefined;
  const count = /^Saved conversations: (\d+) \(/.exec(lines[0]);
  const header = lines.findIndex((line) => /^ID\s+SIZE\s+MODIFIED\s+STATUS\s+TITLE\s*$/.test(line));
  const conversations = lines.slice(header + 1).flatMap((line) => {
    const match = conversationRow.exec(line);
    return match ? [{ id: match[1], active: match[2].toLowerCase() === 'active' }] : [];
  });
  if (!count || header < 1 || new Set(conversations.map(({ id }) => id.toLowerCase())).size !== Number(count[1])
    || conversations.length !== Number(count[1])) {
    throw new AntigravityDeletionRejected('无法确认 Antigravity 原生会话清单，请检查开发机上的 Antigravity CLI', 'ANTIGRAVITY_DELETE_REJECTED');
  }
  return conversations.find(({ id }) => id.toLowerCase() === sessionId.toLowerCase());
}

async function deleteChat(taskId: string, chatId: string, requestedId: string, cleanup: () => Promise<void>): Promise<void> {
  let sessionId: string;
  let conversation: NativeConversation | undefined;
  let pending = false;
  try {
    const marker = deletionMarker(taskId, chatId);
    pending = Boolean(fs.lstatSync(marker, { throwIfNoEntry: false }));
    const previous = readDeletion(marker);
    const projection = projectionDirectory(taskId, chatId);
    const stored = readRecord(path.join(projection, 'session.json'));
    const registeredId = typeof stored?.sessionId === 'string' ? stored.sessionId : '';
    sessionId = previous?.sessionId ?? registeredId;
    if ((stored && (!nativeIdPattern.test(registeredId) || sessionId !== registeredId)) || (requestedId && requestedId !== sessionId)) {
      throw new AntigravityDeletionRejected('Antigravity 原生会话与当前对话不匹配', 'ANTIGRAVITY_DELETE_SCOPE_MISMATCH');
    }
    if (sessionId && previous?.phase !== 'native-deleted') {
      conversation = await findNativeConversation(sessionId);
      if (conversation?.active) throw new AntigravityDeletionRejected('active chat cannot be deleted');
    }
    writeDeletion(deletionMarker(taskId, chatId), { sessionId, phase: conversation ? 'native-pending' : 'native-deleted' });
  } catch (error) {
    if (pending) throw new Error(error instanceof Error ? error.message.replace('active chat cannot be deleted', 'Antigravity 原生会话仍在运行，请关闭后重试删除') : '无法继续删除 Antigravity 对话');
    if (error instanceof AntigravityDeletionRejected) throw error;
    throw new AntigravityDeletionRejected('无法确认 Antigravity 对话目录及删除状态', 'ANTIGRAVITY_DELETE_REJECTED');
  }

  if (conversation) {
    try { await command(['clean', '--yes', conversation.id], 15_000); }
    catch { throw new Error('未能确认 Antigravity 原生会话已删除，请重试'); }
    let remaining: NativeConversation | undefined;
    try { remaining = await findNativeConversation(sessionId); }
    catch { throw new Error('未能核验 Antigravity 原生会话删除结果，请重试'); }
    if (remaining) throw new Error('Antigravity 原生会话仍存在，请关闭原生会话后重试删除');
    writeDeletion(deletionMarker(taskId, chatId), { sessionId, phase: 'native-deleted' });
  }
  await cleanup();
  fs.rmSync(projectionDirectory(taskId, chatId), { recursive: true, force: true });
}

export function deleteAntigravityChat(taskId: string, chatId: string, requestedId: string, cleanup: () => Promise<void>): Promise<void> {
  const key = `${taskId}/${chatId}`;
  const current = deleting.get(key);
  if (current) {
    if (current.requestedId === requestedId) return current.result;
    return Promise.reject(new AntigravityDeletionRejected('Antigravity 对话已有删除请求，请稍后重试', 'ANTIGRAVITY_DELETE_REJECTED'));
  }
  const result = Promise.resolve().then(() => deleteChat(taskId, chatId, requestedId, cleanup)).finally(() => deleting.delete(key));
  deleting.set(key, { requestedId, result });
  return result;
}
