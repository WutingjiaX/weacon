const SKILL_BASE_DIRECTORY_PREFIX = 'Base directory for this skill:';

/**
 * Claude Code persists a loaded Skill as a protocol-level user message. It is
 * agent context, not a human prompt, so callers should render it on the agent
 * side of the conversation.
 */
export function parseClaudeSkillInjection(text) {
  const normalized = typeof text === 'string' ? text.trim() : '';
  if (!normalized.startsWith(SKILL_BASE_DIRECTORY_PREFIX)) return null;

  const firstLineEnd = normalized.indexOf('\n');
  const firstLine = firstLineEnd === -1 ? normalized : normalized.slice(0, firstLineEnd);
  const baseDirectory = firstLine.slice(SKILL_BASE_DIRECTORY_PREFIX.length).trim();
  if (!baseDirectory) return null;

  const content = firstLineEnd === -1 ? '' : normalized.slice(firstLineEnd + 1).trim();
  const heading = content.match(/^#\s+(.+)$/m)?.[1]?.trim();
  const directoryName = baseDirectory.split('/').filter(Boolean).at(-1);

  return {
    name: heading || directoryName || 'Skill',
    baseDirectory,
    content,
  };
}
