import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { searchFiles } from '@/module/search/files';
import { searchContent } from '@/module/search/content';
import { searchMetadata } from '@/module/search/metadata';
import type { SearchType } from '@/module/search/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const TYPES = new Set<SearchType>(['all', 'session', 'task', 'chat', 'message', 'schedule', 'requirement', 'bot', 'file']);
const headers = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request) {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401, headers });
  const params = new URL(request.url).searchParams;
  const query = (params.get('q') ?? '').trim();
  const type = (params.get('type') ?? 'all') as SearchType;
  const source = params.get('source') ?? (type === 'file' ? 'files' : type === 'message' ? 'content' : 'metadata');
  if (query.length > (source === 'files' ? 4096 : 200) || /[\u0000-\u001f\u007f]/.test(query) || !TYPES.has(type)
    || !['metadata', 'content', 'files'].includes(source)
    || (source === 'content' && type !== 'all' && type !== 'message')
    || (source === 'metadata' && (type === 'message' || type === 'file'))
    || (source === 'files' && type !== 'all' && type !== 'file')) {
    return NextResponse.json({ ok: false, error: '搜索条件无效，请输入单行关键词（最多 200 字）或文件路径（最多 4096 字）。' }, { status: 400, headers });
  }
  if (!query) return NextResponse.json({ ok: true, query, results: [], hasMore: false, warnings: [] }, { headers });
  try {
    const result = source === 'files'
      ? await searchFiles(identity, query, { signal: request.signal })
      : source === 'content'
      ? await searchContent(identity, query, { signal: request.signal })
      : await searchMetadata(identity, query, type === 'message' || type === 'file' ? 'all' : type);
    return NextResponse.json({ ok: true, query, ...result }, { headers });
  } catch {
    // SQL and transport errors can contain internal endpoints or query text.
    return NextResponse.json({ ok: false, error: '搜索暂不可用，请稍后重试。' }, { status: 503, headers });
  }
}
