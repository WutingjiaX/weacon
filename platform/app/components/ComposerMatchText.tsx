import type { ReactNode } from 'react';
import { matchSkillText } from '../lib/skillSearch.mjs';

export function fuzzyMatch(value: string, query: string): boolean {
  if (!query) return true;
  let sourceIndex = 0;
  const source = Array.from(value.toLocaleLowerCase());
  for (const character of Array.from(query.toLocaleLowerCase())) {
    while (sourceIndex < source.length && source[sourceIndex] !== character) sourceIndex += 1;
    if (sourceIndex === source.length) return false;
    sourceIndex += 1;
  }
  return true;
}

function matchedIndexes(value: string, query: string): Set<number> {
  const indexes = new Set<number>();
  if (!query) return indexes;
  const source = Array.from(value.toLocaleLowerCase());
  const contiguous = value.toLocaleLowerCase().indexOf(query.toLocaleLowerCase());
  if (contiguous >= 0) {
    const start = Array.from(value.slice(0, contiguous)).length;
    return new Set(Array.from(query).map((_, index) => start + index));
  }
  let sourceIndex = 0;
  for (const character of Array.from(query.toLocaleLowerCase())) {
    while (sourceIndex < source.length && source[sourceIndex] !== character) sourceIndex += 1;
    if (sourceIndex === source.length) return new Set<number>();
    indexes.add(sourceIndex);
    sourceIndex += 1;
  }
  return indexes;
}

export function ComposerMatchText({ value, query, skill = false }: { value: ReactNode; query: string; skill?: boolean }) {
  if (typeof value !== 'string' && typeof value !== 'number') return value;
  const text = String(value);
  const indexes = skill ? new Set(matchSkillText(text, query)?.indexes ?? []) : matchedIndexes(text, query);
  if (indexes.size === 0) return text;
  return <>{Array.from(text).map((character, index) => indexes.has(index)
    ? <mark key={index} style={{ padding: 0, color: 'inherit', background: 'var(--bx-color-accent-soft)', borderRadius: 'var(--bx-radius-xs)' }}>{character}</mark>
    : character)}</>;
}
