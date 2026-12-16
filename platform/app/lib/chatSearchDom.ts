import { findSearchRanges } from './chatSearch';

/** Map rendered text back to DOM ranges without rewriting Markdown or clipboard text. */
export function chatSearchDomRanges(root: HTMLElement, terms: string[]): Range[] {
  const ranges: Range[] = [];
  for (const scope of root.querySelectorAll<HTMLElement>('[data-chat-search-text]')) {
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    const nodes: Array<{ node: Text; start: number; end: number }> = [];
    let text = '', previousBlock: Element | null = null;
    while (walker.nextNode()) {
      if (walker.currentNode.nodeType === Node.ELEMENT_NODE) {
        const element = walker.currentNode as Element;
        if (element.tagName === 'BR' || element.hasAttribute('data-chat-search-ignore')) text += '\n';
        continue;
      }
      const node = walker.currentNode as Text;
      const parent = node.parentElement;
      if (!parent || parent.closest('button, [aria-hidden="true"], [hidden], [data-chat-search-ignore]')) continue;
      const details = parent.closest('details:not([open])');
      if (details && !details.querySelector('summary')?.contains(parent)) continue;
      const block = parent.closest('p, pre, li, tr, td, th, h1, h2, h3, h4, h5, h6, br');
      if (nodes.length && previousBlock !== block) text += '\n';
      previousBlock = block;
      const start = text.length;
      text += node.data;
      nodes.push({ node, start, end: text.length });
    }
    for (const match of findSearchRanges(text, terms, false)) {
      const start = nodes.find((entry) => entry.end > match.start);
      const end = nodes.find((entry) => entry.end >= match.end);
      if (!start || !end) continue;
      const range = document.createRange();
      range.setStart(start.node, Math.max(0, match.start - start.start));
      range.setEnd(end.node, Math.min(end.node.length, match.end - end.start));
      ranges.push(range);
    }
  }
  return ranges;
}

const owners = new Map<HTMLElement, Range[]>();
interface HighlightsApi { set(name: string, value: unknown): void; delete(name: string): void }
export function setChatSearchHighlights(owner: HTMLElement, ranges?: Range[]) {
  if (ranges) owners.set(owner, ranges);
  else owners.delete(owner);
  const css = CSS as typeof CSS & { highlights?: HighlightsApi };
  const HighlightCtor = (window as typeof window & { Highlight?: new () => { add(range: Range): void } }).Highlight;
  if (!css.highlights || !HighlightCtor) return;
  const all = [...owners.values()].flat().filter((range) => range.startContainer.isConnected);
  if (all.length) {
    const highlight = new HighlightCtor();
    for (const range of all) highlight.add(range);
    css.highlights.set('weacon-chat-search', highlight);
  } else css.highlights.delete('weacon-chat-search');
}
