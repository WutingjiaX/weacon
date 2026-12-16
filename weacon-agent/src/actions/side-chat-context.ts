import fs from 'node:fs';
import { assertTemporaryChatActive, currentTemporaryChatScope, readOrdinaryChatReference, readTemporaryChat } from './temporary-chat.js';
import { claudeHomeForSession, codexHomeForSession, traexHomeForSession, piHomeForSession } from './provider-homes.js';
import { locateClaudeSessionFile, locateCodexSessionFile, locateTraexSessionFile } from './session-history.js';
import { locatePiSessionFile } from '../local-chats/native-pi.js';
import { locateDshHome, locateDshSessionDirectory } from '../dsh/transfer.js';

export type SideChatProvider = 'claude-code' | 'codex' | 'traex' | 'pi' | 'dsh';

/** Resolve the ordinary parent's native record outside the temporary Home.
 * The Platform supplies identity and complete prompt templates, never a path or
 * the parent's full transcript. Business wording belongs entirely to Platform. */
export function sideChatSystemPrompt(taskId: string, chatId: string, provider: SideChatProvider): string {
  const scope = currentTemporaryChatScope();
  if (!scope) return '';
  assertTemporaryChatActive();
  if (scope.taskId !== taskId || scope.chatId !== chatId
    || readTemporaryChat(taskId, scope.mainChatId)?.provider !== provider) throw new Error('side chat context scope mismatch');
  const templates = scope.systemPrompt;
  if (!templates || !Object.values(templates).some(Boolean)) return '';
  let prompt: string;
  if (scope.mainChatId === undefined || scope.mainSessionId === undefined) {
    prompt = templates.unavailable;
  } else if (scope.mainSessionId === null) {
    prompt = templates.noSession;
  } else {
    const sessionId = scope.mainSessionId;
    const native = readOrdinaryChatReference(taskId, scope.mainChatId, () => {
      if (provider === 'claude-code') return locateClaudeSessionFile(sessionId, claudeHomeForSession(taskId, sessionId));
      if (provider === 'codex') return locateCodexSessionFile(sessionId, codexHomeForSession(taskId, sessionId));
      if (provider === 'traex') return locateTraexSessionFile(sessionId, traexHomeForSession(taskId, sessionId));
      if (provider === 'pi') return locatePiSessionFile(sessionId, piHomeForSession(taskId, sessionId));
      const home = locateDshHome(taskId, sessionId);
      return home ? locateDshSessionDirectory(home, sessionId) : null;
    });
    // JSON quoting keeps paths with spaces/newlines distinct from prompt text.
    prompt = native
      ? templates.available.replaceAll('{{mainSessionPath}}', () => JSON.stringify(fs.realpathSync(native)))
      : templates.notFound;
  }
  assertTemporaryChatActive();
  return prompt ? ['<weacon-side-chat-context>', prompt, '</weacon-side-chat-context>'].join('\n') : '';
}

/** Compatibility for native CLIs without developer-item injection. */
export function prependSideChatFallback(text: string, prompt?: string): string {
  return prompt ? `<system-context>\n${prompt}\n</system-context>\n\n${text}` : text;
}
