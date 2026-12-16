import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import path from 'node:path';
import { readAgentBinaryChunk, readAgentFile, readAgentFileBinaryChunk, readAgentTextFile } from '@/module/agents/files';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { getChat, getChatForOperator, getTaskForChatOwner } from '@/module/tasks/registry';
import { getAgent } from '@/module/agents/registry';
import { allowedAbsoluteImageRoot } from '@/app/lib/localImagePath.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function json(body: object, status = 200) {
	return NextResponse.json(body, {
		status,
		headers: { 'Cache-Control': 'private, no-store' },
	});
}

function safeWeaconPath(value: string | null): string | null {
	if (!value || value.startsWith('/') || value.includes('\\') || value.includes('\0')) return null;
	const segments = value.split('/');
	if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return null;
	return value;
}

const ABSOLUTE_IMAGE_CONTENT_TYPES: Record<string, string> = {
	'.avif': 'image/avif',
	'.bmp': 'image/bmp',
	'.gif': 'image/gif',
	'.ico': 'image/x-icon',
	'.jpeg': 'image/jpeg',
	'.jpg': 'image/jpeg',
	'.png': 'image/png',
	'.svg': 'image/svg+xml',
	'.webp': 'image/webp',
};

function safeAbsolutePath(value: string | null): string | null {
	if (!value || value.includes('\0') || !path.isAbsolute(value)) return null;
	return path.resolve(value);
}

function requestedRange(value: string | null, size: number): { start: number; end: number } | null {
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

export async function GET(request: Request) {
	const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
	const identity = token ? parseSession(token) : null;
	if (!identity) return json({ ok: false, error: '未登录' }, 401);

	const url = new URL(request.url);
	const chatId = url.searchParams.get('chatId')?.trim();
	const resourcePath = safeWeaconPath(url.searchParams.get('path'));
	const absolutePath = safeAbsolutePath(url.searchParams.get('absolutePath'));
	if (!chatId || (!resourcePath && !absolutePath)) return json({ ok: false, error: '资源地址无效' }, 400);

	try {
		// Shared continuation grants only current Task resources; generic DevBox reads remain protected.
		const chat = await getChat(identity.ssoId, chatId)
      ?? await getChatForOperator(identity.ssoId, chatId, { allowSharedContinue: true });
		if (!chat) return json({ ok: false, error: '资源不存在' }, 404);
		const task = await getTaskForChatOwner(chat.owner_sso_id, chat.task_id);
		if (!task) return json({ ok: false, error: '资源不存在' }, 404);
    const shared = 'viewer_access' in chat && chat.viewer_access === 'shared';
    const access = shared ? (await getAgent(task.agent_id))?.owner_sso_id : identity;
    if (!access) return json({ ok: false, error: '资源不存在' }, 404);
    const sharedRoot = resourcePath && [
      `tasks/${task.task_id}/worktree`, `tasks/${task.task_id}/sessions/codex/generated_images`, `tmp/resource/${chat.chat_id}`,
    ].find((root) => resourcePath.startsWith(`${root}/`));
    if (shared && resourcePath && !sharedRoot) return json({ ok: false, error: '资源不属于当前对话工作区' }, 403);
    const readRelative = async (offset = 0, length = 1024 * 1024) => {
      if (!shared) return readAgentBinaryChunk(access, task.agent_id, resourcePath!, offset, length);
      const chunk = await readAgentFileBinaryChunk(access, task.agent_id, `~/.weacon/${resourcePath}`, `~/.weacon/${sharedRoot}`, offset, length, true);
      if (!chunk.exists) throw new Error('资源不存在');
      const extension = path.extname(resourcePath!).toLowerCase();
      return { ...chunk, path: resourcePath!, mimeType: ABSOLUTE_IMAGE_CONTENT_TYPES[extension]
        ?? ({ '.pdf': 'application/pdf', '.json': 'application/json', '.txt': 'text/plain' } as Record<string, string>)[extension]
        ?? 'application/octet-stream' };
    };


		if (absolutePath) {
			const mimeType = ABSOLUTE_IMAGE_CONTENT_TYPES[path.extname(absolutePath).toLowerCase()];
			if (!mimeType || url.searchParams.get('format') !== 'image') return json({ ok: false, error: '资源类型不支持内联预览' }, 415);
			const allowedRoot = allowedAbsoluteImageRoot(absolutePath, task.task_id, chat.chat_id, !shared);
			if (!allowedRoot) return json({ ok: false, error: '图片仅支持当前工作区、任务生成图、当前会话附件或 /tmp 路径' }, 403);
			const first = await readAgentFileBinaryChunk(access, task.agent_id, absolutePath, allowedRoot, 0, 1024 * 1024, shared);
			if (!first.exists) return json({ ok: false, error: '资源不存在' }, 404);
			const rangeHeader = request.headers.get('range');
			const range = requestedRange(rangeHeader, first.size);
			if (!range) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${first.size}` } });
			const headers = new Headers({
				'Accept-Ranges': 'bytes',
				'Cache-Control': 'private, no-store',
				'Content-Disposition': 'inline',
				'Content-Length': String(range.end - range.start + 1),
				'Content-Type': mimeType,
				'X-Content-Type-Options': 'nosniff',
			});
			if (mimeType === 'image/svg+xml') {
				headers.set('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'");
			}
			if (rangeHeader) headers.set('Content-Range', `bytes ${range.start}-${range.end}/${first.size}`);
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
							: await readAgentFileBinaryChunk(access, task.agent_id, absolutePath, allowedRoot, offset, remaining, shared);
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
			return new Response(stream, { status: rangeHeader ? 206 : 200, headers });
		}
		if (url.searchParams.get('format') === 'binary' || url.searchParams.get('format') === 'image') {
			// Always validate and discover metadata from offset zero, even when the
			// browser's first PDF request starts at a later range.
			const first = await readRelative();
			if (url.searchParams.get('metadata') === '1') {
				return json({ ok: true, path: first.path, mimeType: first.mimeType, size: first.size });
			}
			const rangeHeader = request.headers.get('range');
			const range = requestedRange(rangeHeader, first.size);
			if (!range) {
				return new Response(null, {
					status: 416,
					headers: { 'Content-Range': `bytes */${first.size}` },
				});
			}
			const headers = new Headers({
				'Accept-Ranges': 'bytes',
				'Cache-Control': 'private, no-store',
				'Content-Disposition': 'inline',
				'Content-Length': String(range.end - range.start + 1),
				'Content-Type': first.mimeType,
				'X-Content-Type-Options': 'nosniff',
			});
			if (rangeHeader) headers.set('Content-Range', `bytes ${range.start}-${range.end}/${first.size}`);
			if (first.mimeType === 'image/svg+xml') {
				headers.set('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'");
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
							: await readRelative(offset, remaining);
						const bytes = Buffer.from(chunk.dataBase64, 'base64').subarray(0, remaining);
						if (!bytes.length) throw new Error('DevBox returned an empty resource chunk');
						controller.enqueue(bytes);
						offset += bytes.length;
						if (offset > range.end) controller.close();
					} catch (error) {
						controller.error(error);
					}
				},
			});
			return new Response(stream, { status: rangeHeader ? 206 : 200, headers });
		}
		const resource = shared
      ? await readAgentTextFile(access, task.agent_id, `~/.weacon/${resourcePath}`, `~/.weacon/${sharedRoot}`)
      : await readAgentFile(access, task.agent_id, resourcePath!);
		return json({ ok: true, ...resource });
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const notFound = message === 'DevBox 不存在' || message.includes('not a file') || message.includes('cannot read');
		return json({ ok: false, error: notFound ? '资源不存在' : message }, notFound ? 404 : 502);
	}
}
