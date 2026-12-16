export type ChatSearchSource = 'user' | 'agent' | 'tool';
export type ChatSearchMode = 'fuzzy' | 'exact';
export interface SearchRange { start: number; end: number }
export interface ChatSearchDocument {
  id: string;
  rowKey: string;
  source: ChatSearchSource;
  text: string;
  occurredAt?: string;
}
export interface ChatSearchResult extends ChatSearchDocument {
  ranges: SearchRange[];
  excerpt: string;
  excerptRanges: SearchRange[];
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const normalizationCache = new WeakMap<ChatSearchDocument, ReturnType<typeof normalizeSearchText>>();

/** Offsets always refer to original UTF-16 text, including normalization expansions. */
export function normalizeSearchText(value: string) {
  const compatible = value.normalize('NFKC');
  const lower = compatible.toLowerCase();
  // Most code and prose needs no offset table. Keep the grapheme path for
  // normalization expansions, combining marks and collapsed whitespace.
  if (compatible === value && lower.length === value.length && !/\s\s/u.test(value)) {
    return { text: lower.replace(/\s/gu, ' '), offsets: null };
  }
  let text = '';
  const offsets: SearchRange[] = [];
  const segments = segmenter.segment(value);
  for (const { segment, index } of segments) {
    const normalized = segment.normalize('NFKC').toLowerCase();
    for (const char of normalized) {
      const start = index, end = index + segment.length;
      if (/\s/u.test(char)) {
        if (text.endsWith(' ')) { offsets[offsets.length - 1].end = end; continue; }
        text += ' ';
        offsets.push({ start, end });
      } else {
        text += char;
        for (let i = 0; i < char.length; i++) offsets.push({ start, end });
      }
    }
  }
  return { text, offsets };
}

export function searchTerms(query: string, mode: ChatSearchMode): string[] {
  const normalized = query.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
  return normalized ? mode === 'exact' ? [normalized] : [...new Set(normalized.split(' '))] : [];
}

export function findSearchRanges(value: string, terms: string[], requireAll = true, normalized = normalizeSearchText(value)): SearchRange[] {
  if (!terms.length) return [];
  const { text, offsets } = normalized;
  const ranges: SearchRange[] = [];
  for (const term of terms) {
    let at = text.indexOf(term);
    if (at < 0 && requireAll) return [];
    while (at >= 0) {
      ranges.push({ start: offsets?.[at].start ?? at, end: offsets?.[at + term.length - 1].end ?? at + term.length });
      at = text.indexOf(term, at + term.length);
    }
  }
  ranges.sort((a, b) => a.start - b.start);
  const merged: SearchRange[] = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}

export function searchChatDocuments(documents: ChatSearchDocument[], query: string, mode: ChatSearchMode, sources: ReadonlySet<ChatSearchSource>): ChatSearchResult[] {
  const terms = searchTerms(query, mode);
  if (!terms.length || !sources.size) return [];
  const results: ChatSearchResult[] = [];
  for (const doc of documents) {
    if (!sources.has(doc.source)) continue;
    let normalized = normalizationCache.get(doc);
    if (!normalized) { normalized = normalizeSearchText(doc.text); normalizationCache.set(doc, normalized); }
    const ranges = findSearchRanges(doc.text, terms, true, normalized);
    if (!ranges.length) continue;
    const start = Math.max(0, ranges[0].start - 32);
    const end = Math.min(doc.text.length, Math.max(start + 170, ranges[0].end));
    const prefix = start ? '…' : '';
    results.push({ ...doc, ranges, excerpt: prefix + doc.text.slice(start, end) + (end < doc.text.length ? '…' : ''),
      excerptRanges: ranges.filter((r) => r.start < end && r.end > start).map((r) => ({ start: Math.max(start, r.start) - start + prefix.length, end: Math.min(end, r.end) - start + prefix.length })) });
  }
  return results;
}
