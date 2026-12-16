import type { SearchResult } from './types';

export function searchSnippet(value: string | null | undefined, query: string): string | undefined {
  if (!value) return undefined;
  const normalized = value.replace(/\s+/g, ' ').trim();
  const hit = normalized.toLocaleLowerCase().indexOf(query.toLocaleLowerCase());
  const start = Math.max(0, hit - 60);
  const end = Math.min(normalized.length, start + 240);
  return `${start > 0 ? '…' : ''}${normalized.slice(start, end)}${end < normalized.length ? '…' : ''}`;
}

export function searchUpdatedAt(value: Date | string | undefined): string | undefined {
  if (!value) return undefined;
  const date = value instanceof Date ? value : new Date(/^[\d-]+ /.test(value) ? `${value.replace(' ', 'T')}Z` : value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

export function compareSearchResults(left: SearchResult, right: SearchResult, query: string): number {
  const term = query.toLocaleLowerCase();
  const rank = (row: SearchResult) => {
    const title = row.title.toLocaleLowerCase();
    const id = (row.type === 'session'
      ? row.matchedFields?.find((match) => match.field === 'Session ID')?.text ?? row.id
      : row.id).toLocaleLowerCase();
    if (title === term || id === term) return 0;
    if (title.startsWith(term) || id.startsWith(term)) return 1;
    return 2;
  };
  return rank(left) - rank(right)
    || (right.updatedAt ?? '').localeCompare(left.updatedAt ?? '')
    || left.type.localeCompare(right.type) || left.id.localeCompare(right.id);
}
