import crypto from 'node:crypto';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

export interface SessionLink {
  url: string;
  platform: string;
  taskId: string;
  chatId: string;
  sessionId?: string;
  provider?: string;
}

interface Descriptor {
  exportId: string;
  status: 'preparing' | 'ready' | 'failed';
  provider: string;
  format?: string;
  sessionId: string;
  snapshotAt?: string;
  byteSize: number;
  sha256: string;
  error?: string;
}

export class SessionDownloadHttpError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

// Timeout is reset while bytes arrive: there is no overall download deadline.
async function request(url: string, init: RequestInit, signal?: AbortSignal, timeout = 30_000) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const touch = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new Error('download connection timed out')), timeout);
    timer.unref();
  };
  const abort = () => controller.abort(signal?.reason);
  const close = () => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  };
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  touch();
  try {
    const response = await fetch(url, { ...init, redirect: 'error', signal: controller.signal });
    return { response, close, touch };
  } catch (error) { close(); throw error; }
}

async function responseError(response: Response): Promise<SessionDownloadHttpError> {
  const body = await response.json().catch(() => null) as { error?: unknown } | null;
  return new SessionDownloadHttpError(String(body?.error ?? `HTTP ${response.status}`), response.status);
}

async function json<T = Descriptor>(url: string, init: RequestInit, signal?: AbortSignal, timeout?: number): Promise<T> {
  const req = await request(url, init, signal, timeout);
  try {
    if (!req.response.ok) throw await responseError(req.response);
    const body = await req.response.json() as T & { ok?: boolean; error?: string };
    if (body.ok !== true) throw new Error(body.error ?? 'invalid export response');
    return body;
  } finally { req.close(); }
}

function retryable(error: unknown): boolean {
  return !(error instanceof SessionDownloadHttpError) || error.status >= 500 || error.status === 408 || error.status === 429;
}

async function retry<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try { return await operation(); }
    catch (error) {
      if (signal?.aborted || attempt >= 2 || !retryable(error)) throw error;
      await delay(250 * 2 ** attempt, undefined, { signal });
    }
  }
}

function endpoint(link: SessionLink, exportId?: string): string {
  const root = `${link.platform}/api/public/chat-session-exports`;
  return exportId ? `${root}/${exportId}?${new URLSearchParams({ taskId: link.taskId, chatId: link.chatId })}` : root;
}

/** Anonymous exact-ID lookup followed by the existing URL download protocol. */
export async function resolveSessionDownload(platform: string, sessionId: string, signal?: AbortSignal): Promise<SessionLink> {
  const url = `${platform}/api/public/chat-session-exports?${new URLSearchParams({ sessionId })}`;
  const resolved = await retry(() => json<{ taskId: string; chatId: string; sessionId: string; provider: string }>(url, {}, signal), signal);
  if (typeof resolved.taskId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(resolved.taskId)
    || typeof resolved.chatId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(resolved.chatId)
    || typeof resolved.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(resolved.sessionId)
    || !['claude-code', 'codex', 'traex', 'pi', 'dsh'].includes(resolved.provider)) throw new Error('invalid resolved session identity');
  if (resolved.sessionId !== sessionId && resolved.chatId !== sessionId) throw new Error('Platform returned a different native session');
  const chatUrl = `${platform}/tasks?${new URLSearchParams({ task: resolved.taskId, chat: resolved.chatId })}`;
  return { url: chatUrl, platform, taskId: resolved.taskId, chatId: resolved.chatId,
    sessionId: resolved.sessionId, provider: resolved.provider };
}

function validateDescriptor(state: Descriptor, link: SessionLink): void {
  if (state.provider === 'dsh' && state.format !== 'dsh-bundle-v1') throw new Error('Agent does not support complete dsh bundles');
  if (!Number.isSafeInteger(state.byteSize) || state.byteSize <= 0 || !/^[a-f0-9]{64}$/.test(state.sha256)
    || !['claude-code', 'codex', 'traex', 'pi', 'dsh'].includes(state.provider) || !state.sessionId) {
    throw new Error('invalid session export descriptor');
  }
  if (link.sessionId !== undefined && (state.sessionId !== link.sessionId || state.provider !== link.provider)) {
    throw new Error('session identity changed after native ID lookup');
  }
}

async function waitReady(link: SessionLink, exportId: string, signal?: AbortSignal): Promise<Descriptor> {
  while (true) {
    const state = await retry(() => json(endpoint(link, exportId), {}, signal), signal);
    if (state.exportId !== exportId) throw new Error('server returned a different exportId');
    if (state.status === 'ready') { validateDescriptor(state, link); return state; }
    if (state.status !== 'preparing') throw new Error(state.error ?? 'session export failed');
    await delay(500, undefined, { signal });
  }
}

async function transfer(link: SessionLink, state: Descriptor, part: string, signal?: AbortSignal): Promise<void> {
  const file = await fs.promises.open(part, 'wx', 0o600);
  try {
    await retry(async () => {
      let offset = (await file.stat()).size;
      if (offset === state.byteSize) return;
      const url = new URL(endpoint(link, state.exportId));
      url.pathname += '/file';
      const req = await request(url.href, {
        headers: { 'Accept-Encoding': 'identity', ...(offset > 0 ? { Range: `bytes=${offset}-`, 'If-Range': `"${state.sha256}"` } : {}) },
      }, signal);
      try {
        const response = req.response;
        if (!response.ok) throw await responseError(response);
        if (response.headers.get('x-weacon-session-sha256') !== state.sha256
          || response.headers.get('x-weacon-session-bytes') !== String(state.byteSize)) {
          throw new Error('session snapshot changed during download');
        }
        if (response.status === 200 && offset > 0) {
          await file.truncate(0);
          offset = 0;
        } else if (offset > 0 && (response.status !== 206
          || response.headers.get('content-range') !== `bytes ${offset}-${state.byteSize - 1}/${state.byteSize}`)) {
          throw new Error('server returned an invalid resume range');
        } else if (response.status !== 200 && response.status !== 206) {
          throw new Error('unexpected download response');
        }
        if (!response.body) throw new Error('download response has no body');
        const reader = response.body.getReader();
        try {
          while (true) {
            signal?.throwIfAborted();
            req.touch();
            const { done, value } = await reader.read();
            req.touch();
            if (done) break;
            if (offset + value.byteLength > state.byteSize) throw new Error('download exceeds declared snapshot size');
            let written = 0;
            while (written < value.byteLength) {
              const result = await file.write(value, written, value.byteLength - written, offset);
              if (result.bytesWritten === 0) throw new Error('failed to advance download file');
              written += result.bytesWritten;
              offset += result.bytesWritten;
            }
          }
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
        if (offset !== state.byteSize) throw new Error('incomplete session download');
      } finally {
        await req.response.body?.cancel().catch(() => {});
        req.close();
      }
    }, signal);
    await file.sync();
  } finally { await file.close(); }
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(part, { highWaterMark: 768 * 1024 })) {
    signal?.throwIfAborted();
    hash.update(chunk);
  }
  if (hash.digest('hex') !== state.sha256) throw new Error('session SHA-256 checksum mismatch');
}

/** Restarts with a fresh snapshot only when the previous one has expired. */
export async function downloadSession(link: SessionLink, target: string, signal?: AbortSignal): Promise<Descriptor> {
  const part = `${target}.part`;
  for (let generation = 0; ; generation++) {
    let exportId: string | undefined;
    try {
      const created = await retry(() => json(endpoint(link), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: link.taskId, chatId: link.chatId }),
      }, signal), signal);
      if (!/^[0-9a-f-]{36}$/i.test(created.exportId)) throw new Error('invalid exportId');
      exportId = created.exportId;
      const state = await waitReady(link, exportId, signal);
      await transfer(link, state, part, signal);
      signal?.throwIfAborted();
      await fs.promises.rename(part, target);
      return state;
    } catch (error) {
      if (signal?.aborted || !(error instanceof SessionDownloadHttpError) || error.status !== 410 || generation >= 2) throw error;
    } finally {
      await fs.promises.rm(part, { force: true });
      if (exportId) {
        await json(endpoint(link, exportId), { method: 'DELETE' }, undefined, 5000).catch(() => {});
      }
    }
  }
}
