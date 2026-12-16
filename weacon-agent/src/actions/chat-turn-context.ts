import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { tasksRoot } from '../identity.js';
import { botContextSkillPrompt } from '../bot-context-runtime.js';
import { locateCodexSessionFile, locateTraexSessionFile } from './session-history.js';
import { sideChatSystemPrompt } from './side-chat-context.js';
import { isTemporaryChatScope } from './temporary-chat.js';

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function field(value: unknown): string {
  if (value == null || value === '') return '（未登记）';
  if (typeof value !== 'string' || value.length > 1024) throw new Error('invalid turnContext identity');
  return value.trim().replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('\r', '&#13;').replaceAll('\n', '&#10;');
}

/** Only identity facts belong here; operation permissions remain separate. */
export function turnContextPrompt(value: unknown): string {
  const context = record(value);
  if (context.version !== 1) throw new Error('unsupported turnContext version');
  const actor = record(context.actor);
  let identity: string[];
  if (actor.kind === 'user') {
    if (typeof actor.ssoId !== 'string' || !actor.ssoId.trim()) throw new Error('missing turnContext SSO ID');
    identity = [
      `本轮发起人 SSO ID：${field(actor.ssoId)}`,
      `本轮发起人姓名：${field(actor.name)}`,
      `本轮发起人邮箱：${field(actor.email)}`,
    ];
  } else if (actor.kind === 'app') {
    if (typeof actor.id !== 'string' || !actor.id.trim()) throw new Error('missing turnContext app ID');
    identity = [`本轮发起主体：第三方飞书 Bot（${field(actor.id)}）`];
  } else if (actor.kind === 'automation') identity = ['本轮发起主体：平台自动任务'];
  else if (actor.kind === 'unknown') identity = ['本轮发起人：未识别'];
  else throw new Error('invalid turnContext actor kind');
  return ['<weacon-turn-context authority="platform">', ...identity, '</weacon-turn-context>'].join('\n');
}

/** thread/resume overrides can be ignored by an already loaded thread. Append
 * a developer item to model-visible history immediately before the user turn. */
const legacyContextServers = new WeakSet<object>();

export async function injectTurnContext(
  appServer: { request(method: string, params: unknown): Promise<unknown> },
  threadId: string, context: unknown, botSkillPrompt = '', sidePrompt = '',
): Promise<string | undefined> {
  if (context === undefined && !botSkillPrompt && !sidePrompt) return;
  const prompt = [context === undefined ? '' : turnContextPrompt(context), botSkillPrompt, sidePrompt].filter(Boolean).join('\n\n');
  if (legacyContextServers.has(appServer)) return sidePrompt || undefined;
  try {
    await appServer.request('thread/inject_items', {
      threadId,
      items: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: prompt }] }],
    });
  } catch (error) {
    if (record(error).code === -32601 || /unknown variant.*thread\/inject_items|method not found|unknown method/i.test(String(error))) {
      legacyContextServers.add(appServer);
      console.warn('[weacon-agent] Provider CLI lacks thread/inject_items; continuing with legacy conversation context');
      return sidePrompt || undefined;
    }
    throw error;
  }
}

export function withoutTurnIdentity(prompt: string): string {
  return prompt.replace(/<user-bot-initiator>[\s\S]*?<\/user-bot-initiator>/g, '')
    .replace(/<weacon-side-chat-context>[\s\S]*?<\/weacon-side-chat-context>/g, '')
    .replace(/<weacon-turn-context\b[^>]*>[\s\S]*?<\/weacon-turn-context>/g, '').trim();
}

/** Native app-server histories preserve the original developer instructions,
 * including Bot authorization rules. Recover them before replacing that slot. */
async function nativeSystemPrompt(provider: string, sessionId: string, home: string): Promise<string> {
  const file = provider === 'codex' ? locateCodexSessionFile(sessionId, home)
    : provider === 'traex' ? locateTraexSessionFile(sessionId, home) : null;
  if (!file) return '';
  const input = fs.createReadStream(file, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  const prompts: string[] = [];
  try {
    for await (const line of lines) {
      let row: Record<string, unknown>;
      try { row = record(JSON.parse(line)); } catch { continue; }
      const item = record(row.payload);
      if (row.type !== 'response_item' || item.type !== 'message') continue;
      if (item.role === 'user') break;
      if (item.role !== 'developer') continue;
      const text = (Array.isArray(item.content) ? item.content : []).map((part) => record(part).text)
        .filter((part): part is string => typeof part === 'string').join('\n');
      if (text) prompts.push(withoutTurnIdentity(text));
    }
  } finally { lines.close(); input.destroy(); }
  return prompts.join('\n\n');
}

export function chatSystemPromptSnapshotFile(taskId: string, chatId: string, provider: string): string {
  for (const id of [taskId, chatId, provider]) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) throw new Error('invalid turnContext task/chat/provider ID');
  }
  return path.join(tasksRoot(), taskId, 'sessions', 'weacon-prompts', `${provider}-${chatId}.json`);
}

export async function chatTurnSystemPrompt(input: Parameters<typeof baselineSystemPrompt>[0]): Promise<string | undefined> {
  const baseline = await baselineSystemPrompt(input);
  return [baseline, botContextSkillPrompt(input.taskId, input.chatId), input.provider === 'antigravity' ? '' : sideChatSystemPrompt(input.taskId, input.chatId, input.provider)].filter(Boolean).join('\n\n') || undefined;
}

async function baselineSystemPrompt(input: {
  taskId: string; chatId: string; provider: 'codex' | 'traex' | 'claude-code' | 'pi' | 'dsh' | 'antigravity';
  resume: boolean; sessionId?: string; providerHome?: string;
  requirementSystemPrompt?: string; turnContext?: unknown;
}): Promise<string | undefined> {
  // Bot Chats resumed on the web still need their static Bot constraints when
  // adding the Skill catalog; replacing append instructions with only a catalog
  // would lose the original Bot policy on Providers that override this slot.
  const botRecall = Boolean(botContextSkillPrompt(input.taskId, input.chatId));
  const sideChat = isTemporaryChatScope();
  const replacesContext = input.provider === 'dsh';
  if (input.turnContext === undefined && !botRecall && !replacesContext && !sideChat) return input.resume ? undefined : input.requirementSystemPrompt || undefined;
  const identity = input.turnContext === undefined
    ? replacesContext ? turnContextPrompt({ version: 1, actor: { kind: 'unknown' } }) : ''
    : turnContextPrompt(input.turnContext);
  let baseline = withoutTurnIdentity(input.requirementSystemPrompt || '');
  const file = chatSystemPromptSnapshotFile(input.taskId, input.chatId, input.provider);
  if (input.resume && (identity || botRecall || sideChat)) {
    try {
      const saved = record(JSON.parse(await fs.promises.readFile(file, 'utf8')));
      if (typeof saved.prompt === 'string') baseline = withoutTurnIdentity(saved.prompt);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // Migrate the initial DSH adapter's snapshot, preserving static Bot and
      // requirement rules while discarding the first sender's identity.
      if (replacesContext) {
        const legacy = path.join(tasksRoot(), input.taskId, 'sessions', 'dsh', 'weacon', input.chatId, 'context.json');
        try {
          const saved = record(JSON.parse(await fs.promises.readFile(legacy, 'utf8')));
          if (typeof saved.prompt === 'string') baseline = withoutTurnIdentity(saved.prompt);
        } catch (failure) {
          if ((failure as NodeJS.ErrnoException).code !== 'ENOENT') throw failure;
        }
      }
    }
    if (!baseline && input.sessionId && input.providerHome) {
      baseline = await nativeSystemPrompt(input.provider, input.sessionId, input.providerHome);
    }
  }
  // Persist static requirement/Bot instructions; sender and side-path context
  // are regenerated for each turn and never enter this snapshot.
  if (baseline && (!input.resume || identity || botRecall || sideChat)) {
    await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await fs.promises.writeFile(temporary, JSON.stringify({ prompt: baseline }), { mode: 0o600, flag: 'wx' });
      await fs.promises.rename(temporary, file);
    } finally { await fs.promises.rm(temporary, { force: true }); }
  }
  return [baseline, identity].filter(Boolean).join('\n\n');
}
