import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { spawnSync } from 'node:child_process';
import { botContextDownloadRoot } from './bot-context-runtime.js';

const ID = /^[A-Za-z0-9_-]{1,64}$/;
export class BotContextHttpError extends Error { constructor(message: string, readonly status: number) { super(message); } }
export interface BotContextScope { taskId: string; chatId: string; workspace: string; turnId: string }
interface ExportState {
  ok: boolean; exportId: string; status: string; byteSize: number; sha256: string;
  provider: string; sessionId: string; snapshotAt: string; error?: string;
}
interface DownloadItem {
  chatId: string; status: 'success' | 'failed'; error?: string; path?: string;
  requestedSessionId?: string; snapshotId?: string;
  taskId?: string; requirementName?: string; groupId?: string; chatName?: string;
  provider?: string; sessionId?: string; snapshotAt?: string; byteSize?: number; sha256?: string;
}
export interface BotContextSelection { sessionId?: string; provider?: string; snapshotId?: string }

export function botContextConnection(env = process.env): { url: string; token: string } {
  const url = env.WEACON_AGENT_LOCAL_URL, token = env.WEACON_TASK_CONTEXT_TOKEN;
  if (!url || !token) throw new Error('bot-context 必须在 Weacon Bot 对话中运行');
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(parsed.hostname)
    || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) throw new Error('Agent broker 必须是本机回环 HTTP 地址');
  return { url: `${parsed.origin}/internal/bot-context`, token };
}

export class BotContextClient {
  constructor(private connection = botContextConnection(), private signal?: AbortSignal) {}

  private async open(body: Record<string, unknown>, headers: Record<string, string> = {}) {
    const controller = new AbortController();
    const abort = () => controller.abort(this.signal?.reason);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const touch = () => { clearTimeout(timer); timer = setTimeout(() => controller.abort(new Error('Bot context connection timed out')), 40_000); timer.unref(); };
    const close = () => { clearTimeout(timer); this.signal?.removeEventListener('abort', abort); controller.abort(); };
    if (this.signal?.aborted) abort(); else this.signal?.addEventListener('abort', abort, { once: true });
    touch();
    try {
      const response = await fetch(this.connection.url, { method: 'POST', redirect: 'error', signal: controller.signal,
        headers: { authorization: `Bearer ${this.connection.token}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
      if (!response.ok) {
        const error = await response.json().catch(() => ({})) as { error?: string };
        throw new BotContextHttpError(error.error || `HTTP ${response.status}`, response.status);
      }
      return { response, touch, close };
    } catch (error) { close(); throw error; }
  }

  async json(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const request = await this.open(body);
    try {
      const result = await request.response.json() as Record<string, unknown>;
      if (result.ok !== true) throw new Error(String(result.error ?? 'invalid Bot context response'));
      return result;
    } finally { request.close(); }
  }

  async scope(): Promise<BotContextScope> {
    const value = await this.json({ operation: 'scope' });
    if (!ID.test(String(value.chatId)) || !ID.test(String(value.taskId)) || !ID.test(String(value.turnId)) || typeof value.workspace !== 'string' || !path.isAbsolute(value.workspace)) throw new Error('invalid Bot context scope');
    return value as unknown as BotContextScope;
  }

  async grep(query: Record<string, unknown>, waitMs = 120_000): Promise<Record<string, unknown>> {
    if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 600_000) throw new Error('wait-ms must be 0–600000');
    const searchId = query.searchId;
    let state = await this.json(searchId ? { operation: 'grep-status', searchId } : { ...query, operation: 'grep-init' });
    if (typeof state.searchId !== 'string' || !/^[0-9a-f-]{36}$/i.test(state.searchId)) throw new Error('invalid search identity');
    const id = state.searchId, deadline = Date.now() + waitMs;
    while (state.status === 'running' && Date.now() < deadline) {
      await delay(250, undefined, { signal: this.signal });
      state = await this.json({ operation: 'grep-status', searchId: id });
      if (state.searchId !== id) throw new Error('search identity changed');
    }
    if (state.status === 'running') return state;
    return this.json({ operation: 'grep-results', searchId: id });
  }

  private async retry<T>(work: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      this.signal?.throwIfAborted();
      try { return await work(); }
      catch (error) {
        if (this.signal?.aborted || attempt >= 2 || error instanceof BotContextHttpError && error.status < 500 && ![408, 429].includes(error.status)) throw error;
        await delay(250 * 2 ** attempt, undefined, { signal: this.signal });
      }
    }
  }

  private async transfer(chatId: string, state: ExportState, target: string): Promise<void> {
    const part = `${target}.part`;
    const file = await fs.promises.open(part, 'wx', 0o600);
    try {
      await this.retry(async () => {
        let offset = (await file.stat()).size;
        if (offset === state.byteSize) return;
        const request = await this.open({ operation: 'export-file', chatId, exportId: state.exportId },
          offset ? { range: `bytes=${offset}-`, 'if-range': `"${state.sha256}"` } : {});
        try {
          const response = request.response;
          if (response.headers.get('x-weacon-session-sha256') !== state.sha256 || response.headers.get('x-weacon-session-bytes') !== String(state.byteSize)) throw new Error('session snapshot changed');
          if (response.status === 200 && offset) { await file.truncate(0); offset = 0; }
          else if (offset && (response.status !== 206 || response.headers.get('content-range') !== `bytes ${offset}-${state.byteSize - 1}/${state.byteSize}`)) throw new Error('invalid resume range');
          else if (![200, 206].includes(response.status)) throw new Error('invalid session response');
          if (!response.body) throw new Error('empty session response');
          for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
            this.signal?.throwIfAborted(); request.touch();
            if (offset + chunk.byteLength > state.byteSize) throw new Error('session exceeds declared size');
            let written = 0;
            while (written < chunk.byteLength) {
              const result = await file.write(chunk, written, chunk.byteLength - written, offset);
              if (!result.bytesWritten) throw new Error('session write did not advance');
              written += result.bytesWritten; offset += result.bytesWritten;
            }
          }
          if (offset !== state.byteSize) throw new Error('incomplete session download');
        } finally { request.close(); }
      });
      await file.sync();
    } finally { await file.close(); }
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(part)) { this.signal?.throwIfAborted(); hash.update(chunk); }
    if (hash.digest('hex') !== state.sha256) throw new Error('session SHA-256 checksum mismatch');
  }

  async download(chatId: string, target: string, scope: BotContextScope, selection: BotContextSelection = {}): Promise<DownloadItem> {
    let exportId: string | undefined;
    try {
      const metadata = await this.retry(() => this.json({ operation: 'export-init', ...(chatId ? { chatId } : {}), ...selection }));
      if (typeof metadata.exportId !== 'string' || !/^[0-9a-f-]{36}$/i.test(metadata.exportId) || !ID.test(String(metadata.chatId))
        || chatId && metadata.chatId !== chatId || selection.sessionId && metadata.sessionId !== selection.sessionId
        || selection.provider && metadata.provider !== selection.provider || selection.snapshotId && metadata.exportId !== selection.snapshotId) throw new Error('invalid export identity');
      chatId = String(metadata.chatId);
      exportId = metadata.exportId;
      let state: ExportState;
      while (true) {
        state = await this.retry(() => this.json({ operation: 'export-status', chatId, exportId })) as unknown as ExportState;
        if (state.exportId !== exportId) throw new Error('export identity changed');
        if (state.status === 'ready') break;
        if (state.status !== 'preparing') throw new Error(state.error || 'session export failed');
        await delay(500, undefined, { signal: this.signal });
      }
      if (!Number.isSafeInteger(state.byteSize) || state.byteSize <= 0 || !/^[a-f0-9]{64}$/.test(state.sha256)
        || !['claude-code', 'codex', 'traex', 'pi', 'dsh'].includes(state.provider) || !state.sessionId || !Number.isFinite(Date.parse(state.snapshotAt))) throw new Error('invalid session descriptor');
      if (state.sessionId !== metadata.sessionId || state.provider !== metadata.provider) throw new Error('session identity changed');
      await this.transfer(chatId, state, target);
      const current = await this.scope();
      if (current.turnId !== scope.turnId || current.chatId !== scope.chatId || current.workspace !== scope.workspace) throw new Error('Bot context changed during download');
      this.signal?.throwIfAborted();
      await fs.promises.rename(`${target}.part`, target);
      return { chatId, status: 'success', path: target, taskId: String(metadata.taskId), requirementName: String(metadata.requirementName ?? ''),
        groupId: String(metadata.groupId ?? ''), chatName: String(metadata.chatName ?? ''), provider: state.provider, sessionId: state.sessionId,
        snapshotAt: state.snapshotAt, byteSize: state.byteSize, sha256: state.sha256,
        ...(selection.sessionId ? { requestedSessionId: selection.sessionId } : {}), ...(selection.snapshotId ? { snapshotId: selection.snapshotId } : {}) };
    } finally {
      await fs.promises.rm(`${target}.part`, { force: true });
      // Best effort: a failed/disconnected cleanup is also covered by export TTL.
      // Search owns selected snapshots: later hits, downloads and continuation pages still need them.
      if (exportId && !selection.snapshotId) await this.json({ operation: 'export-cleanup', chatId, exportId }).catch(() => {});
    }
  }
}

function excludeFromGit(workspace: string): void {
  const top = spawnSync('git', ['-C', workspace, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 5000 });
  if (top.status !== 0) return;
  const relative = path.relative(top.stdout.trim(), workspace);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('workspace does not belong to Git root');
  const result = spawnSync('git', ['-C', workspace, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'], { encoding: 'utf8', timeout: 5000 });
  if (result.status !== 0) throw new Error('cannot locate local Git exclusion file');
  const prefix = relative ? `${relative.split(path.sep).join('/')}/` : '';
  const file = result.stdout.trim(), rule = `/${prefix.replace(/[\\*?\[\]!#]/g, '\\$&')}.weacon-context/bot-history/`;
  const previous = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (!previous.split(/\r?\n/).includes(rule)) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.appendFileSync(file, `\n${rule}\n`); }
}

export async function runBotContextDownloads(client: BotContextClient, chatIds: string[], concurrency = 3, selection: BotContextSelection = {}) {
  const ids = [...new Set(chatIds.map((id) => id.trim()).filter(Boolean))];
  if ((!ids.length && !selection.sessionId) || ids.some((id) => !ID.test(id))) throw new Error('至少提供一个合法的 Chat ID 或 Session ID');
  if ((selection.sessionId || selection.snapshotId || selection.provider) && ids.length > 1) throw new Error('session/provider/snapshot selection requires a single target');
  if (!ids.length) ids.push(''); // Platform resolves the exact native ID under the Bot ACL.
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new Error('concurrency must be 1–8');
  const scope = await client.scope();
  const root = botContextDownloadRoot(scope.workspace, scope.chatId);
  excludeFromGit(scope.workspace);
  // Lazy retention: only this Chat's private batches; no traversal into other workspaces.
  for (const entry of await fs.promises.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('batch-')) continue;
    const directory = path.join(root, entry.name), stat = await fs.promises.lstat(directory);
    if (Date.now() - stat.mtimeMs > 7 * 86400_000) await fs.promises.rm(directory, { recursive: true, force: true });
  }
  const directory = await fs.promises.mkdtemp(path.join(root, 'batch-'));
  const items: DownloadItem[] = ids.map((chatId) => ({ chatId, status: 'failed', ...(selection.sessionId ? { requestedSessionId: selection.sessionId } : {}) }));
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, async () => {
    while (index < items.length) {
      const item = items[index++], target = path.join(directory, item.chatId || 'selected-session', 'session.jsonl');
      try {
        await fs.promises.mkdir(path.dirname(target), { mode: 0o700 });
        Object.assign(item, await client.download(item.chatId, target, scope, selection));
      }
      catch (error) { item.error = error instanceof Error ? error.message : String(error); }
    }
  }));
  const manifestPath = path.join(directory, 'manifest.json');
  const manifest = { version: 1, directory, manifestPath, taskId: scope.taskId, chatId: scope.chatId, createdAt: new Date().toISOString(),
    succeeded: items.filter((item) => item.status === 'success').length, failed: items.filter((item) => item.status === 'failed').length, items };
  await fs.promises.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  return manifest;
}
