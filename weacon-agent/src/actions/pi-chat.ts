import { assertTemporaryChatActive } from './temporary-chat.js';
import { journalTemporaryProcess } from './temporary-chat-processes.js';
export { piAssistantHistoryContent } from './pi-session-history.js';
import { piAssistantFailure, piErrorText, readPiFileHistory, textContent, PI_ATTACHMENT_MARKER, PI_EMPTY_REPLY } from './pi-session-history.js';
import { chatMessageId } from './message-attribution.js';
import { chatTurnSystemPrompt } from './chat-turn-context.js';
import { activateBotContext } from '../bot-context-runtime.js';
import { admitChatCreationTurn } from '../chat-creation-context.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { taskContextEnv } from '../task-context.js';
import { createSubagentContext } from '../subagent-runtime.js';
import path from 'node:path';
import { sendCallback } from '../callback.js';
import { tasksRoot } from '../identity.js';
import { logMsg } from '../logger.js';
import { normalizeLegacyChatCwdPath, taskRepoDirectory } from '../task-worktree-layout.js';
import type { ActionResult } from './index.js';
import { piHomeForSession } from './provider-homes.js';
import { prependChatSessionMentions } from './chat-session-transfer.js';
import { resolveChatResources, type ChatResourceDescriptor } from './chat-resources.js';
import { probePiSkills } from './pi-options.js';
import { materializeTaskAgentRuntime } from './task-agent-runtime.js';
import { piFinalAnswer } from './chat-answer.js';
import { configuredWeaconModel, ensurePiRuntimeReady, stopPiProcessTree } from './pi-runtime.js';

const ACTION_TYPE = 'task-chat-send-pi';
const activeTurns = new Map<string, { child: ChildProcess; sessionId: string; taskId: string; actionId?: string; interrupted: boolean }>();
const startingTurns = new Map<string, { sessionId: string; taskId: string; interrupted: boolean }>();
const contextProbes = new Map<string, ChildProcess>();
const contextProbeTasks = new Map<string, string>();
export function piCollaborationPrompt(planMode: boolean): string {
  return planMode
    ? 'Current collaboration mode is Plan. Inspect the workspace and produce a plan only. Do not modify files or run shell commands.'
    : 'Current collaboration mode is Default. This instruction supersedes any earlier Plan mode instruction in the conversation. You may inspect the workspace, run commands, and modify files when needed, subject to the currently available tools and approval settings.';
}
function unsafeName(value: string): boolean {
  return !value || value.includes('/') || value.includes('\\') || value === '.' || value === '..';
}
export function resolvePiCwd(taskId: string, cwdRepo: string, cwdPath = '.'): string {
  if (unsafeName(taskId)) throw new Error(`${ACTION_TYPE}: invalid taskId`);
  if (cwdRepo && unsafeName(cwdRepo)) throw new Error(`${ACTION_TYPE}: invalid cwdRepo`);
  const worktreeDir = path.join(tasksRoot(), taskId, 'worktree');
  if (!fs.existsSync(worktreeDir)) throw new Error(`${ACTION_TYPE}: task worktree not found`);
  const base = cwdRepo ? taskRepoDirectory(taskId, cwdRepo) : worktreeDir;
  const relative = String(cwdPath || '.').trim().replaceAll('\\', '/').replace(/^\.\//, '') || '.';
  if (path.posix.isAbsolute(relative) || relative === '..' || relative.startsWith('../')) {
    throw new Error(`${ACTION_TYPE}: cwdPath escapes worktree`);
  }
  const baseReal = fs.realpathSync(base);
  const normalized = normalizeLegacyChatCwdPath(fs.realpathSync(worktreeDir), baseReal, cwdRepo, relative);
  const target = fs.realpathSync(path.resolve(baseReal, ...normalized.split('/')));
  if (target !== baseReal && !target.startsWith(`${baseReal}${path.sep}`)) throw new Error(`${ACTION_TYPE}: cwdPath escapes worktree`);
  if (!fs.statSync(target).isDirectory()) throw new Error(`${ACTION_TYPE}: cwdPath is not a directory`);
  return target;
}
function sessionDir(taskId: string): string {
  const dir = path.join(piHomeForSession(taskId), 'sessions');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
function locateSession(taskId: string, sessionId: string): string | null {
  const root = sessionDir(taskId);
  const pending = [root];
  while (pending.length > 0) {
    const dir = pending.pop()!;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) pending.push(file);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const header = JSON.parse(fs.readFileSync(file, 'utf8').split('\n', 1)[0]) as Record<string, unknown>;
          if (header.id === sessionId) return file;
        } catch { /* ignore incomplete/non-session files */ }
      }
    }
  }
  return null;
}
function ensureSession(taskId: string, sessionId: string, cwd: string): string {
  const existing = locateSession(taskId, sessionId);
  if (existing) return existing;
  const file = path.join(sessionDir(taskId), `${sessionId}.jsonl`);
  const header = { type: 'session', version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd };
  fs.writeFileSync(file, `${JSON.stringify(header)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  return file;
}
function safeSessionCwd(taskId: string, sessionFile: string, fallback: string): string {
  try {
    const header = JSON.parse(fs.readFileSync(sessionFile, 'utf8').split('\n', 1)[0]) as Record<string, unknown>;
    if (typeof header.cwd !== 'string' || !path.isAbsolute(header.cwd)) return fallback;
    const worktree = fs.realpathSync(path.join(tasksRoot(), taskId, 'worktree'));
    const candidate = fs.realpathSync(header.cwd);
    if (candidate !== worktree && !candidate.startsWith(`${worktree}${path.sep}`)) return fallback;
    return fs.statSync(candidate).isDirectory() ? candidate : fallback;
  } catch {
    return fallback;
  }
}

function piAttachmentPrompt(text: string, resources: Array<{ descriptor: ChatResourceDescriptor }>): string {
  if (resources.length === 0) return text;
  const ids = resources.map(({ descriptor }) => descriptor.resourceId);
  return `${PI_ATTACHMENT_MARKER}${JSON.stringify(ids)}</weacon-pi-attachments>\n${text}`;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}
function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}
/** Pi owns this wire adapter. Platform only consumes the provider-neutral
 * app-server event envelope already understood by the shared timeline. */
export function platformEventFromPi(event: Record<string, unknown>): Record<string, unknown> | null {
  if (event.type === 'compaction_start') {
    return { method: 'item/started', params: { item: { id: 'pi-context-compaction', type: 'contextCompaction', reason: event.reason } } };
  }
  if (event.type === 'compaction_end') {
    return { method: 'item/completed', params: { item: { id: 'pi-context-compaction', type: 'contextCompaction', status: event.aborted === true || Boolean(event.errorMessage) ? 'failed' : 'completed', reason: event.reason, error: event.errorMessage } } };
  }
  if (event.type === 'tool_execution_start') {
    return { method: 'item/started', params: { item: { id: event.toolCallId, type: 'mcpToolCall', tool: event.toolName, arguments: event.args } } };
  }
  if (event.type === 'tool_execution_end') {
    const result = event.result && typeof event.result === 'object' ? event.result as Record<string, unknown> : {};
    return { method: 'item/completed', params: { item: { id: event.toolCallId, type: 'mcpToolCall', tool: event.toolName, result: textContent(result.content) || JSON.stringify(event.result ?? ''), status: event.isError === true ? 'failed' : 'completed' } } };
  }
  if (event.type !== 'message_end') return null;
  const message = event.message && typeof event.message === 'object' ? event.message as Record<string, unknown> : {};
  if (message.role !== 'assistant') return null;
  const text = textContent(message.content);
  return text ? { method: 'item/completed', params: { item: { id: `pi-${Date.now()}`, type: 'agentMessage', text } } } : null;
}

export function piContextEventFromStats(stats: Record<string, unknown>): Record<string, unknown> | null {
  const usage = record(stats.contextUsage);
  const window = finite(usage.contextWindow);
  const used = finite(usage.tokens);
  if (!window) return null;
  const tokenUsage: Record<string, unknown> = { modelContextWindow: window };
  if (used !== undefined) tokenUsage.last = { totalTokens: used };
  return { method: 'thread/tokenUsage/updated', params: { tokenUsage } };
}


export function readPiHistory(taskId: string, chatId: string, sessionId: string) {
  const file = locateSession(taskId, sessionId);
  return file ? readPiFileHistory(file, chatId, sessionId, taskId, activeTurns.get(chatId)?.actionId) : { events: [] };
}

async function probePiContext(taskId: string, chatId: string, sessionId: string, cwd: string): Promise<Record<string, unknown> | null> {
  if (activeTurns.has(chatId) || contextProbes.has(chatId)) return null;
  const sessionFile = locateSession(taskId, sessionId);
  if (!sessionFile) return null;
  assertTemporaryChatActive();
  const child = spawn('pi', ['--mode', 'rpc', '--no-approve', '--session-dir', sessionDir(taskId), '--session', sessionFile, '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--offline'], {
    cwd: safeSessionCwd(taskId, sessionFile, cwd),
    detached: process.platform !== 'win32',
    env: { ...process.env, PI_CODING_AGENT_DIR: piHomeForSession(taskId) },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  journalTemporaryProcess(child, taskId);
  contextProbes.set(chatId, child);
  contextProbeTasks.set(chatId, taskId);
  return new Promise((resolve) => {
    let buffer = '';
    let resolved = false;
    const finish = (event: Record<string, unknown> | null) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timeout);
      if (contextProbes.get(chatId) === child) {
        contextProbes.delete(chatId);
        contextProbeTasks.delete(chatId);
      }
      if (child.exitCode === null) stopPiProcessTree(child);
      resolve(event);
    };
    const timeout = setTimeout(() => finish(null), 5_000);
    timeout.unref();
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline < 0) break;
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        try {
          const value = JSON.parse(line) as Record<string, unknown>;
          if (value.type !== 'response' || value.id !== 'weacon-context-probe') continue;
          finish(value.success === true ? piContextEventFromStats(record(value.data)) : null);
        } catch { /* ignore malformed/incomplete protocol rows */ }
      }
    });
    child.once('error', () => finish(null));
    child.once('close', () => finish(null));
    child.once('spawn', () => child.stdin?.write(`${JSON.stringify({ id: 'weacon-context-probe', type: 'get_session_stats' })}\n`));
  });
}

export async function taskChatSendPi(payload: Record<string, unknown>, actionId?: string): Promise<ActionResult> {
  const operation = String(payload.operation ?? 'turn');
  const taskId = String(payload.taskId ?? '').trim();
  const chatId = String(payload.chatId ?? '').trim();
  const sessionId = String(payload.sessionId ?? '').trim();
  if (!taskId || !chatId) return { ok: false, type: ACTION_TYPE, error: `${ACTION_TYPE}: missing taskId/chatId` };
  if (operation === 'history') {
    const history = readPiHistory(taskId, chatId, sessionId);
    let cwd: string | null = null;
    try { cwd = resolvePiCwd(taskId, String(payload.cwdRepo ?? ''), String(payload.cwdPath ?? '.')); } catch { /* history remains available without a probe */ }
    const event = cwd ? await probePiContext(taskId, chatId, sessionId, cwd) : null;
    if (event) history.events.push({ action_id: `native-pi:${sessionId}`, type: 'progress', payload: { chatId, taskId, sessionId, seq: history.events.length, event, native: true }, created_at: new Date().toISOString() });
    return { ok: true, type: ACTION_TYPE, result: history };
  }
  if (operation === 'turn' && payload.taskAgentRuntime != null) {
    try { materializeTaskAgentRuntime(taskId, payload.taskAgentRuntime); }
    catch (error) { return { ok: false, type: ACTION_TYPE, error: error instanceof Error ? error.message : String(error) }; }
  }
  if (operation === 'options') {
    let cwd: string;
    try { cwd = resolvePiCwd(taskId, String(payload.cwdRepo ?? ''), String(payload.cwdPath ?? '.')); }
    catch (error) { return { ok: false, type: ACTION_TYPE, error: error instanceof Error ? error.message : String(error) }; }
    const skills = await probePiSkills(taskId, cwd);
    return { ok: true, type: ACTION_TYPE, result: { interactive: false, commands: [{ name: 'compact', description: '压缩当前对话' }, { name: 'stop', description: '停止当前运行' }], skills, plugins: [], models: [], currentModel: 'default', mentionKinds: ['skill', 'chat', 'user'], resourceKinds: ['image'], resourceLimits: { maxCountPerTurn: 4, maxBytesPerResource: 10 * 1024 * 1024, acceptedMimeTypes: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] } } };
  }
  if (operation === 'command') {
    const command = String(payload.command ?? '');
    if (command === 'compact') return await startPiCompaction(payload, actionId);
    if (command !== 'stop') return { ok: false, type: ACTION_TYPE, error: `${ACTION_TYPE}: unsupported command: ${command}` };
    const active = activeTurns.get(chatId);
    if (!active || (sessionId && active.sessionId !== sessionId)) {
      const starting = startingTurns.get(chatId);
      if (!starting || (sessionId && starting.sessionId !== sessionId)) return { ok: true, type: ACTION_TYPE, result: { interrupted: false } };
      starting.interrupted = true;
      return { ok: true, type: ACTION_TYPE, result: { interrupted: true } };
    }
    active.interrupted = true;
    active.child.stdin?.write(`${JSON.stringify({ id: 'weacon-abort', type: 'abort' })}\n`);
    setTimeout(() => { if (activeTurns.get(chatId) === active) stopPiProcessTree(active.child); }, 2_000).unref();
    return { ok: true, type: ACTION_TYPE, result: { interrupted: true } };
  }
  if (operation !== 'turn') return { ok: false, type: ACTION_TYPE, error: `${ACTION_TYPE}: unsupported operation` };
  const probe = contextProbes.get(chatId);
  if (probe) {
    contextProbes.delete(chatId);
    contextProbeTasks.delete(chatId);
    stopPiProcessTree(probe);
  }
  let text = String(payload.text ?? '');
  const requirementSystemPrompt = String(payload.requirementSystemPrompt ?? '').trim();
  if (!sessionId) return { ok: false, type: ACTION_TYPE, error: `${ACTION_TYPE}: missing sessionId` };
  if (payload.subagentRequestId && !locateSession(taskId, sessionId)) return { ok: false, type: ACTION_TYPE, error: 'subagent_session_missing' };
  if (activeTurns.has(chatId) || startingTurns.has(chatId)) return { ok: false, type: ACTION_TYPE, error: `${ACTION_TYPE}: chat already has an active turn` };
  let cwd: string;
  try { cwd = resolvePiCwd(taskId, String(payload.cwdRepo ?? ''), String(payload.cwdPath ?? '.')); }
  catch (error) { return { ok: false, type: ACTION_TYPE, error: error instanceof Error ? error.message : String(error) }; }
  let resources: Array<{ descriptor: ChatResourceDescriptor; absolutePath: string }> = [];
  try {
    text = prependChatSessionMentions(text, payload.mentions, { taskId, chatId });
    resources = resolveChatResources(chatId, payload.resources);
    if (!text.trim() && resources.length === 0) throw new Error('message must contain text or an attachment');
    const skillNames = (Array.isArray(payload.mentions) ? payload.mentions : []).flatMap((raw) => {
      const mention = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
      return mention.kind === 'skill' && typeof mention.name === 'string' ? [mention.name] : [];
    });
    if (skillNames.length > 0) text = `${skillNames.map((name) => `/skill:${name}`).join('\n')}\n\n${text}`;
  } catch (error) {
    return { ok: false, type: ACTION_TYPE, error: error instanceof Error ? error.message : String(error) };
  }
  const settings = record(payload.settings);
  const planMode = settings.collaborationMode === 'plan';
  const fullAccess = payload.fullAccess !== false;
  const args = ['--mode', 'rpc', fullAccess ? '--approve' : '--no-approve', '--session-dir', sessionDir(taskId)];
  const weaconModel = configuredWeaconModel(taskId);
  if (weaconModel) args.push('--provider', 'weacon', '--model', weaconModel);
  if (planMode || !fullAccess) {
    args.push('--tools', payload.subagentEnabled === true ? 'read,grep,find,ls,dispatch_subagent,resume_subagent' : 'read,grep,find,ls');
  }
  if (payload.subagentEnabled === true) args.push('--extension', fileURLToPath(new URL('../pi-subagent-extension.js', import.meta.url)));
  const messageId = chatMessageId(payload);
  if (messageId || actionId) args.push('--extension', fileURLToPath(new URL('../pi-message-attribution-extension.js', import.meta.url)));
  const sessionFile = ensureSession(taskId, sessionId, cwd);
  args.push('--session', sessionFile);
  const images = resources.map(({ descriptor, absolutePath }) => ({
    type: 'image',
    data: fs.readFileSync(absolutePath).toString('base64'),
    mimeType: descriptor.mimeType,
  }));
  const starting = { sessionId, taskId, interrupted: false };
  if (activeTurns.has(chatId) || startingTurns.has(chatId)) return { ok: false, type: ACTION_TYPE, error: `${ACTION_TYPE}: chat already has an active turn` };
  startingTurns.set(chatId, starting);
  admitChatCreationTurn(chatId, actionId);
  activateBotContext(taskId, chatId, 'pi', payload.botContext, actionId, cwd);
  let piHome: string;
  try {
    const systemPrompt = await chatTurnSystemPrompt({ taskId, chatId, provider: 'pi', resume: payload.resume === true,
      sessionId, requirementSystemPrompt, turnContext: payload.turnContext });
    args.push('--append-system-prompt', [piCollaborationPrompt(planMode), systemPrompt].filter(Boolean).join('\n\n'));
    piHome = await ensurePiRuntimeReady(taskId);
  }
  catch (error) {
    if (startingTurns.get(chatId) === starting) startingTurns.delete(chatId);
    return { ok: false, type: ACTION_TYPE, error: starting.interrupted ? '当前对话已终止' : `Pi initialization failed: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (startingTurns.get(chatId) === starting) startingTurns.delete(chatId);
  if (starting.interrupted) return { ok: false, type: ACTION_TYPE, error: '当前对话已终止' };
  const subagentContext = payload.subagentEnabled === true ? createSubagentContext(taskId, chatId, 'pi', payload) : null;
  const { WEACON_AUTH: _bindingCredential, ...safeEnv } = process.env;
  assertTemporaryChatActive();
  const child = spawn('pi', args, {
    cwd,
    detached: process.platform !== 'win32',
    env: { ...safeEnv, ...taskContextEnv(taskId, 'pi', chatId), ...subagentContext?.env, PI_CODING_AGENT_DIR: piHome,
      WEACON_CLIENT_MESSAGE_ID: messageId ?? '', WEACON_PI_ACTION_ID: actionId ?? '' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  journalTemporaryProcess(child, taskId);
  const active = { child, sessionId, taskId, actionId, interrupted: false };
  activeTurns.set(chatId, active);
  {
    const weaconUrl = process.env.WEACON_URL;
    let seq = 0;
    let spawnError: Error | null = null;
    const report = (stage: string, extra: Record<string, unknown>) => weaconUrl ? sendCallback(weaconUrl, { actionId, actionType: ACTION_TYPE, stage, payload: { chatId, taskId, sessionId, seq: seq++, protocol: 'pi-rpc-v1', ...extra } }) : Promise.resolve(false);
    // Register every child listener synchronously. A missing/broken `pi` binary
    // can emit `error` before an awaited network callback completes.
    void report('started', { cwd, text, messageId, subagentFullAccess: fullAccess, resources: resources.map(({ descriptor }) => descriptor) });
    let stdoutBuffer = '';
    let finalAnswer: string | undefined;
    let settled = false;
    let lastAssistant: Record<string, unknown> | undefined;
    let rpcError: string | undefined;
    let statsTimeout: NodeJS.Timeout | undefined;
    const initTimeout = setTimeout(() => {
      rpcError = '等待 Pi 初始化超时。';
      stopPiProcessTree(child);
    }, 10_000);
    initTimeout.unref();
    const writeCommand = (command: Record<string, unknown>) => child.stdin?.write(`${JSON.stringify(command)}\n`);
    const decoder = new StringDecoder('utf8');
    const processLine = (line: string) => {
      try {
        const piEvent = JSON.parse(line) as Record<string, unknown>;
        const message = record(piEvent.message);
        if (piEvent.type === 'message_end' && message.role === 'assistant') {
          // A failed attempt may still be retried before agent_settled.
          lastAssistant = message;
          finalAnswer = piFinalAnswer(piEvent) ?? finalAnswer;
        }
        const event = platformEventFromPi(piEvent);
        if (event) void report('progress', { event });
        if (piEvent.type === 'agent_settled' && !settled) {
          settled = true;
          writeCommand({ id: 'weacon-stats', type: 'get_session_stats' });
          statsTimeout = setTimeout(() => {
            rpcError = '获取 Pi 上下文用量超时。';
            stopPiProcessTree(child);
          }, 5_000);
          statsTimeout.unref();
        }
        if (piEvent.type === 'response' && piEvent.id === 'weacon-state' && piEvent.success === true) {
          clearTimeout(initTimeout);
          writeCommand({ id: 'weacon-prompt', type: 'prompt', message: piAttachmentPrompt(text, resources), images });
        }
        if (piEvent.type === 'response' && piEvent.id === 'weacon-state' && piEvent.success === false) {
          clearTimeout(initTimeout);
          rpcError = piErrorText(piEvent.error) ?? '无法获取 Pi 运行状态。';
          stopPiProcessTree(child);
        }
        if (piEvent.type === 'response' && piEvent.id === 'weacon-prompt' && piEvent.success === false) {
          rpcError = piErrorText(piEvent.error) ?? 'Pi 未能接收本轮请求。';
          stopPiProcessTree(child);
        }
        if (piEvent.type === 'response' && piEvent.id === 'weacon-stats') {
          if (statsTimeout) clearTimeout(statsTimeout);
          if (piEvent.success === true) {
            const contextEvent = piContextEventFromStats(record(piEvent.data));
            if (contextEvent) void report('progress', { event: contextEvent });
          } else rpcError = piErrorText(piEvent.error) ?? '无法获取 Pi 上下文用量。';
          stopPiProcessTree(child);
        }
      } catch { /* stderr covers malformed output */ }
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuffer += decoder.write(chunk);
      for (;;) {
        const newline = stdoutBuffer.indexOf('\n');
        if (newline < 0) break;
        processLine(stdoutBuffer.slice(0, newline).replace(/\r$/, ''));
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => void report('progress', { stream: 'stderr', text: chunk.toString('utf8') }));
    child.once('error', (error) => { spawnError = error; });
    child.once('spawn', () => writeCommand({ id: 'weacon-state', type: 'get_state' }));
    child.once('close', (code) => {
      subagentContext?.dispose();
      clearTimeout(initTimeout);
      if (statsTimeout) clearTimeout(statsTimeout);
      stdoutBuffer += decoder.end();
      if (stdoutBuffer) processLine(stdoutBuffer);
      if (activeTurns.get(chatId) === active) activeTurns.delete(chatId);
      const interrupted = active.interrupted || lastAssistant?.stopReason === 'aborted';
      const assistantError = lastAssistant && piAssistantFailure(lastAssistant);
      const cleanExit = settled && (code === 0 || code === 143 || code === null);
      const error = interrupted ? '当前对话已终止'
        : assistantError ?? rpcError ?? spawnError?.message
          ?? (!cleanExit ? `pi exited with code ${code}` : !lastAssistant ? PI_EMPTY_REPLY : undefined);
      const ok = !error;
      logMsg(actionId, ACTION_TYPE, ok ? 'pi turn done' : 'pi turn failed', { taskId, chatId, code, interrupted }, ok ? 'info' : 'error');
      void report(ok ? 'chat-done' : 'chat-failed', { ok, answer: ok ? finalAnswer : undefined, interrupted: interrupted || undefined, error });
    });
  }
  return { ok: true, type: ACTION_TYPE, result: { started: true, sessionId } };
}

async function startPiCompaction(payload: Record<string, unknown>, actionId?: string): Promise<ActionResult> {
  const taskId = String(payload.taskId ?? '').trim();
  const chatId = String(payload.chatId ?? '').trim();
  const sessionId = String(payload.sessionId ?? '').trim();
  if (!taskId || !chatId || !sessionId) return { ok: false, type: ACTION_TYPE, error: `${ACTION_TYPE}: compact requires taskId/chatId/sessionId` };
  if (activeTurns.has(chatId) || startingTurns.has(chatId)) return { ok: false, type: ACTION_TYPE, error: `${ACTION_TYPE}: chat already has an active turn` };
  let cwd: string;
  try { cwd = resolvePiCwd(taskId, String(payload.cwdRepo ?? ''), String(payload.cwdPath ?? '.')); }
  catch (error) { return { ok: false, type: ACTION_TYPE, error: error instanceof Error ? error.message : String(error) }; }
  const sessionFile = locateSession(taskId, sessionId);
  if (!sessionFile) return { ok: false, type: ACTION_TYPE, error: `${ACTION_TYPE}: session not found` };
  const starting = { sessionId, taskId, interrupted: false };
  startingTurns.set(chatId, starting);
  let piHome: string;
  try { piHome = await ensurePiRuntimeReady(taskId); }
  catch (error) {
    if (startingTurns.get(chatId) === starting) startingTurns.delete(chatId);
    return { ok: false, type: ACTION_TYPE, error: starting.interrupted ? '当前对话已终止' : `Pi initialization failed: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (startingTurns.get(chatId) === starting) startingTurns.delete(chatId);
  if (starting.interrupted) return { ok: false, type: ACTION_TYPE, error: '当前对话已终止' };
  assertTemporaryChatActive();
  const child = spawn('pi', ['--mode', 'rpc', '--no-approve', '--session-dir', sessionDir(taskId), '--session', sessionFile], {
    cwd,
    detached: process.platform !== 'win32',
    env: { ...process.env, PI_CODING_AGENT_DIR: piHome },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  journalTemporaryProcess(child, taskId);
  const active = { child, sessionId, taskId, interrupted: false };
  activeTurns.set(chatId, active);
  const weaconUrl = process.env.WEACON_URL;
  let seq = 0;
  let succeeded = false;
  let statsRequested = false;
  let statsTimeout: NodeJS.Timeout | undefined;
  let responseError = '';
  const report = (stage: string, extra: Record<string, unknown>) => weaconUrl ? sendCallback(weaconUrl, { actionId, actionType: ACTION_TYPE, stage, payload: { chatId, taskId, sessionId, seq: seq++, protocol: 'pi-rpc-v1', operation: 'compact', ...extra } }) : Promise.resolve(false);
  void report('started', { cwd, text: '' });
  let buffer = '';
  const processLine = (line: string) => {
    try {
      const value = JSON.parse(line) as Record<string, unknown>;
      if (value.type === 'response' && value.id === 'weacon-compact') {
        succeeded = value.success === true;
        responseError = typeof value.error === 'string' ? value.error : '';
        if (!succeeded) stopPiProcessTree(child);
        return;
      }
      const event = platformEventFromPi(value);
      if (event) void report('progress', { event });
      if (value.type === 'compaction_end') {
        succeeded = value.aborted !== true && !value.errorMessage;
        if (succeeded && !statsRequested) {
          statsRequested = true;
          child.stdin?.write(`${JSON.stringify({ id: 'weacon-compact-stats', type: 'get_session_stats' })}\n`);
          statsTimeout = setTimeout(() => {
            succeeded = false;
            responseError = 'Pi context stats timed out';
            stopPiProcessTree(child);
          }, 5_000);
          statsTimeout.unref();
        } else if (!succeeded) stopPiProcessTree(child);
      }
      if (value.type === 'response' && value.id === 'weacon-compact-stats') {
        if (statsTimeout) clearTimeout(statsTimeout);
        if (value.success === true) {
          const contextEvent = piContextEventFromStats(record(value.data));
          if (contextEvent) void report('progress', { event: contextEvent });
        } else {
          succeeded = false;
          responseError = typeof value.error === 'string' ? value.error : 'Pi context stats failed';
        }
        stopPiProcessTree(child);
      }
    } catch { /* malformed protocol lines are ignored; close reports failure */ }
  };
  child.stdout?.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) break;
      processLine(buffer.slice(0, newline).replace(/\r$/, ''));
      buffer = buffer.slice(newline + 1);
    }
  });
  child.stderr?.on('data', (chunk: Buffer) => void report('progress', { stream: 'stderr', text: chunk.toString('utf8') }));
  child.once('error', (error) => { responseError = error.message; });
  child.once('spawn', () => child.stdin?.write(`${JSON.stringify({ id: 'weacon-compact', type: 'compact' })}\n`));
  child.once('close', () => {
    if (statsTimeout) clearTimeout(statsTimeout);
    if (activeTurns.get(chatId) === active) activeTurns.delete(chatId);
    const ok = succeeded && !active.interrupted;
    void report(ok ? 'chat-done' : 'chat-failed', { ok, interrupted: active.interrupted || undefined, error: ok ? undefined : active.interrupted ? '当前对话已终止' : responseError || 'Pi context compaction failed' });
  });
  return { ok: true, type: ACTION_TYPE, result: { started: true, sessionId, operation: 'compact' } };
}

export function interruptAllPiTurns(): void {
  for (const starting of startingTurns.values()) starting.interrupted = true;
  for (const active of activeTurns.values()) {
    active.interrupted = true;
    active.child.stdin?.write(`${JSON.stringify({ id: 'weacon-shutdown-abort', type: 'abort' })}\n`);
    setTimeout(() => stopPiProcessTree(active.child), 2_000).unref();
  }
  for (const probe of contextProbes.values()) stopPiProcessTree(probe);
  contextProbes.clear();
  contextProbeTasks.clear();
}

export function interruptPiTurnsForTask(taskId: string): void {
  for (const starting of startingTurns.values()) {
    if (starting.taskId === taskId) starting.interrupted = true;
  }
  for (const active of activeTurns.values()) {
    if (active.taskId !== taskId) continue;
    active.interrupted = true;
    active.child.stdin?.write(`${JSON.stringify({ id: 'weacon-task-delete-abort', type: 'abort' })}\n`);
    setTimeout(() => stopPiProcessTree(active.child), 2_000).unref();
  }
  for (const [chatId, probe] of contextProbes) {
    if (contextProbeTasks.get(chatId) !== taskId) continue;
    contextProbes.delete(chatId);
    contextProbeTasks.delete(chatId);
    stopPiProcessTree(probe);
  }
}

export function listActivePiChatIds(): string[] {
  return [...new Set([...startingTurns.keys(), ...activeTurns.keys()])];
}

export function interruptPiTurnForChat(taskId: string, chatId: string): void {
  const starting = startingTurns.get(chatId);
  if (starting?.taskId === taskId) starting.interrupted = true;
  const turn = activeTurns.get(chatId);
  if (turn?.taskId === taskId) { turn.interrupted = true; stopPiProcessTree(turn.child); }
  if (contextProbeTasks.get(chatId) === taskId) {
    const child = contextProbes.get(chatId);
    if (child) stopPiProcessTree(child);
    contextProbes.delete(chatId); contextProbeTasks.delete(chatId);
  }
}
