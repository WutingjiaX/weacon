import 'server-only';
import { NextResponse } from 'next/server';
import { PREVIEW_CONTENT_TYPES } from '../../app/lib/filePreview';
import { readAgentFileBinaryChunk, readAgentTextFile } from './files';

export function requestedRange(value: string | null, size: number): { start: number; end: number } | null {
  if (size === 0) return value ? null : { start: 0, end: -1 };
  if (!value) return { start: 0, end: size - 1 };
  const match = value.match(/^bytes=(\d*)-(\d*)$/);
  if (!match) return null;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) return null;
  return { start, end: Math.min(end, size - 1) };
}

/** Existing Task absolute-file reader, shared with owner-scoped DevBox resources. */
export async function readAgentFileResource(
  req: Request, ownerSsoId: string, agentId: string, absolutePath: string,
  operation: 'read-absolute' | 'preview-absolute' | 'download-absolute',
  { allowReverse = false, includeEditVersion }: { allowReverse?: boolean; includeEditVersion?: true } = {},
) {
  if (operation === 'read-absolute') {
    const result = await readAgentTextFile(ownerSsoId, agentId, absolutePath, undefined, includeEditVersion);
    if (result.kind !== 'file') return NextResponse.json({ ok: false, error: '文件不存在' }, { status: 404 });
    return NextResponse.json({ ok: true, ...result, path: absolutePath, truncated: result.truncated === true,
      readOnly: includeEditVersion !== true || !result.editVersion },
      { headers: { 'Cache-Control': 'private, no-store' } });
  }
  const extension = absolutePath.toLowerCase().split('.').pop() ?? '';
  const preview = operation === 'preview-absolute';
  const previewContentType = PREVIEW_CONTENT_TYPES[extension];
  if (preview && !previewContentType) return NextResponse.json({ ok: false, error: '该文件不支持多模态预览' }, { status: 415 });
  const read = (offset: number, length: number) => readAgentFileBinaryChunk(ownerSsoId, agentId, absolutePath, undefined, offset, length, allowReverse);
  const first = await read(0, 1024 * 1024);
  if (!first.exists || first.kind !== 'file') return NextResponse.json({ ok: false, error: '文件不存在' }, { status: 404 });
  const rangeHeader = req.headers.get('range');
  const range = requestedRange(rangeHeader, first.size);
  if (!range) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${first.size}` } });
  }
  let offset = range.start, cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (cancelled) return;
        if (req.signal.aborted) { controller.close(); return; }
        const remaining = range.end - offset + 1;
        if (remaining <= 0) {
          controller.close();
          return;
        }
        const chunk = offset === 0
          ? first
          : await read(offset, Math.min(1024 * 1024, remaining));
        if (cancelled) return;
        if (!chunk.exists || chunk.size !== first.size) throw new Error('文件已变化，请重试');
        const bytes = Buffer.from(chunk.dataBase64, 'base64').subarray(0, remaining);
        if (!bytes.length) throw new Error('文件读取中断');
        controller.enqueue(bytes);
        offset += bytes.length;
        if (offset > range.end) controller.close();
      } catch (error) {
        if (!cancelled) controller.error(error);
      }
    },
    cancel() { cancelled = true; },
  });
  const headers = new Headers({
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
    'Content-Disposition': `${preview ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(absolutePath.split('/').pop() ?? 'download')}`,
    'Content-Length': String(range.end - range.start + 1),
    'Content-Type': previewContentType ?? 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
  });
  if (rangeHeader) headers.set('Content-Range', `bytes ${range.start}-${range.end}/${first.size}`);
  if (previewContentType === 'image/svg+xml') {
    headers.set('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'");
  }
  return new Response(stream, { status: rangeHeader ? 206 : 200, headers });
}
