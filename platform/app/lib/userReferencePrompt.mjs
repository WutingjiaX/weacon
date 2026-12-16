const USER_TAG = /^\s*<weacon-user-sessions\s+([^>]*)>([\s\S]*?)<\/weacon-user-sessions>\s*/;
const INSTRUCTIONS_TAG = /^\s*<weacon-user-sessions-instructions>[\s\S]*?<\/weacon-user-sessions-instructions>\s*/;
const ATTRIBUTES = /([a-z-]+)="([^"]*)"/g;
const decodeXml = (value) => value.replaceAll('&quot;', '"').replaceAll('&gt;', '>').replaceAll('&lt;', '<').replaceAll('&amp;', '&');

/** Parse platform-owned leading wrappers without hiding ordinary user text. */
export function parseLeadingUserSessionPrompt(value) {
  const instructions = value.match(INSTRUCTIONS_TAG);
  if (instructions) return { text: value.slice(instructions[0].length), reference: null };
  const match = value.match(USER_TAG);
  if (!match) return null;
  const attributes = Object.fromEntries([...match[1].matchAll(ATTRIBUTES)].map((item) => [item[1], decodeXml(item[2])]));
  return {
    text: value.slice(match[0].length),
    reference: { userId: attributes['user-id'] ?? '', name: attributes.name || attributes['user-name'] || attributes['user-id'] || '用户', referenceId: attributes['reference-id'] ?? '', path: decodeXml(match[2]).trim() },
  };
}

export function userSessionDisplayText(text, references) {
  let result = text;
  for (const reference of references) {
    if (!reference.userId) continue;
    const escaped = reference.userId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    result = result.replace(new RegExp(`(^|[^\\w@:/-])@user:${escaped}(?=$|[^\\w@/.-])`, 'g'), (_token, leading) => `${leading}@${reference.name}`);
  }
  return result;
}
