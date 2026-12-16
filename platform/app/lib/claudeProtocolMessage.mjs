function decodeXmlText(value) {
  return String(value ?? '')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&');
}

function tagValue(text, name) {
  const match = text.match(new RegExp(`<${name}>([\\s\\S]*?)<\\/${name}>`, 'i'));
  return match ? decodeXmlText(match[1]).trim() : '';
}

function containsOnlyTags(text, names) {
  let remainder = text.trim();
  for (const name of names) {
    remainder = remainder.replace(new RegExp(`<${name}>[\\s\\S]*?<\\/${name}>`, 'i'), '');
  }
  return remainder.trim() === '';
}

/**
 * Match a slash-command envelope with the Skill context that Claude injects
 * immediately afterwards. Built-in commands use the same envelope, so the
 * Skill directory is the durable discriminator instead of a command-name
 * allowlist.
 */
export function claudeSkillCommandPrompt(command, skill) {
  if (!command || !skill || typeof command.name !== 'string') return null;
  const commandName = command.name.trim();
  const skillDirectory = String(skill.baseDirectory ?? '').split('/').filter(Boolean).at(-1);
  const commandLeaf = commandName.replace(/^\//, '').split(':').at(-1);
  if (!commandName.startsWith('/') || !skillDirectory || commandLeaf !== skillDirectory) return null;
  return {
    name: commandName,
    text: typeof command.args === 'string' ? command.args : '',
  };
}

/** Identify a user-entered Skill invocation from the current composer catalog. */
export function claudeSkillMentionForPrompt(text, commands) {
  if (typeof text !== 'string' || !Array.isArray(commands)) return null;
  const match = text.match(/^\s*\/([^\s]+)(?=\s|$)/);
  if (!match) return null;
  const command = commands.find((item) => (
    item
    && item.name === match[1]
    && (item.source === 'skill' || item.source === 'plugin')
  ));
  if (!command) return null;
  return { kind: 'skill', name: command.name, token: `/${command.name}` };
}

/** Remove an explicitly identified Skill prefix while retaining its arguments. */
export function parseClaudeNamedSkillPrompt(text, skillName) {
  if (typeof text !== 'string' || typeof skillName !== 'string') return null;
  const normalizedName = `/${skillName.replace(/^\//, '')}`;
  const match = text.match(/^\s*(\/[^\s]+)(?=\s|$)\s*/);
  if (!match || match[1] !== normalizedName) return null;
  return { name: normalizedName, text: text.slice(match[0].length) };
}

/**
 * Claude Code persists slash commands as a small XML envelope. Keep the
 * protocol markup out of user bubbles and expose the two user-facing fields.
 */
export function parseClaudeCommandMessage(text) {
  if (
    typeof text !== 'string'
    || !text.includes('<command-')
    || !containsOnlyTags(text, ['command-message', 'command-name', 'command-args'])
  ) return null;
  const name = tagValue(text, 'command-name');
  const message = tagValue(text, 'command-message');
  const args = tagValue(text, 'command-args');
  if (!name && !message) return null;
  return {
    name: name || message,
    message: `${message || name}${args ? ` ${args}` : ''}`,
    args,
  };
}

/**
 * Normalize Claude Code's system/local_command history-only records.
 * @returns {{ kind: 'command', name: string, message: string, args?: string } | { kind: 'output', text: string } | null}
 */
export function parseClaudeLocalCommand(text) {
  if (typeof text !== 'string') return null;
  const content = text.trim();
  if (!content) return null;
  const stdout = content.match(/^<local-command-stdout>([\s\S]*)<\/local-command-stdout>$/i);
  if (stdout) return { kind: 'output', text: decodeXmlText(stdout[1]).trim() };
  const envelope = parseClaudeCommandMessage(content);
  if (envelope) return { kind: 'command', ...envelope };
  const raw = content.match(/^(\/\S+)(?:\s+([\s\S]*))?$/);
  if (raw) return { kind: 'command', name: raw[1], message: raw[2]?.trim() || raw[1] };
  return { kind: 'output', text: content };
}

/**
 * Background Task completion is emitted by Claude as a protocol-level user
 * message even though its visible author is the agent. Return only the useful
 * conclusion; bookkeeping fields remain hidden from the conversation.
 */
export function parseClaudeTaskNotification(text) {
  if (
    typeof text !== 'string'
    || !/^\s*<task-notification>[\s\S]*<\/task-notification>\s*$/i.test(text)
  ) return null;
  const toolUseId = tagValue(text, 'tool-use-id');
  const status = tagValue(text, 'status');
  const summary = tagValue(text, 'summary');
  const result = tagValue(text, 'result');
  if (!status && !summary && !result) return null;
  return {
    toolUseId,
    status: status || 'completed',
    summary,
    result: result || summary || 'Subagent 已结束。',
  };
}

export function claudeToolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => item && typeof item === 'object' && typeof item.text === 'string' ? item.text : '')
      .filter(Boolean)
      .join('\n');
  }
  return content == null ? '' : JSON.stringify(content, null, 2);
}

/** Normalize Claude message content across live stream and persisted formats. */
export function normalizeClaudeMessageContent(content) {
  if (Array.isArray(content)) return content;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return [];
}

/** Claude's immediate acknowledgement is not the background agent's result. */
export function isClaudeAsyncAgentLaunchResult(content) {
  return /^Async agent launched successfully\./.test(claudeToolResultText(content).trim());
}

export function selectLatestTurnSubagents(messages) {
  const subagents = messages.filter((item) => item.kind === 'subagent');
  const latestUser = messages.findLast((item) => item.kind === 'user' || (item.kind === 'command' && item.role === 'user'));
  const latestTurnKey = latestUser?.turnKey ?? subagents.at(-1)?.turnKey;
  return latestTurnKey ? subagents.filter((item) => item.turnKey === latestTurnKey) : [];
}

export function finishRunningSubagents(subagents, status) {
  for (const subagent of subagents) {
    if (subagent.status === 'running') subagent.status = status;
  }
}
