import { withBase } from '../lib/basePath';

export interface WorktreeFileEntry {
  name: string;
  path: string;
  relativePath: string;
  type: 'file' | 'directory' | 'symlink';
  symlinkTarget?: string;
  symlinkTargetType?: 'file' | 'directory';
  symlinkAccessible?: boolean;
  match?: boolean;
}

interface DirectoryPage {
  ok: boolean;
  entries?: WorktreeFileEntry[];
  nextCursor?: string;
  truncated?: boolean;
  error?: string;
  directoryVersion?: string;
  directoryChanged?: boolean;
}

/** Fetch every page of one directory before exposing its children to the tree. */
export async function readWorktreeDirectory(taskId: string, path = ''): Promise<{ entries: WorktreeFileEntry[] }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await readDirectoryPages(taskId, path);
    if (result) return result;
  }
  throw new Error('目录内容持续变化，请稍后刷新重试');
}

async function readDirectoryPages(taskId: string, path: string): Promise<{ entries: WorktreeFileEntry[] } | null> {
  const entries = new Map<string, WorktreeFileEntry>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let directoryVersion: string | undefined;
  do {
    const params = new URLSearchParams();
    if (path.startsWith('/')) {
      params.set('operation', 'list-absolute');
      params.set('absolutePath', path);
    } else if (path) params.set('path', path);
    if (cursor) params.set('cursor', cursor);
    const response = await fetch(withBase(`/api/tasks/${encodeURIComponent(taskId)}/files?${params}`), { cache: 'no-store' });
    const page = await response.json() as DirectoryPage;
    if (!response.ok || !page.ok) throw new Error(page.error || '文件目录加载失败');
    if (page.directoryChanged || (directoryVersion !== undefined && page.directoryVersion !== directoryVersion)) return null;
    directoryVersion = page.directoryVersion;
    for (const entry of page.entries ?? []) entries.set(entry.path, entry);
    cursor = page.nextCursor;
    if (cursor) {
      if (cursors.has(cursor)) throw new Error('目录分页未能继续，请刷新文件树重试');
      cursors.add(cursor);
    } else if (page.truncated) {
      throw new Error('目录未完整读取，请更新开发机 weacon-agent 后重试');
    }
  } while (cursor);
  return { entries: [...entries.values()] };
}
