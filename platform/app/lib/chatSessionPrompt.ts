import { parseLeadingUserSessionPrompt, type UserSessionReference } from './userReferencePrompt.mjs';
import { parseClaudeNamedSkillPrompt } from './claudeProtocolMessage.mjs';
import { parseLeadingDevboxTargetPrompt, type DevboxTargetPrompt } from './chatDevboxTarget.mjs';

export interface ChatSessionReference {
  chatId: string;
  provider: string;
  source: string;
  title: string;
  path: string;
  subchatCount?: number;
}

const TAG_PATTERN = /^\s*<weacon-chat-session\s+([^>]*)>([\s\S]*?)<\/weacon-chat-session>\s*/;
const ATTRIBUTE_PATTERN = /([a-z-]+)="([^"]*)"/g;

function decodeXml(value: string): string {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<')
    .replaceAll('&amp;', '&');
}

export function parseChatSessionPrompt(value: string, skillName?: string): {
  text: string;
  references: ChatSessionReference[];
  userReferences: UserSessionReference[];
  devboxTarget?: DevboxTargetPrompt;
} {
  // Claude and legacy app-server adapters can put the first-turn context ahead
  // of the reference prefixes. Leave that format alone for other messages.
  const systemContext = value.match(/^\s*<system-context>\n[\s\S]*?\n<\/system-context>\s*/);
  let rest = systemContext ? value.slice(systemContext[0].length) : value;
  const references: ChatSessionReference[] = [];
  const userReferences: UserSessionReference[] = [];
  while (references.length + userReferences.length < 300) {
    const agentPrompt = rest.match(/^\s*<weacon-agent-instructions>\n[\s\S]*?\n<\/weacon-agent-instructions>\s*/);
    if (agentPrompt) { rest = rest.slice(agentPrompt[0].length); continue; }
    const userPrompt = parseLeadingUserSessionPrompt(rest);
    if (userPrompt) {
      if (userPrompt.reference) userReferences.push(userPrompt.reference);
      rest = userPrompt.text;
      continue;
    }
    const match = rest.match(TAG_PATTERN);
    if (!match) break;
    const attributes: Record<string, string> = {};
    for (const attribute of match[1].matchAll(ATTRIBUTE_PATTERN)) attributes[attribute[1]] = decodeXml(attribute[2]);
    references.push({
      chatId: attributes['chat-id'] ?? '',
      provider: attributes.provider ?? '',
      source: attributes.source ?? '',
      title: attributes.title || '会话',
      path: decodeXml(match[2]),
      ...(attributes.format === 'session-index' ? { subchatCount: Number(attributes['subchat-count']) || 0 } : {}),
    });
    rest = rest.slice(match[0].length);
  }
  const devboxTarget = parseLeadingDevboxTargetPrompt(rest);
  if (devboxTarget) rest = devboxTarget.text;
  else if (systemContext) {
    rest = value;
    references.length = 0;
    userReferences.length = 0;
  }
  const skillPrompt = skillName ? parseClaudeNamedSkillPrompt(rest, skillName) : null;
  return { text: skillPrompt?.text ?? rest.trimStart(), references, userReferences, ...(devboxTarget ? { devboxTarget } : {}) };
}
