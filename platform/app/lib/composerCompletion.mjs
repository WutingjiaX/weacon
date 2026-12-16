/** Completion uses only text before the caret; existing suffixes are never queries. */
export function composerTrigger(text, caret, allowDollar = false) {
  const end = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, end);
  const mentionPattern = allowDollar ? /([@$])([^\s@$]*)$/ : /(@)([^\s@]*)$/;
  // Once a reference or model query starts, its slashes are path/ID separators.
  const model = before.match(/\/model[ \t]+((?:[^\s@/$][^\s@$]*)?)$/);
  if (model && !mentionPattern.test(before.slice(0, model.index))) {
    const start = model.index;
    return { type: 'model', query: model[1].toLocaleLowerCase(), start, end };
  }
  const mention = before.match(mentionPattern);
  if (mention) {
    return { type: 'mention', marker: mention[1], query: mention[2], start: mention.index, end };
  }
  const match = before.match(/\/([^\s@/$]*)$/);
  if (!match) return null;
  return {
    type: 'slash',
    marker: '/',
    query: match[1].toLocaleLowerCase(),
    start: match.index,
    end,
  };
}

/** Replace the active range and preserve both sides, including reference boundaries. */
export function replaceComposerTrigger(text, trigger, value) {
  const prefix = text.slice(0, trigger.start);
  const separator = value.startsWith('@') && /[\w@:/-]$/.test(prefix) ? ' ' : '';
  return {
    text: `${prefix}${separator}${value}${text.slice(trigger.end)}`,
    caret: prefix.length + separator.length + value.length,
  };
}
