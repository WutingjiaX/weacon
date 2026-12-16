export interface GroupMember {
  name: string;
  openId: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Protect source spans before replacing names. Matching against the original
// text preserves boundaries next to code, links and escaped punctuation.
function protectedSpans(markdown: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  // Backtick fence info strings cannot contain backticks: a same-line closing
  // run belongs to inline code. Also protect space/tab-indented code lines.
  // Chinese sentence punctuation ends a bare URL; explicit link destinations
  // are still protected in full by the balanced-parentheses branch below.
  const tokens = /^ {0,3}(`{3,})(?!`)[^`\n]*(?:\n|$)|^ {0,3}(~{3,})[^\n]*(?:\n|$)|^(?: {4}| {0,3}\t)[^\n]*|`+|<at\b[^>]*>[\s\S]*?<\/at\s*>|(?:[a-z][a-z\d+.-]*:\/\/|mailto:|www\.)[^\s<>，。！？、：；（）【】「」“”‘’]+|[\w.%+-]+@[\w.-]+\.[a-z]{2,}\b|\]\(|^ {0,3}\[[^\]\n]+\]:[^\n]*|\\@/gim;
  for (let match = tokens.exec(markdown); match; match = tokens.exec(markdown)) {
    const start = match.index;
    let end = tokens.lastIndex;
    if (match[1] || match[2]) {
      const fence = match[1] || match[2];
      const closing = new RegExp(`^ {0,3}${escapeRegExp(fence[0])}{${fence.length},}[ \\t]*(?:\\n|$)`, 'gm');
      closing.lastIndex = end;
      const found = closing.exec(markdown);
      end = found ? closing.lastIndex : markdown.length;
    } else if (match[0][0] === '`') {
      // Avoid a template literal here: the production minifier can turn \x60
      // back into a raw backtick and emit an invalid server bundle.
      const closing = new RegExp('(?<!\\x60)\\x60{' + match[0].length + '}(?!\\x60)', 'g');
      closing.lastIndex = end;
      end = closing.exec(markdown) ? closing.lastIndex : markdown.length;
    } else if (match[0] === '](') {
      let depth = 1;
      while (end < markdown.length && depth > 0) {
        const char = markdown[end++];
        if (char === '\\') end = Math.min(end + 1, markdown.length);
        else if (char === '(') depth++;
        else if (char === ')') depth--;
      }
    }
    spans.push([start, end]);
    tokens.lastIndex = end;
  }
  return spans;
}

export function renderCardMentions(markdown: string, members: GroupMember[]): {
  content: string; replaced: number; unresolved: string[];
} {
  const idsByName = new Map<string, Set<string>>();
  for (const member of members) {
    const name = member.name.trim();
    if (!name) continue;
    const ids = idsByName.get(name) ?? new Set<string>();
    ids.add(member.openId);
    idsByName.set(name, ids);
  }
  if (!idsByName.size || !markdown.includes('@')) return { content: markdown, replaced: 0, unresolved: [] };
  const names = [...idsByName.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp);
  const pattern = new RegExp(`(?<![A-Za-z0-9._%+@/\\\\-])@(${names.join('|')})(?=$|[\\s，。！？、：；,.!?;:()（）\\[\\]【】{}「」“”‘’"'*~])`, 'gu');
  const spans = protectedSpans(markdown);
  const unresolved = new Set<string>();
  let spanIndex = 0;
  let replaced = 0;
  const content = markdown.replace(pattern, (match: string, name: string, offset: number) => {
    while (spanIndex < spans.length && spans[spanIndex][1] <= offset) spanIndex++;
    if (spanIndex < spans.length && spans[spanIndex][0] < offset + match.length) return match;
    const ids = idsByName.get(name)!;
    const id = ids.values().next().value;
    if (ids.size !== 1 || !id || !/^ou_[A-Za-z0-9_-]+$/.test(id)) {
      unresolved.add(name);
      return match;
    }
    replaced++;
    return `<at id=${id}></at>`;
  });
  return { content, replaced, unresolved: [...unresolved] };
}
