/** Bounded, short-lived directory snapshots; never cache file contents. */
export class SearchCache<T> {
  constructor(private ttl = 15_000) {}
  private entries = new Map<string, { expires: number; value: T }>();
  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (entry && entry.expires > Date.now()) return entry.value;
    this.entries.delete(key);
    return undefined;
  }
  set(key: string, value: T): void {
    this.entries.delete(key);
    this.entries.set(key, { value, expires: Date.now() + this.ttl });
    while (this.entries.size > 8) this.entries.delete(this.entries.keys().next().value!);
  }
}

const searches = new Map<string, { scope: string; controller: AbortController }>();
export function startSearch(id: string, scope: string): AbortController {
  const controller = new AbortController();
  searches.set(id, { scope, controller });
  return controller;
}
export function cancelSearch(id: string, scope: string): boolean {
  const search = searches.get(id);
  if (!search || search.scope !== scope) return false;
  search.controller.abort();
  return true;
}
export function finishSearch(id: string): void { searches.delete(id); }

/** Supported exclusion syntax: *, ** and ?; bare names apply at any depth. */
export function exclusionMatcher(patterns: string[]): (relativePath: string) => boolean {
  const expressions = patterns.map((raw) => {
    const pattern = raw.trim().replace(/^\.\//, '').replace(/\/$/, '');
    let expression = pattern.includes('/') ? '^' : '(?:^|/)';
    for (let index = 0; index < pattern.length; index += 1) {
      const char = pattern[index];
      if (char === '*' && pattern[index + 1] === '*') {
        index += 1;
        if (pattern[index + 1] === '/') { expression += '(?:.*/)?'; index += 1; }
        else expression += '.*';
      } else if (char === '*') expression += '[^/]*';
      else if (char === '?') expression += '[^/]';
      else expression += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
    return new RegExp(`${expression}(?:/|$)`);
  });
  return (relativePath) => expressions.some((expression) => expression.test(relativePath));
}
