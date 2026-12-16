import type { SearchResult, SearchChatContext } from '../../module/search/types';

export const SEARCH_TYPES = ['session', 'file', 'task', 'chat', 'message', 'schedule', 'requirement', 'bot'] as const;
export type SearchResultType = typeof SEARCH_TYPES[number];
export type SearchTab = 'all' | SearchResultType;
export type SearchSource = 'metadata' | 'content' | 'files';

export const SEARCH_LABELS: Record<SearchTab, string> = {
  file: '文件资源', all: '全部', session: 'Session ID', task: 'Task', chat: 'Chat', message: '聊天记录',
  schedule: '定时任务', requirement: '需求', bot: '机器人',
};

export type GlobalSearchResult = SearchResult;

export interface GlobalSearchResponse {
  ok: true;
  query: string;
  results: GlobalSearchResult[];
  hasMore: boolean;
  hasMoreTypes?: SearchResultType[];
  warnings: string[];
}

export function searchResultKey(result: GlobalSearchResult): string {
  return `${result.type}:${result.id}`;
}

export function selectedSearchIndex(results: GlobalSearchResult[], selectedKey: string | null): number {
  const index = results.findIndex((result) => searchResultKey(result) === selectedKey);
  return index < 0 ? 0 : index;
}

export function searchSources(type: SearchTab): SearchSource[] {
  if (type === 'all') return ['metadata', 'content', 'files'];
  if (type === 'file') return ['files'];
  return type === 'message' ? ['content'] : ['metadata'];
}

export function groupSearchResults(results: GlobalSearchResult[]) {
  return SEARCH_TYPES.map((type) => ({ type, results: results.filter((item) => item.type === type).slice(0, 30) }))
    .filter((group) => group.results.length > 0);
}

export interface GlobalSearchMatch {
  key: string;
  label: string;
  text: string;
  result: GlobalSearchResult;
}

export interface GlobalSearchEntry {
  key: string;
  type: SearchResultType;
  title: string;
  subtitle?: string;
  chat?: SearchChatContext;
  machine?: { agentId: string; deviceType?: 'devbox' | 'local' };
  matches: GlobalSearchMatch[];
}

export interface GlobalSearchRow {
  key: string;
  entry: GlobalSearchEntry;
  match?: GlobalSearchMatch;
}

function chatContext(result: GlobalSearchResult): SearchChatContext | undefined {
  if (result.chat) return result.chat;
  if (result.type !== 'chat' && result.type !== 'message') return;
  // Compatibility with cached responses from a previous Platform version.
  const params = new URLSearchParams(result.href.split('?')[1] ?? '');
  const id = params.get('chat') || (result.type === 'chat' ? result.id : '');
  if (id) return { id, title: result.title, taskId: params.get('task') ?? '',
    taskName: result.type === 'chat' ? result.subtitle ?? '' : '', href: result.href, teamId: result.teamId };
}

function resultMatches(result: GlobalSearchResult): GlobalSearchMatch[] {
  const key = searchResultKey(result);
  if (result.matchedFields?.length) return result.matchedFields.map(({ field, text }) => ({
    key: `${key}:field:${field}`, label: field, text, result,
  }));
  const line = result.lineNumber ?? (result.type === 'message' ? Number(result.id.split(':').at(-1)) : 0);
  return [{ key, label: result.type === 'message'
    ? `聊天记录${line > 0 ? ` · 原始文件第 ${line} 行` : ''}` : SEARCH_LABELS[result.type],
    text: result.snippet || result.title, result }];
}

/** Session ID hits stay direct links; other hits can aggregate by Chat. */
export function buildSearchEntries(results: GlobalSearchResult[], tab: SearchTab): GlobalSearchEntry[] {
  const contexts = new Map<string, SearchChatContext>();
  for (const result of results) {
    for (const chat of result.chats ?? []) contexts.set(chat.id, chat);
    const chat = chatContext(result);
    if (chat) contexts.set(chat.id, chat);
  }
  const chats = new Map<string, GlobalSearchEntry>();
  const machines = new Map<string, GlobalSearchEntry>();
  const standalone: GlobalSearchEntry[] = [];
  const seen = new Set<string>();
  for (const result of results) {
    if (tab !== 'all' && result.type !== tab) continue;
    const resultKey = searchResultKey(result);
    if (seen.has(resultKey)) continue;
    seen.add(resultKey);
    if (result.type === 'file' && result.file) {
      const { agentId, deviceType } = result.file;
      let entry = machines.get(agentId);
      if (!entry) {
        entry = { key: `machine:${agentId}`, type: 'file', title: result.subtitle || '机器',
          machine: { agentId, deviceType }, matches: [] };
        machines.set(agentId, entry);
      }
      entry.matches.push({ key: resultKey, label: '文件资源', text: result.file.path, result });
      continue;
    }
    const context = chatContext(result);
    const targets = result.type === 'task'
      ? [...contexts.values()].filter((chat) => chat.taskId === result.id || result.chats?.some((child) => child.id === chat.id))
      : context ? [contexts.get(context.id)!] : [];
    if (!targets.length) {
      standalone.push({ key: resultKey, type: result.type, title: result.title, subtitle: result.subtitle,
        matches: [{ key: resultKey, label: SEARCH_LABELS[result.type], text: result.snippet ?? '', result }] });
      continue;
    }
    for (const chat of targets) {
      let entry = chats.get(chat.id);
      if (!entry) {
        entry = { key: `chat:${chat.id}`, type: 'chat', title: chat.title,
          subtitle: chat.taskName ? `Task：${chat.taskName}` : undefined, chat, matches: [] };
        chats.set(chat.id, entry);
      }
      entry.matches.push(...resultMatches(result));
    }
  }
  // Keep metadata fields ahead of native file lines, regardless of arrival order.
  for (const entry of chats.values()) entry.matches.sort((a, b) => SEARCH_TYPES.indexOf(a.result.type) - SEARCH_TYPES.indexOf(b.result.type));
  return [
    ...standalone.filter((entry) => entry.type === 'session'),
    ...machines.values(),
    ...standalone.filter((entry) => entry.type === 'file'),
    ...chats.values(),
    ...SEARCH_TYPES.filter((type) => type !== 'session' && type !== 'file').flatMap((type) => standalone.filter((entry) => entry.type === type)),
  ];
}

export function searchEntryRows(entries: GlobalSearchEntry[], expanded: ReadonlySet<string>, collapsedMachines: ReadonlySet<string> = new Set()): GlobalSearchRow[] {
  return entries.flatMap((entry) => [{ key: entry.key, entry },
    ...((entry.machine ? !collapsedMachines.has(entry.key) : entry.chat && entry.matches.length > 1 && expanded.has(entry.key))
      ? entry.matches.map((match) => ({ key: `${entry.key}/${match.key}`, entry, match })) : []),
  ]);
}

export function selectedSearchRow(rows: GlobalSearchRow[], key: string | null): number {
  const index = rows.findIndex((row) => row.key === key);
  return index < 0 ? 0 : index;
}

/** Literal matching only: user input never becomes a RegExp or HTML. */
export function searchHighlightParts(text: string, query: string): Array<{ text: string; match: boolean }> {
  const needle = query.trim().toLowerCase();
  if (!needle) return [{ text, match: false }];
  const folded = text.toLowerCase();
  const parts: Array<{ text: string; match: boolean }> = [];
  let offset = 0;
  let index = folded.indexOf(needle);
  while (index >= 0) {
    if (index > offset) parts.push({ text: text.slice(offset, index), match: false });
    parts.push({ text: text.slice(index, index + needle.length), match: true });
    offset = index + needle.length;
    index = folded.indexOf(needle, offset);
  }
  if (offset < text.length) parts.push({ text: text.slice(offset), match: false });
  return parts;
}
