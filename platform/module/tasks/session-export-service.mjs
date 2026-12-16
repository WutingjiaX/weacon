import { randomUUID } from 'node:crypto';

const ID = /^[A-Za-z0-9_-]{8,128}$/;
const NATIVE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const EXPORT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CHUNK_BYTES = 768 * 1024;
const COMMON_HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

export class SessionExportError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function json(body, status = 200, headers = {}) {
  return Response.json(body, { status, headers: { ...COMMON_HEADERS, ...headers } });
}

export function sessionExportError(error) {
  return json({ ok: false, error: error instanceof Error ? error.message : String(error) },
    error instanceof SessionExportError ? error.status : 500);
}

export function sessionExportRange(value, size) {
  if (!value) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) return null;
  if (!match[1]) {
    const suffix = Number(match[2]);
    return Number.isSafeInteger(suffix) && suffix > 0
      ? { start: Math.max(0, size - suffix), end: size - 1 } : null;
  }
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) return null;
  return { start, end: Math.min(end, size - 1) };
}

/**
 * @typedef {{taskId: string, chatId: string, sessionId: string | null, provider: string, agentId: string,
 *   localSession?: {locatorId: string, providerHomeKey: string, sessionId: string}}} PublicSession
 */

/**
 * Public link-scoped export: deliberately no user authentication. Database
 * resolution and agent-side metadata bind every operation to the exact chat.
 * @param {{
 *   loadSession: (taskId: string, chatId: string) => Promise<PublicSession | null>,
 *   loadSessionById?: (sessionId: string) => Promise<PublicSession | null>,
 *   dispatch: (agentId: string, action: {type: string, payload: Record<string, unknown>},
 *     options: {timeoutMs: number}) => Promise<{ok: boolean, status: number, body: unknown}>
 * }} dependencies
 */
export function createSessionExportService({ loadSession, loadSessionById, dispatch }) {
  async function context(taskId, chatId) {
    if (!ID.test(String(taskId ?? '')) || !ID.test(String(chatId ?? ''))) {
      throw new SessionExportError('invalid taskId or chatId');
    }
    const session = await loadSession(taskId, chatId);
    if (!session) throw new SessionExportError('chat not found in task', 404);
    if (!session.sessionId) throw new SessionExportError('chat has no native session yet', 409);
    return session;
  }

  async function action(session, exportId, operation, extra = {}) {
    if (!EXPORT_ID.test(exportId)) throw new SessionExportError('invalid exportId');
    const result = await dispatch(session.agentId, {
      type: 'chat-session-transfer',
      payload: { operation, exportId, taskId: session.taskId, chatId: session.chatId,
        sessionId: session.sessionId, provider: session.provider,
        ...(session.localSession ? { localSession: session.localSession } : {}), ...extra },
    }, { timeoutMs: 30_000 });
    const body = result.body ?? {};
    if (!result.ok || body.ok !== true) {
      const message = String(body.error ?? `Agent export failed (${result.status})`);
      if (message.includes('unsupported operation')) throw new SessionExportError('Agent needs an update to support session downloads', 409);
      if (message.includes('not found or expired')) throw new SessionExportError(message, 410);
      if (message.includes('does not belong')) throw new SessionExportError(message, 404);
      if (message.includes('source session not found')) throw new SessionExportError(message, 404);
      throw new SessionExportError(message, result.status >= 500 ? result.status : 502);
    }
    return body.result ?? {};
  }

  async function resolve(req) {
    const query = new URL(req.url).searchParams;
    return context(query.get('taskId'), query.get('chatId'));
  }

  async function descriptor(session, exportId) {
    const state = await action(session, exportId, 'download-status');
    if (state.status === 'ready' && (!Number.isSafeInteger(state.byteSize) || state.byteSize <= 0
      || !/^[a-f0-9]{64}$/.test(state.sha256))) throw new SessionExportError('invalid Agent export descriptor', 502);
    if (session.provider === 'dsh' && state.format !== 'dsh-bundle-v1') throw new SessionExportError('Agent needs an update for complete dsh bundles', 409);
    return state;
  }

  return {
    async lookup(req) {
      const query = new URL(req.url).searchParams;
      const ids = query.getAll('sessionId');
      if (ids.length !== 1 || !NATIVE_ID.test(ids[0]) || [...query.keys()].some((key) => key !== 'sessionId')) {
        throw new SessionExportError('provide one exact native sessionId');
      }
      if (!loadSessionById) throw new SessionExportError('Platform needs an update for native session downloads', 409);
      const session = await loadSessionById(ids[0]);
      if (!session) throw new SessionExportError('session not available for public download', 404);
      if (!session.sessionId) throw new SessionExportError('chat has no native session yet', 409);
      return json({ ok: true, taskId: session.taskId, chatId: session.chatId,
        sessionId: session.sessionId, provider: session.provider });
    },
    async prepare(req) {
      let input;
      try { input = await req.json(); } catch { throw new SessionExportError('invalid JSON body'); }
      const session = await context(input?.taskId, input?.chatId);
      const exportId = randomUUID();
      const state = await action(session, exportId, 'download-init');
      return json({ ok: true, ...state, exportId }, 202);
    },
    async status(req, exportId) {
      return json({ ok: true, ...await descriptor(await resolve(req), exportId) });
    },
    async cleanup(req, exportId) {
      const session = await resolve(req);
      try { await action(session, exportId, 'download-cleanup'); }
      catch (error) { if (!(error instanceof SessionExportError) || error.status !== 410) throw error; }
      return json({ ok: true });
    },
    async file(req, exportId) {
      const session = await resolve(req);
      const state = await descriptor(session, exportId);
      if (state.status !== 'ready') throw new SessionExportError(state.error ?? 'export is still preparing', 409);
      const etag = `"${state.sha256}"`;
      const requested = req.headers.get('range');
      const useRange = requested && (!req.headers.has('if-range') || req.headers.get('if-range') === etag);
      const range = sessionExportRange(useRange ? requested : null, state.byteSize);
      if (!range) return json({ ok: false, error: 'invalid byte range' }, 416, { 'Content-Range': `bytes */${state.byteSize}` });
      let offset = range.start;
      let closed = false;
      let abort;
      const stream = new ReadableStream({
        start(controller) {
          abort = () => {
            if (!closed) { closed = true; controller.error(new Error('download aborted')); }
            req.signal.removeEventListener('abort', abort);
          };
          if (req.signal.aborted) abort();
          else req.signal.addEventListener('abort', abort, { once: true });
        },
        async pull(controller) {
          if (closed) return;
          try {
            const length = Math.min(CHUNK_BYTES, range.end - offset + 1);
            const chunk = await action(session, exportId, 'download-read', { offset, length });
            if (closed) return;
            const bytes = Buffer.from(String(chunk.dataBase64 ?? ''), 'base64');
            if (chunk.offset !== offset || bytes.length !== length) throw new Error('invalid Agent export chunk');
            offset += bytes.length;
            controller.enqueue(bytes);
            if (offset > range.end) {
              closed = true;
              req.signal.removeEventListener('abort', abort);
              controller.close();
            }
          } catch (error) {
            if (!closed) { closed = true; controller.error(error); }
            req.signal.removeEventListener('abort', abort);
          }
        },
        cancel() {
          closed = true;
          req.signal.removeEventListener('abort', abort);
          // Preserve the snapshot for Range retries; DELETE or TTL removes it.
        },
      }, { highWaterMark: 0 });
      return new Response(stream, {
        status: useRange ? 206 : 200,
        headers: {
          ...COMMON_HEADERS,
          'Content-Type': 'application/x-ndjson',
          'Content-Disposition': session.provider === 'dsh' ? 'attachment; filename="session.dsh.jsonl"' : 'attachment; filename="session.jsonl"',
          'Content-Length': String(range.end - range.start + 1),
          'Accept-Ranges': 'bytes', ETag: etag,
          'X-Accel-Buffering': 'no',
          'X-Weacon-Session-SHA256': state.sha256,
          'X-Weacon-Session-Bytes': String(state.byteSize),
          'X-Weacon-Provider': session.provider,
          ...(session.provider === 'dsh' ? { 'X-Weacon-Session-Format': 'dsh-bundle-v1' } : {}),
          'X-Weacon-Session-Id': session.sessionId,
          ...(useRange ? { 'Content-Range': `bytes ${range.start}-${range.end}/${state.byteSize}` } : {}),
        },
      });
    },
  };
}
