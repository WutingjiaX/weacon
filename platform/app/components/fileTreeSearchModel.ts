export interface SearchEntry {
  name: string;
  path: string;
  relativePath: string;
  type: 'file' | 'directory' | 'symlink';
  symlinkTarget?: string;
  symlinkTargetType?: 'file' | 'directory';
  symlinkAccessible?: boolean;
  match?: boolean;
}

export function mergeSearchEntries(previous: SearchEntry[], incoming: SearchEntry[]): SearchEntry[] {
  const merged = new Map(previous.map((entry) => [entry.path, entry]));
  for (const entry of incoming) merged.set(entry.path, { ...entry, match: entry.match || merged.get(entry.path)?.match });
  return [...merged.values()];
}

// Scoped actions use scope-relative paths; the UI always uses task-relative paths.
export function searchEntriesAtScope(entries: SearchEntry[], scope: string): SearchEntry[] {
  const byPath = new Map<string, SearchEntry>();
  for (const entry of entries) {
    const relativePath = [scope, entry.relativePath].filter(Boolean).join('/');
    const parts = relativePath.split('/');
    for (let index = 1; index < parts.length; index += 1) {
      const ancestor = parts.slice(0, index).join('/');
      if (!byPath.has(ancestor)) byPath.set(ancestor, {
        path: ancestor, relativePath: ancestor, name: parts[index - 1], type: 'directory', match: false,
      });
    }
    byPath.set(relativePath, { ...entry, path: relativePath, relativePath });
  }
  return [...byPath.values()];
}

export function ancestorPaths(path: string): string[] {
  const parts = path.split('/');
  return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join('/'));
}

export function findTreeNode<T extends { path: string; children?: T[] }>(nodes: T[], path: string): T | undefined {
  for (const node of nodes) {
    if (node.path === path) return node;
    const found = node.children && findTreeNode(node.children, path);
    if (found) return found;
  }
}

/** Replace only this directory's membership, preserving loaded descendants of surviving entries. */
export function refreshDirectoryNodes<T extends { path: string; fileType: string; children?: T[] }>(nodes: T[], path: string, children: T[]): T[] {
  const refresh = (previous: T[]) => {
    const byPath = new Map(previous.map((node) => [node.path, node]));
    return children.map((node) => {
      const old = byPath.get(node.path);
      return old?.fileType === node.fileType ? { ...node, children: old.children ?? node.children } : node;
    });
  };
  if (!path) return refresh(nodes);
  return nodes.map((node) => node.path === path ? { ...node, children: refresh(node.children ?? []) }
    : node.children && path.startsWith(`${node.path}/`) ? { ...node, children: refreshDirectoryNodes(node.children, path, children) } : node);
}

/** Merge against the latest tree, not the node captured before the async read. */
export function mergeDirectoryChildren<T extends { path: string; children?: T[]; match?: boolean; fileType: string; name: string }>(nodes: T[], path: string, children: T[]): T[] {
  return nodes.map((node) => {
    if (node.path === path) return { ...node, children: mergeSearchTree(children, node.children ?? []) };
    return node.children ? { ...node, children: mergeDirectoryChildren(node.children, path, children) } : node;
  });
}

/** Overlay search paths on the lazy normal tree without dropping loaded siblings. */
export function mergeSearchTree<T extends { path: string; children?: T[]; match?: boolean; fileType: string; name: string }>(normal: T[], matches: T[]): T[] {
  const byPath = new Map<string, T>(normal.map((node) => [node.path, { ...node, match: false }]));
  for (const match of matches) {
    const existing = byPath.get(match.path);
    byPath.set(match.path, {
      ...existing, ...match,
      children: existing?.children || match.children ? mergeSearchTree(existing?.children ?? [], match.children ?? []) : undefined,
    });
  }
  return [...byPath.values()].sort((a, b) => Number(b.fileType === 'directory') - Number(a.fileType === 'directory') || a.name.localeCompare(b.name)) as T[];
}

export function descendantMatchCounts(entries: Array<{ path: string; match?: boolean }>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    if (!entry.match) continue;
    for (const path of ancestorPaths(entry.path)) counts.set(path, (counts.get(path) ?? 0) + 1);
  }
  return counts;
}
