import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import path from 'node:path';
import { getTaskForManager } from '@/module/tasks/access';
import { readWorktree } from '@/module/tasks/read-worktree';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { queryAgentFiles, readAgentBinaryChunk, readAgentFileBinaryChunk, readAgentFileDirectory, readAgentTextFile, updateAgentTextFile, writeAgentTextFile } from '@/module/agents/files';
import { dispatchAction, getAgentActionResult } from '@/module/agents/registry';
import { getTaskForViewer } from '@/module/tasks/registry';
import { PREVIEW_CONTENT_TYPES } from '@/app/lib/filePreview';
import { readAgentFileResource, requestedRange } from '@/module/agents/file-resource';
import { canUseDevbox, requireDevboxOwner, requireDevboxUse } from '@/module/agents/access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function safeChildPath(value: string | null): string {
  const raw = String(value ?? '');
  if (raw.includes('\\')) throw new Error('文件路径包含不支持的分隔符');
  if (!raw || raw === '.') return '';
  if (raw.startsWith('/') || raw.includes('\0')) throw new Error('文件路径无效');
  const normalized = path.posix.normalize(raw).replace(/^\.\//, '').replace(/\/$/, '');
  if (normalized === '..' || normalized.startsWith('../')) throw new Error('文件路径越过任务工作区');
  return normalized;
}

function workspacePath(taskId: string, childPath: string): string {
  const root = `tasks/${taskId}/worktree`;
  return childPath ? `${root}/${childPath}` : root;
}

function workspaceHomePath(taskId: string, childPath: string): string {
  return `~/.weacon/${workspacePath(taskId, childPath)}`;
}

function workspaceHomeRoot(taskId: string): string {
  return workspaceHomePath(taskId, '');
}

function safeAbsolutePath(value: string | null): string {
  const raw = value ?? '';
  if (!raw || raw.includes('\0') || !path.isAbsolute(raw)) throw new Error('绝对文件路径无效');
  return path.resolve(raw);
}


export async function GET(req: Request, { params: routeParams }: { params: Promise<{ taskId: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });

  try {
    const task = await getTaskForViewer(identity.ssoId, params.taskId);
    if (!task) return NextResponse.json({ ok: false, error: '任务不存在' }, { status: 404 });
    if (task.workspace_kind === 'local') return (await import('@/module/local-chats/access')).localReadOnlyResponse(task)!;
    if (task.viewer_access === 'observer' && !(await canUseDevbox(task.agent_id, identity))) {
      return await readWorktree(task, req);
    }
    await requireDevboxUse(task.agent_id, identity);

    const url = new URL(req.url);
    if (url.searchParams.get('operation') === 'search-status') {
      const actionId = String(url.searchParams.get('actionId') ?? '').trim();
      if (!actionId) return NextResponse.json({ ok: false, error: '缺少 actionId' }, { status: 400 });
      const action = await getAgentActionResult(task.agent_id, actionId);
      if (!action) return NextResponse.json({ ok: false, error: '检索任务不存在' }, { status: 404 });
      if (action.actionType !== 'file-search') return NextResponse.json({ ok: false, error: 'action 类型无效' }, { status: 400 });
      const result = action.result as { path?: string; entries?: Array<Record<string, unknown> & { path?: string; relativePath?: string }> } | null;
      const expectedRoot = workspacePath(task.task_id, '');
      const requestPath = (action.request as { path?: unknown } | null)?.path;
      if (typeof requestPath !== 'string' || (requestPath !== expectedRoot && !requestPath.startsWith(`${expectedRoot}/`))) {
        return NextResponse.json({ ok: false, error: '检索任务不属于当前工作区' }, { status: 403 });
      }
      return NextResponse.json({ ok: true, status: action.status, result, error: action.error });
    }
    const absoluteOperation = url.searchParams.get('operation');
    if (absoluteOperation === 'list-absolute') {
      const owner = await requireDevboxOwner(task.agent_id, identity);
      const absolutePath = safeAbsolutePath(url.searchParams.get('absolutePath'));
      const result = await readAgentFileDirectory(owner.owner_sso_id!, task.agent_id, absolutePath, url.searchParams.get('cursor') ?? undefined);
      await requireDevboxOwner(task.agent_id, identity);
      if (result.kind !== 'directory') return NextResponse.json({ ok: false, error: '目录不存在' }, { status: 404 });
      return NextResponse.json({
        ok: true,
        entries: result.entries?.map(({ name, kind }) => ({ name, type: kind, path: path.posix.join(absolutePath, name), relativePath: name })),
        nextCursor: result.nextCursor,
        truncated: result.truncated,
        directoryVersion: result.directoryVersion,
        directoryChanged: result.directoryChanged,
      }, { headers: { 'Cache-Control': 'private, no-store' } });
    }
    if (absoluteOperation === 'read-absolute' || absoluteOperation === 'preview-absolute' || absoluteOperation === 'download-absolute') {
      const owner = await requireDevboxOwner(task.agent_id, identity);
      const absolutePath = safeAbsolutePath(url.searchParams.get('absolutePath'));
      return await readAgentFileResource(req, owner.owner_sso_id!, task.agent_id, absolutePath, absoluteOperation, {
        allowReverse: true, includeEditVersion: true,
      });
    }
    const childPath = safeChildPath(url.searchParams.get('path'));
    const binaryOperation = url.searchParams.get('operation');
    if (binaryOperation === 'download' || binaryOperation === 'preview') {
      if (!childPath) return NextResponse.json({ ok: false, error: '缺少文件路径' }, { status: 400 });
      const extension = childPath.toLowerCase().split('.').pop() ?? '';
      const previewContentType = PREVIEW_CONTENT_TYPES[extension];
      if (binaryOperation === 'preview' && !previewContentType) {
        return NextResponse.json({ ok: false, error: '该文件不支持预览' }, { status: 415 });
      }
      const agentPath = workspaceHomePath(task.task_id, childPath);
      const allowedRoot = workspaceHomeRoot(task.task_id);
      const first = binaryOperation === 'preview'
        ? await readAgentBinaryChunk(identity, task.agent_id, workspacePath(task.task_id, childPath))
        : await readAgentFileBinaryChunk(identity, task.agent_id, agentPath, allowedRoot, 0, 1024 * 1024, true);
      if ('exists' in first && !first.exists) return NextResponse.json({ ok: false, error: '文件不存在' }, { status: 404 });
      const rangeHeader = req.headers.get('range');
      const range = requestedRange(rangeHeader, first.size);
      if (!range) {
        return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${first.size}` } });
      }
      let offset = range.start;
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const remaining = range.end - offset + 1;
            if (remaining <= 0) {
              controller.close();
              return;
            }
            const chunk = offset === 0
              ? first
              : binaryOperation === 'preview'
                ? await readAgentBinaryChunk(identity, task.agent_id, workspacePath(task.task_id, childPath), offset, remaining)
                : await readAgentFileBinaryChunk(identity, task.agent_id, agentPath, allowedRoot, offset, remaining, true);
            const bytes = Buffer.from(chunk.dataBase64, 'base64').subarray(0, remaining);
            if (!bytes.length) {
              controller.close();
              return;
            }
            controller.enqueue(bytes);
            offset += bytes.length;
            if (offset > range.end) controller.close();
          } catch (error) {
            controller.error(error);
          }
        },
      });
      const fileName = childPath.split('/').pop() ?? 'download';
      const headers = new Headers({
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, no-store',
        'Content-Disposition': `${binaryOperation === 'preview' ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(fileName)}`,
        'Content-Length': String(range.end - range.start + 1),
        'Content-Type': previewContentType ?? 'application/octet-stream',
        'X-Content-Type-Options': 'nosniff',
      });
      if (previewContentType === 'image/svg+xml') {
        headers.set('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'");
      }
      if (rangeHeader) headers.set('Content-Range', `bytes ${range.start}-${range.end}/${first.size}`);
      return new Response(stream, { status: rangeHeader ? 206 : 200, headers });
    }
    if (url.searchParams.get('operation') === 'read') {
      if (!childPath) return NextResponse.json({ ok: false, error: '缺少文件路径' }, { status: 400 });
      const result = await readAgentTextFile(
        identity,
        task.agent_id,
        workspaceHomePath(task.task_id, childPath),
        workspaceHomeRoot(task.task_id),
      );
      if (result.kind !== 'file') {
        return NextResponse.json({ ok: false, error: result.kind === 'missing' ? '文件不存在' : '路径不是文件' }, { status: 404 });
      }
      return NextResponse.json({ ok: true, ...result, path: childPath, truncated: result.truncated === true });
    }

    const result = await queryAgentFiles(identity, task.agent_id, {
      path: workspacePath(task.task_id, childPath),
      recursive: false,
      includeHidden: true,
      limit: 500,
      cursor: url.searchParams.get('cursor') ?? undefined,
    });
    const entries = result.entries.map((entry) => ({
      ...entry,
      path: childPath ? `${childPath}/${entry.relativePath}` : entry.relativePath,
    }));
    return NextResponse.json({ ok: true, ...result, entries, path: childPath });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const errorStatus = typeof (err as { status?: unknown } | null)?.status === 'number'
      ? (err as { status: number }).status
      : 502;
    return NextResponse.json({ ok: false, error: message }, { status: errorStatus });
  }
}

export async function POST(req: Request, { params: routeParams }: { params: Promise<{ taskId: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const task = await getTaskForViewer(identity.ssoId, params.taskId);
    if (!task) return NextResponse.json({ ok: false, error: '任务不存在' }, { status: 404 });
    if (task.workspace_kind === 'local') return (await import('@/module/local-chats/access')).localReadOnlyResponse(task)!;
    await requireDevboxUse(task.agent_id, identity);
    const body = await req.json() as { path?: unknown; query?: unknown; fuzzy?: unknown; matchPath?: unknown; exclude?: unknown; cursor?: unknown; cacheVersion?: unknown; cancelActionId?: unknown };
    if (typeof body.cancelActionId === 'string') {
      const action = await getAgentActionResult(task.agent_id, body.cancelActionId);
      const request = action?.request as { path?: string; rootId?: string } | null;
      const root = workspacePath(task.task_id, '');
      if (action?.actionType !== 'file-search' || typeof request?.path !== 'string'
        || (request.path !== root && !request.path.startsWith(`${root}/`))) {
        return NextResponse.json({ ok: false, error: '检索任务不属于当前工作区' }, { status: 403 });
      }
      const cancelled = await dispatchAction(task.agent_id, { type: 'file-search', payload: {
        rootId: 'weacon-home', path: request.path, cancelActionId: body.cancelActionId,
      } });
      return NextResponse.json({ ok: cancelled.ok }, { status: cancelled.ok ? 200 : 502 });
    }
    const childPath = safeChildPath(typeof body.path === 'string' ? body.path : null);
    const query = String(body.query ?? '').trim().slice(0, 200);
    if (!query) return NextResponse.json({ ok: false, error: '请输入文件名' }, { status: 400 });
    const result = await dispatchAction(task.agent_id, {
      type: 'file-search',
      payload: {
        rootId: 'weacon-home',
        path: workspacePath(task.task_id, childPath),
        query,
        kinds: ['file', 'directory'],
        includeHidden: true,
        maxDepth: 50,
        limit: 500,
        exhaustive: true,
        fuzzy: body.fuzzy !== false,
        matchPath: body.matchPath === true,
        exclude: Array.isArray(body.exclude) ? body.exclude.filter((value): value is string => typeof value === 'string').slice(0, 50).map((value) => value.slice(0, 200)) : [],
        cursor: typeof body.cursor === 'string' ? body.cursor.slice(0, 100) : undefined,
        cacheVersion: typeof body.cacheVersion === 'string' ? body.cacheVersion.slice(0, 200) : undefined,
      },
    });
    const response = result.body as { ok?: boolean; error?: string } | null;
    if (!result.ok || response?.ok !== true) {
      return NextResponse.json({ ok: false, error: response?.error ?? '文件检索启动失败' }, { status: result.status });
    }
    return NextResponse.json({ ok: true, actionId: result.actionId, status: 'started' }, { status: 202 });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 502 });
  }
}

export async function PUT(req: Request, { params: routeParams }: { params: Promise<{ taskId: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });

  try {
    const task = await getTaskForManager(identity, params.taskId);
    if (!task) return NextResponse.json({ ok: false, error: '任务不存在' }, { status: 404 });
    if (task.workspace_kind === 'local') return (await import('@/module/local-chats/access')).localReadOnlyResponse(task)!;
    const body = await req.json() as { path?: unknown; absolutePath?: unknown; content?: unknown; editVersion?: unknown };
    if (typeof body.content !== 'string') return NextResponse.json({ ok: false, error: '文件内容必须是字符串' }, { status: 400 });
    if (body.absolutePath !== undefined) {
      const owner = await requireDevboxOwner(task.agent_id, identity);
      if (body.path !== undefined || typeof body.absolutePath !== 'string'
        || typeof body.editVersion !== 'string' || !/^[a-f0-9]{64}$/.test(body.editVersion)) {
        return NextResponse.json({ ok: false, error: '文件路径或编辑版本无效，请重新打开文件' }, { status: 400 });
      }
      const absolutePath = safeAbsolutePath(body.absolutePath);
      const result = await updateAgentTextFile(owner.owner_sso_id!, task.agent_id, absolutePath, body.content, body.editVersion);
      return NextResponse.json({ ok: true, ...result, path: absolutePath });
    }
    await requireDevboxUse(task.agent_id, identity);
    const childPath = safeChildPath(typeof body.path === 'string' ? body.path : null);
    if (!childPath) return NextResponse.json({ ok: false, error: '缺少文件路径' }, { status: 400 });
    const result = await writeAgentTextFile(
      identity,
      task.agent_id,
      workspaceHomePath(task.task_id, childPath),
      body.content,
      workspaceHomeRoot(task.task_id),
    );
    return NextResponse.json({ ok: true, ...result, path: childPath });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ ok: false, error: message }, { status: (err as { status?: number })?.status ?? 502 });
  }
}

export async function PATCH(req: Request, { params: routeParams }: { params: Promise<{ taskId: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const task = await getTaskForManager(identity, params.taskId);
    if (!task) return NextResponse.json({ ok: false, error: '任务不存在' }, { status: 404 });
    if (task.workspace_kind === 'local') return (await import('@/module/local-chats/access')).localReadOnlyResponse(task)!;
    await requireDevboxUse(task.agent_id, identity);
    const body = await req.json() as { operation?: unknown; path?: unknown; name?: unknown };
    if (!['create', 'rename', 'delete'].includes(String(body.operation))) {
      return NextResponse.json({ ok: false, error: '文件操作无效' }, { status: 400 });
    }
    const childPath = safeChildPath(typeof body.path === 'string' ? body.path : null);
    if (!childPath) return NextResponse.json({ ok: false, error: '不能修改工作区根目录' }, { status: 400 });
    const dispatch = await dispatchAction(task.agent_id, {
      type: 'file-write',
      // Deliberately omit content: older agents reject this instead of overwriting a file.
      payload: { operation: body.operation, path: workspaceHomePath(task.task_id, childPath),
        allowedRoot: workspaceHomeRoot(task.task_id), name: body.name },
    }, { persist: false });
    const result = dispatch.body as { ok?: boolean; error?: string } | null;
    if (!dispatch.ok || result?.ok !== true) throw new Error(result?.error ?? '文件操作失败，请检查 Agent 版本');
    return NextResponse.json({ ok: true });
  } catch (error) {
    const status = (error as { status?: number })?.status ?? 502;
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status });
  }
}
