import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { listAgentFileRoots, queryAgentFiles } from '@/module/agents/files';
import { requireDevboxOwner } from '@/module/agents/access';
import { readAgentFileResource } from '@/module/agents/file-resource';
import { isFileSearchPath } from '@/app/lib/globalFileSearch';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function boolParam(value: string | null): boolean | undefined {
  return value == null ? undefined : value === 'true' || value === '1';
}

export async function GET(req: Request, { params: routeParams }: { params: Promise<{ id: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const url = new URL(req.url);
    const operation = url.searchParams.get('operation');
    if (operation === 'read-absolute' || operation === 'preview-absolute' || operation === 'download-absolute') {
      const owner = await requireDevboxOwner(params.id, identity);
      const absolutePath = url.searchParams.get('absolutePath') ?? '';
      if (!isFileSearchPath(absolutePath)) return NextResponse.json({ ok: false, error: '文件路径无效' }, { status: 400 });
      return await readAgentFileResource(req, owner.owner_sso_id!, params.id, absolutePath, operation, { allowReverse: true });
    }
    if (url.searchParams.get('operation') === 'roots') {
      const roots = await listAgentFileRoots(identity.ssoId, params.id);
      return NextResponse.json({ ok: true, roots });
    }
    const kinds = url.searchParams.get('kinds')?.split(',').filter(
      (kind): kind is 'file' | 'directory' | 'symlink' => kind === 'file' || kind === 'directory' || kind === 'symlink',
    );
    const result = await queryAgentFiles(identity.ssoId, params.id, {
      rootId: url.searchParams.get('rootId') || undefined,
      path: url.searchParams.get('path') || undefined,
      recursive: boolParam(url.searchParams.get('recursive')),
      query: url.searchParams.get('query') || undefined,
      kinds,
      includeHidden: boolParam(url.searchParams.get('includeHidden')),
      maxDepth: Number(url.searchParams.get('maxDepth')) || undefined,
      limit: Number(url.searchParams.get('limit')) || undefined,
      cursor: url.searchParams.get('cursor') || undefined,
    });
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ ok: false, error: message }, { status: message === 'DevBox 不存在' ? 404 : 502 });
  }
}
