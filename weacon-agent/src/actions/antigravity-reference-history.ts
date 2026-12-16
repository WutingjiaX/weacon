import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { row } from '../antigravity/acp.js';
import { ANTIGRAVITY_HISTORY_FORMAT } from '../antigravity/reference-format.js';
import { resolveLocator } from '../local-chats/locator.js';
import { localAntigravityMessages } from '../local-chats/native-antigravity.js';
import { findLocator } from '../local-chats/store.js';
import { antigravityReferenceHistoryDirectory, readAntigravityHistory } from './antigravity-chat.js';
import { sessionJsonlSnapshot } from './session-file-io.js';

type Scope = { taskId: string; chatId: string; sessionId: string };
type Message = { role: 'user' | 'assistant'; text: string; createdAt?: string };

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const INJECTED_PROMPT = /^\s*<(weacon-chat-session|weacon-user-sessions|weacon-user-sessions-instructions|weacon-agent-instructions|system-context)\b[^>]*>[\s\S]*?<\/\1>\s*/;
const INJECTED_SKILL = /^Use the [^\r\n]+ skill: \/[^\r\n]+\/SKILL\.md\r?\n?/;

class ReferenceHistoryError extends Error {}

function validateManagedScope({ taskId, chatId, sessionId }: Scope): string {
  const dir = antigravityReferenceHistoryDirectory(taskId, chatId);
  if (fs.realpathSync(dir) !== dir) throw new ReferenceHistoryError('Antigravity 会话历史目录无效');
  const file = path.join(dir, 'session.json');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | fs.constants.O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile() || row(JSON.parse(fs.readFileSync(fd, 'utf8'))).sessionId !== sessionId) {
      throw new ReferenceHistoryError('Antigravity 原生会话与当前对话不匹配');
    }
  } finally { fs.closeSync(fd); }
  return dir;
}

function visibleMessage(role: Message['role'], text: unknown, createdAt?: unknown): Message | undefined {
  if (typeof text !== 'string' || !text.trim()) return;
  return { role, text, ...(typeof createdAt === 'string' && Number.isFinite(Date.parse(createdAt)) ? { createdAt } : {}) };
}

async function* projectedMessages(scope: Scope, file: string, stat: fs.Stats, signal: AbortSignal): AsyncGenerator<Message> {
  const receipts = new Set<string>();
  const responses = new Set<string>();
  for await (const { row: event } of sessionJsonlSnapshot(file, stat, 0, signal)) {
    if (!event) continue;
    const payload = row(event.payload);
    if (payload.taskId !== scope.taskId || payload.chatId !== scope.chatId
      || (payload.sessionId !== undefined && payload.sessionId !== scope.sessionId)) {
      throw new ReferenceHistoryError('Antigravity 历史记录与被引用对话不匹配');
    }
    const actionId = typeof event.action_id === 'string' ? event.action_id : '';
    let message: Message | undefined;
    if (event.type === 'input-received') {
      receipts.add(actionId);
      message = visibleMessage('user', payload.text, event.created_at);
    } else if (event.type === 'started' && !receipts.delete(actionId)) {
      message = visibleMessage('user', payload.text, event.created_at);
    } else if (event.type === 'progress') {
      const itemEvent = row(payload.event);
      const item = row(row(itemEvent.params).item);
      if (itemEvent.method === 'item/completed' && item.type === 'agentMessage') {
        message = visibleMessage('assistant', item.text, event.created_at);
        if (message) responses.add(actionId);
      }
    } else if (event.type === 'chat-done' || event.type === 'chat-failed') {
      receipts.delete(actionId);
      if (!responses.delete(actionId) && event.type === 'chat-done') {
        message = visibleMessage('assistant', payload.answer, event.created_at);
      }
    }
    if (message) yield message;
  }
}

function replayedUserText(value: unknown): string {
  if (!Array.isArray(value)) return '';
  let text = value.map(row).filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('');
  for (;;) {
    const next = text.replace(INJECTED_SKILL, '').replace(INJECTED_PROMPT, '');
    if (next === text) return next;
    text = next;
  }
}

async function* replayedMessages(scope: Scope, signal: AbortSignal): AsyncGenerator<Message> {
  const history = await readAntigravityHistory(scope.taskId, scope.chatId, scope.sessionId, signal);
  if (history.source !== 'antigravity-native' || !Array.isArray(history.events)) return;
  for (const raw of history.events) {
    signal.throwIfAborted();
    const event = row(row(row(raw).payload).event);
    if (event.method !== 'item/completed') continue;
    const item = row(row(event.params).item);
    const message = item.type === 'userMessage' ? visibleMessage('user', replayedUserText(item.content))
      : item.type === 'agentMessage' ? visibleMessage('assistant', item.text) : undefined;
    if (message) yield message;
  }
}

async function* snapshotRows(messages: AsyncIterable<Message>, { taskId, chatId, sessionId }: Scope) {
  yield JSON.stringify({ type: 'session', format: ANTIGRAVITY_HISTORY_FORMAT, provider: 'antigravity', taskId, chatId, sessionId }) + '\n';
  let hasMessages = false;
  for await (const { role, text, createdAt } of messages) {
    hasMessages = true;
    yield JSON.stringify({ role, text, createdAt }) + '\n';
  }
  if (!hasMessages) throw new ReferenceHistoryError('Antigravity 会话没有可引用的文本历史');
}

export async function writeAntigravityReferenceHistory(input: Scope & { localSession?: unknown; destination: string; signal: AbortSignal }): Promise<void> {
  const { taskId, chatId, sessionId, destination, signal } = input;
  if (![taskId, chatId, sessionId].every(value => typeof value === 'string' && ID.test(value))) throw new Error('Antigravity 会话引用身份无效');
  signal.throwIfAborted();
  const temporary = `${destination}.${randomUUID()}.part`;
  try {
    const local = input.localSession ?? findLocator(chatId);
    const validateLocal = () => {
      let locator;
      try { locator = resolveLocator(local, 'antigravity', sessionId, chatId); }
      catch { throw new ReferenceHistoryError('Antigravity 本地会话身份无效或已失效'); }
      if (locator.taskId !== taskId) throw new ReferenceHistoryError('Antigravity 本地会话 Task 不匹配');
      return locator;
    };
    let messages: AsyncIterable<Message>;
    if (local) messages = localAntigravityMessages(validateLocal(), signal);
    else {
      const file = path.join(validateManagedScope(input), 'events.jsonl');
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (stat && !stat.isFile()) throw new ReferenceHistoryError('Antigravity 会话历史文件无效');
      messages = stat?.size ? projectedMessages(input, file, stat, signal) : replayedMessages(input, signal);
    }
    await pipeline(Readable.from(snapshotRows(messages, input)), fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600 }), { signal });
    signal.throwIfAborted();
    if (local) validateLocal();
    else validateManagedScope(input);
    fs.renameSync(temporary, destination);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ReferenceHistoryError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('找不到 Antigravity 会话历史');
    if (error instanceof Error && error.message === 'native session identity mismatch') {
      throw new Error('Antigravity 历史记录与被引用对话不匹配');
    }
    throw new Error('无法读取或生成 Antigravity 会话历史');
  } finally {
    try { await fs.promises.rm(temporary, { force: true }); } catch { /* Transfer cleanup also owns the staging directory. */ }
  }
}
