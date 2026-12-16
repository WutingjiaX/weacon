import 'server-only';
import path from 'node:path';
import { dispatchAction } from '../agents/registry';
import type { TaskRow } from './registry';

interface FileResult {
  kind: 'file' | 'directory' | 'missing';
  content?: string;
  binary?: boolean;
  size?: number;
  dataBase64?: string;
  entries?: Array<{ name: string; kind: 'file' | 'directory' | 'symlink' }>;
  truncated?: boolean;
  nextCursor?: string;
  directoryVersion?: string;
  directoryChanged?: boolean;
}

/** Link viewers can read only this task's real worktree, including through symlinks. */
export async function readWorktree(task: TaskRow, req: Request): Promise<Response> {
  const url = new URL(req.url);
  const operation = url.searchParams.get('operation') ?? 'list';
  if (!['list', 'read', 'preview', 'download'].includes(operation)) {
    return Response.json({ ok: false, error: '观察者只能读取任务工作区' }, { status: 403 });
  }
  const raw = url.searchParams.get('path') ?? '';
  const child = path.posix.normalize(raw || '.');
  if (raw.includes('\\') || raw.includes('\0') || path.posix.isAbsolute(raw) || child === '..' || child.startsWith('../')) {
    return Response.json({ ok: false, error: '文件路径越过任务工作区' }, { status: 400 });
  }
  const root = `~/.weacon/tasks/${task.task_id}/worktree`;
  const target = child === '.' ? root : `${root}/${child}`;
  const read = async (extra: Record<string, unknown> = {}) => {
    const dispatched = await dispatchAction(task.agent_id, {
      type: 'file-read', payload: { ...extra, path: target, allowedRoot: root },
    }, { persist: false });
    const body = dispatched.body as { ok?: boolean; result?: FileResult; error?: string } | null;
    if (!dispatched.ok || !body?.ok || !body.result) throw new Error(body?.error ?? '工作区读取失败');
    return body.result;
  };
  if (operation === 'preview' || operation === 'download') {
    const first = await read({ encoding: 'base64', offset: 0, length: 1024 * 1024 });
    if (first.kind !== 'file') return Response.json({ ok: false, error: '文件不存在' }, { status: 404 });
    const size = first.size ?? 0;
    const rangeHeader = req.headers.get('range');
    let start = 0;
    let end = size - 1;
    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
      if (!match || (!match[1] && !match[2])) return new Response(null, { status: 416 });
      start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
      end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) {
        return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
      }
    }
    let offset = start;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          if (offset > end) { controller.close(); return; }
          const chunk = offset === 0 ? first : await read({ encoding: 'base64', offset, length: Math.min(1024 * 1024, end - offset + 1) });
          const bytes = Buffer.from(chunk.dataBase64 ?? '', 'base64').subarray(0, end - offset + 1);
          if (!bytes.length) { controller.close(); return; }
          offset += bytes.length;
          controller.enqueue(bytes);
        } catch (error) { controller.error(error); }
      },
    });
    const types: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon', pdf: 'application/pdf', mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', wav: 'audio/wav', mp4: 'video/mp4', ogv: 'video/ogg', webm: 'video/webm' };
    const mime = types[path.extname(child).slice(1).toLowerCase()];
    const preview = operation === 'preview' && Boolean(mime);
    const headers = new Headers({
      'Content-Type': mime ?? 'application/octet-stream',
      'Content-Length': String(Math.max(0, end - start + 1)),
      'Content-Disposition': `${preview ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(path.basename(child))}`,
      'Cache-Control': 'private, no-store',
      'Accept-Ranges': 'bytes',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'",
    });
    if (rangeHeader) headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
    return new Response(stream, { status: rangeHeader ? 206 : 200, headers });
  }
  const result = await read({ ...(operation === 'list' ? { limit: 1000 } : {}), cursor: url.searchParams.get('cursor') ?? undefined });
  if (operation === 'read') {
    return Response.json({ ok: result.kind === 'file', ...result, path: raw, readOnly: true }, { status: result.kind === 'file' ? 200 : 404 });
  }
  if (result.kind !== 'directory') return Response.json({ ok: false, error: '目录不存在' }, { status: 404 });
  // Directory symlinks are displayed but not followed; file-read still enforces realpath for direct reads.
  return Response.json({ ok: true, path: raw, truncated: result.truncated, nextCursor: result.nextCursor,
    directoryVersion: result.directoryVersion, directoryChanged: result.directoryChanged,
    entries: (result.entries ?? []).map((entry) => ({ name: entry.name, type: entry.kind,
      path: child === '.' ? entry.name : `${child}/${entry.name}`, relativePath: entry.name })) });
}
