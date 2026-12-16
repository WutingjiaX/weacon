import 'server-only';
import { readWorktree } from './read-worktree';
import type { TaskRow } from './registry';

interface Candidate { id: string; name: string; relativePath: string }
interface DirectoryPage {
  ok?: boolean; error?: string; nextCursor?: string; truncated?: boolean;
  entries?: Array<{ name: string; type: string }>;
}

export function sharedWorktreePath(value: string): string {
  if (value === '' || value === '.') return '';
  const path = value.replace(/^\.\//, '').replace(/\/$/, '');
  if (!path || path.startsWith('/') || /[\\\0]/.test(path)
    || path.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('文件路径越过任务工作区');
  }
  return path;
}

/** Shared links must never use the owner's generic weacon-home file-list.
 * readWorktree supplies the Task's real allowedRoot on every page, preventing
 * both ../ traversal and symlinks into another Task or provider home.
 */
export async function querySharedChatFiles(task: TaskRow, input: {
  path: string; recursive: boolean; kinds: Array<'file' | 'directory'>;
  maxDepth: number; limit: number; query?: string;
}): Promise<{ entries: Candidate[]; truncated: boolean }> {
  const base = sharedWorktreePath(input.path);
  const pending = [{ path: base, relative: '', depth: 0 }];
  const entries: Candidate[] = [];
  let visited = 0, scanned = 0, truncated = false;
  const matches = (value: string) => {
    let offset = 0;
    const source = value.toLocaleLowerCase();
    for (const char of (input.query ?? '').toLocaleLowerCase()) {
      offset = source.indexOf(char, offset);
      if (offset < 0) return false;
      offset++;
    }
    return true;
  };
  while (pending.length && entries.length < input.limit && visited++ < 200 && scanned < 10_000) {
    const directory = pending.shift()!;
    let cursor: string | undefined;
    const cursors = new Set<string>();
    do {
      const params = new URLSearchParams({ operation: 'list', path: directory.path });
      if (cursor) params.set('cursor', cursor);
      const response = await readWorktree(task, new Request(`http://weacon.internal/?${params}`));
      const page = await response.json() as DirectoryPage;
      if (!response.ok || !page.ok) throw new Error(page.error ?? '工作区读取失败');
      for (const entry of page.entries ?? []) {
        scanned++;
        if (!entry.name || /[/\\\0]/.test(entry.name) || entry.name.startsWith('.')) continue;
        const relative = directory.relative ? `${directory.relative}/${entry.name}` : entry.name;
        if (input.kinds.includes(entry.type as 'file' | 'directory') && matches(relative)) {
          entries.push({ id: `${task.task_id}:${base}/${relative}`, name: entry.name, relativePath: relative });
          if (entries.length >= input.limit) { truncated = true; break; }
        }
        // Directory symlinks are not followed. A directory replaced after this
        // listing still goes through readWorktree's realpath check on descent.
        if (entry.type === 'directory' && input.recursive && directory.depth < input.maxDepth) {
          pending.push({ path: base ? `${base}/${relative}` : relative, relative, depth: directory.depth + 1 });
        }
      }
      cursor = page.nextCursor;
      if (cursor && cursors.has(cursor)) throw new Error('工作区目录分页未前进');
      if (cursor) cursors.add(cursor);
      if (page.truncated && !cursor) truncated = true;
    } while (cursor && entries.length < input.limit && scanned < 10_000);
    if (cursor) truncated = true;
  }
  return { entries, truncated: truncated || pending.length > 0 || scanned >= 10_000 };
}
