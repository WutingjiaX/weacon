import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { downloadSession, resolveSessionDownload, type SessionLink } from './session-download-http.js';

export interface DownloadOptions {
  url?: string[];
  urlFile?: string;
  sessionId?: string[];
  weaconUrl?: string;
  output?: string;
  concurrency?: string;
  json?: boolean;
}

interface DownloadItem {
  url?: string;
  requestedSessionId?: string;
  status: 'success' | 'failed';
  error?: string;
  taskId?: string;
  chatId?: string;
  provider?: string;
  sessionId?: string;
  snapshotAt?: string;
  byteSize?: number;
  sha256?: string;
  path?: string;
}

function sessionPlatform(value: string | undefined): string {
  if (!value) throw new Error('--session-id requires --weacon-url or WEACON_URL');
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Platform must be an HTTP(S) base URL without credentials, query or fragment');
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

export function parseSessionUrl(value: string): SessionLink {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('URL must use HTTP(S) without embedded credentials');
  if (!/\/tasks\/?$/.test(url.pathname)) throw new Error('URL must point to the Weacon tasks page');
  const taskId = url.searchParams.get('task');
  const chatId = url.searchParams.get('chat');
  if (url.searchParams.getAll('task').length !== 1 || url.searchParams.getAll('chat').length !== 1
    || !/^[A-Za-z0-9_-]{8,128}$/.test(taskId ?? '') || !/^[A-Za-z0-9_-]{8,128}$/.test(chatId ?? '')) {
    throw new Error('URL must contain exactly one valid task and chat parameter');
  }
  const platform = `${url.origin}${url.pathname.replace(/\/tasks\/?$/, '')}`;
  return { url: value, platform, taskId: taskId!, chatId: chatId! };
}

export async function runSessionDownloads(options: DownloadOptions, signal?: AbortSignal) {
  const concurrency = Number(options.concurrency ?? '3');
  if (!Number.isSafeInteger(concurrency) || concurrency <= 0) throw new Error('--concurrency must be a positive integer');
  const inputs = [...(options.url ?? [])];
  if (options.urlFile) {
    const lines = (await fs.promises.readFile(options.urlFile, 'utf8')).replace(/^\uFEFF/, '').split(/\r?\n/);
    inputs.push(...lines.map((line) => line.trim()).filter((line) => line && !line.startsWith('#')));
  }
  if (!inputs.length && !options.sessionId?.length) throw new Error('provide --url or --url-file, or --session-id');
  signal?.throwIfAborted();
  const parent = path.resolve(options.output?.trim() ? options.output : os.tmpdir());
  await fs.promises.mkdir(parent, { recursive: true, mode: 0o700 });
  const directory = await fs.promises.mkdtemp(path.join(parent, 'weacon-sessions-'));
  const items: DownloadItem[] = [];
  type Target = { link: SessionLink } | { sessionId: string; platform: string };
  const pending: Array<{ target: Target; item: DownloadItem }> = [];
  const seen = new Set<string>();
  for (const input of inputs) {
    try {
      const link = parseSessionUrl(input);
      const key = JSON.stringify([link.platform, link.taskId, link.chatId]);
      if (seen.has(key)) continue;
      seen.add(key);
      const item: DownloadItem = { url: input, taskId: link.taskId, chatId: link.chatId, status: 'failed' };
      items.push(item);
      pending.push({ target: { link }, item });
    } catch (error) {
      items.push({ url: input, status: 'failed', error: error instanceof Error ? error.message : String(error) });
    }
  }
  for (const sessionId of options.sessionId ?? []) {
    const item: DownloadItem = { requestedSessionId: sessionId, status: 'failed' };
    try {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) throw new Error('--session-id must be an exact native session ID');
      const platform = sessionPlatform(options.weaconUrl ?? process.env.WEACON_URL);
      const key = JSON.stringify([platform, 'session', sessionId]);
      if (seen.has(key)) continue;
      seen.add(key);
      pending.push({ target: { sessionId, platform }, item });
    } catch (error) { item.error = error instanceof Error ? error.message : String(error); }
    items.push(item);
  }
  let index = 0;
  const resolvedTargets = new Set<string>();
  await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, async () => {
    while (index < pending.length) {
      const { target: input, item } = pending[index++];
      try {
        signal?.throwIfAborted();
        const link = 'link' in input ? input.link : await resolveSessionDownload(input.platform, input.sessionId, signal);
        const key = JSON.stringify([link.platform, link.taskId, link.chatId]);
        if (resolvedTargets.has(key)) {
          items.splice(items.indexOf(item), 1);
          continue;
        }
        resolvedTargets.add(key);
        Object.assign(item, { url: link.url, taskId: link.taskId, chatId: link.chatId });
        // Isolate identical task/chat IDs from different platforms in a batch.
        const platformKey = crypto.createHash('sha256').update(link.platform).digest('hex').slice(0, 16);
        let target = path.join(directory, platformKey, link.taskId, link.chatId, 'session.jsonl');
        await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        if (!options.json) process.stderr.write(`[weacon-agent] downloading ${link.chatId}…\n`);
        const state = await downloadSession(link, target, signal);
        if (state.provider === 'dsh') {
          const bundle = path.join(path.dirname(target), 'session.dsh.jsonl');
          await fs.promises.link(target, bundle);
          await fs.promises.unlink(target);
          target = bundle;
        }
        Object.assign(item, {
          status: 'success', path: target, provider: state.provider, sessionId: state.sessionId,
          snapshotAt: state.snapshotAt, byteSize: state.byteSize, sha256: state.sha256,
        });
        if (!options.json) process.stderr.write(`[weacon-agent] saved ${target}\n`);
      } catch (error) {
        item.error = signal?.aborted ? 'download cancelled' : error instanceof Error ? error.message : String(error);
        if (!options.json) process.stderr.write(`[weacon-agent] failed ${item.chatId ?? item.requestedSessionId}: ${item.error}\n`);
      }
    }
  }));
  const manifest = {
    directory, createdAt: new Date().toISOString(),
    succeeded: items.filter((item) => item.status === 'success').length,
    failed: items.filter((item) => item.status === 'failed').length,
    items,
  };
  await fs.promises.writeFile(path.join(directory, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  return manifest;
}
