import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { readLocalControl } from '../local-control.js';
import type { LocalControlState } from './native-client.js';
import { LocalControlRejected, LocalNativeFailure } from './native-errors.js';
import { atomicJson, homeRegistrations, localChatsRoot, privateDirectory, readJson } from './store.js';

type Provider = 'dsh' | 'antigravity';
interface PromptIdentity {
  provider: Provider;
  bindingFingerprint: string;
  providerHomeKey: string;
  sessionId: string;
}
interface RelayLease {
  protocolVersion: 2;
  pid: number;
  token: string;
  socketPath: string;
}
interface RelayOutcome {
  messageId: string;
  runId: string;
  status: 'accepted' | 'rejected';
  preflightTimedOut?: true;
}

const messageIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const socketDirectoryPrefix = 'weacon-prompt-';
const maxRequestBytes = 200_000;
const leaseLifetimeMs = 30_000;
const preflightTimeoutMs = 8_000;
const rejectedReason = '本地会话暂不可发送，请确认终端状态后重试';
const preflightTimeoutReason = '本地续聊权限检查超时，消息尚未发送';

function socketRoot(): string {
  return fs.realpathSync(process.platform === 'win32' ? os.tmpdir() : '/tmp');
}

function relayDirectory(identity: PromptIdentity): string {
  const locatorId = crypto.createHash('sha256').update(JSON.stringify([
    identity.bindingFingerprint, identity.provider, identity.providerHomeKey, identity.sessionId,
  ])).digest('hex');
  return path.join(localChatsRoot(), 'prompt-relays', locatorId);
}

function outcomeFile(identity: PromptIdentity, messageId: string): string {
  if (!messageIdPattern.test(messageId)) throw new Error('invalid local prompt message ID');
  return path.join(relayDirectory(identity), 'outcomes', `${messageId}.json`);
}

function isOwnedPrivate(stat: fs.Stats): boolean {
  return (stat.mode & 0o077) === 0 && (process.getuid === undefined || stat.uid === process.getuid());
}

function savedOutcomeFile(identity: PromptIdentity, messageId: string): string | undefined {
  const file = outcomeFile(identity, messageId);
  try {
    const stat = fs.lstatSync(file);
    const directory = fs.lstatSync(path.dirname(file));
    const canonical = path.join(fs.realpathSync(localChatsRoot()), path.relative(localChatsRoot(), file));
    if (stat.isFile() && isOwnedPrivate(stat) && directory.isDirectory() && isOwnedPrivate(directory)
      && fs.realpathSync(file) === canonical) return file;
  } catch { /* A missing outcome supplies no native evidence. */ }
}

function isLive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

function isRelaySocket(socketPath: string): boolean {
  try {
    const directory = path.dirname(socketPath);
    const directoryStat = fs.lstatSync(directory);
    const socket = fs.lstatSync(socketPath);
    return path.dirname(directory) === socketRoot() && path.basename(directory).startsWith(socketDirectoryPrefix)
      && path.basename(socketPath) === 'relay.sock' && fs.realpathSync(directory) === directory
      && directoryStat.isDirectory() && isOwnedPrivate(directoryStat) && socket.isSocket() && isOwnedPrivate(socket);
  } catch { return false; }
}

function findRelay(identity: PromptIdentity): RelayLease {
  const directory = relayDirectory(identity);
  const unavailable = () => new LocalNativeFailure('unavailable', 'socket');
  try {
    const root = fs.lstatSync(directory);
    const canonical = path.join(fs.realpathSync(localChatsRoot()), 'prompt-relays', path.basename(directory));
    if (!root.isDirectory() || !isOwnedPrivate(root) || fs.realpathSync(directory) !== canonical) throw unavailable();
    const candidates: RelayLease[] = [];
    const expiredAt = Date.now() - leaseLifetimeMs;
    for (const file of fs.readdirSync(directory)) {
      if (!/^[0-9a-f]{64}\.json$/.test(file)) continue;
      const filename = path.join(directory, file);
      const stat = fs.lstatSync(filename);
      if (!stat.isFile() || !isOwnedPrivate(stat) || stat.mtimeMs < expiredAt) continue;
      const lease = readJson<RelayLease>(filename);
      if (!lease || lease.protocolVersion !== 2 || !Number.isSafeInteger(lease.pid) || lease.pid < 1 || !isLive(lease.pid)
        || lease.token !== file.slice(0, -5) || typeof lease.socketPath !== 'string' || !isRelaySocket(lease.socketPath)) continue;
      candidates.push(lease);
    }
    if (candidates.length !== 1) throw unavailable();
    return candidates[0];
  } catch { throw unavailable(); }
}

export function hasLocalPromptRelay(identity: PromptIdentity): boolean {
  try { return isEnabled(identity) && Boolean(findRelay(identity)); } catch { return false; }
}

function send(res: http.ServerResponse, status: number, body: object): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function isEnabled(identity: PromptIdentity): boolean {
  return readLocalControl()?.bindingFingerprint === identity.bindingFingerprint
    && homeRegistrations().some(home => home.provider === identity.provider && home.providerHomeKey === identity.providerHomeKey
      && home.bindingFingerprint === identity.bindingFingerprint);
}

/** Relay plain text only to the explicit native launcher that already owns this session. */
export async function startLocalPromptRelay(identity: PromptIdentity,
  onPrompt: (text: string, accept: () => void, authorize: () => void, admissionSignal: AbortSignal) => Promise<void>) {
  const directory = privateDirectory(relayDirectory(identity));
  const socketDirectory = fs.mkdtempSync(path.join(socketRoot(), socketDirectoryPrefix));
  const token = crypto.randomBytes(32).toString('hex');
  const lease: RelayLease = { protocolVersion: 2, pid: process.pid, token, socketPath: path.join(socketDirectory, 'relay.sock') };
  const manifest = path.join(directory, `${token}.json`);
  let closed = false;
  let heartbeat: NodeJS.Timeout | undefined;
  let running = false;
  let revision = 0;
  const state = (): LocalControlState => ({ supported: true, active: running, canSend: !running, canSteer: false,
    runId: crypto.createHash('sha256').update(`${token}:${revision}`).digest('hex'),
    ...(running ? { reason: '请等待当前轮次结束后再发送消息' } : {}) });

  async function run<T>(operation: () => Promise<T>): Promise<T> {
    if (closed || running) throw new LocalControlRejected('请等待当前轮次结束后再发送消息');
    running = true;
    revision++;
    try { return await operation(); }
    finally { running = false; revision++; }
  }

  const server = http.createServer({ requestTimeout: 5_000, headersTimeout: 3_000 }, (req, res) => {
    void (async () => {
      if (req.headers.authorization !== `Bearer ${token}` || closed || !isEnabled(identity)) {
        send(res, 403, { ok: false }); return;
      }
      if (req.method === 'GET' && req.url === '/state') { send(res, 200, state()); return; }
      if (req.method !== 'POST' || req.url !== '/prompt') { send(res, 404, { ok: false }); return; }
      let size = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > maxRequestBytes) { send(res, 413, { ok: false }); return; }
        chunks.push(chunk);
      }
      const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 32_000 || /^\s*\//.test(input.text)
        || typeof input.messageId !== 'string' || !messageIdPattern.test(input.messageId)) {
        send(res, 400, { ok: false }); return;
      }
      if (closed || running || typeof input.runId !== 'string' || input.runId !== state().runId
        || !isEnabled(identity) || findRelay(identity).token !== token) {
        send(res, 409, { ok: false }); return;
      }
      const { text, messageId, runId } = input;
      const admission = new AbortController();
      let authorized = false;
      let settled = false;
      const preflightDeadline = performance.now() + preflightTimeoutMs;
      const settle = (status: RelayOutcome['status'], preflightTimedOut?: true) => {
        if (settled) return;
        settled = true;
        clearTimeout(preflightTimer);
        if (!authorized) admission.abort();
        const outcome: RelayOutcome = { messageId, runId, status, ...(preflightTimedOut ? { preflightTimedOut } : {}) };
        // If the HTTP response is lost, the resident Agent can still recover the native decision.
        try { atomicJson(outcomeFile(identity, messageId), outcome); }
        catch { /* A live response still lets the resident Agent save its existing receipt. */ }
        if (!res.destroyed && !res.headersSent) send(res, status === 'accepted' ? 200 : 409, outcome);
      };
      const preflightTimer = setTimeout(() => settle('rejected', true), preflightTimeoutMs);
      res.once('close', () => { if (!authorized) settle('rejected'); });
      const authorize = () => {
        if (!authorized && performance.now() >= preflightDeadline) settle('rejected', true);
        if (closed || settled || authorized || res.destroyed || !isEnabled(identity) || findRelay(identity).token !== token) {
          throw new LocalControlRejected('本地会话连接已失效，请确认终端状态后重试');
        }
        authorized = true;
        clearTimeout(preflightTimer);
      };
      const accept = () => {
        if (!authorized) throw new Error('Native prompt admission was not authorized');
        settle('accepted');
      };
      void run(() => onPrompt(text, accept, authorize, admission.signal))
        .catch(error => { if (!authorized || error instanceof LocalControlRejected) settle('rejected'); })
        .finally(() => {
          clearTimeout(preflightTimer);
          if (settled) return;
          if (!authorized) settle('rejected');
          else if (!res.destroyed && !res.headersSent) send(res, 502, { ok: false });
        });
    })().catch(() => { if (!res.headersSent) send(res, 400, { ok: false }); else res.destroy(); });
  });

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    fs.rmSync(manifest, { force: true });
    if (server.listening) {
      const stopped = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeAllConnections();
      await stopped;
    }
    fs.rmSync(socketDirectory, { recursive: true, force: true });
  }

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(lease.socketPath, () => { server.off('error', reject); resolve(); });
    });
    fs.chmodSync(lease.socketPath, 0o600);
    atomicJson(manifest, lease);
    heartbeat = setInterval(() => {
      try { const now = new Date(); fs.utimesSync(manifest, now, now); }
      catch { /* Discovery will expire a lease that cannot be refreshed. */ }
    }, leaseLifetimeMs / 3);
    heartbeat.unref();
  } catch (error) { await close(); throw error; }
  return { run, close };
}

export class LocalPromptRelayClient {
  private lease?: RelayLease;

  constructor(private readonly identity: PromptIdentity) {}

  async connect(): Promise<void> { this.lease = findRelay(this.identity); }
  async inspect(): Promise<LocalControlState> {
    const value = await this.request('/state');
    if (value.supported !== true || typeof value.canSend !== 'boolean' || typeof value.active !== 'boolean'
      || typeof value.runId !== 'string' || !/^[a-f0-9]{64}$/.test(value.runId)) throw new LocalNativeFailure('protocol', 'loaded');
    return { supported: true, canSend: value.canSend, canSteer: false, active: value.active, runId: value.runId,
      ...(!value.canSend ? { reason: '请等待当前轮次结束后再发送消息' } : {}) };
  }

  async submit(text: string, messageId: string, runId: string): Promise<void> {
    const value = await this.request('/prompt', { text, messageId, runId });
    if (value.messageId !== messageId) throw new LocalNativeFailure('protocol', 'send');
  }

  outcome(messageId: string, runId: string): { status: RelayOutcome['status']; reason?: string } | undefined {
    const file = savedOutcomeFile(this.identity, messageId);
    const value = file ? readJson<RelayOutcome>(file) : null;
    if (value?.messageId !== messageId || value.runId !== runId) return undefined;
    if (value.status === 'accepted') return { status: value.status };
    if (value.status === 'rejected') return { status: value.status, reason: value.preflightTimedOut ? preflightTimeoutReason : rejectedReason };
  }

  clearOutcome(messageId: string): void {
    const file = savedOutcomeFile(this.identity, messageId);
    if (!file) return;
    try { fs.rmSync(file, { force: true }); }
    catch { /* The resident receipt is already saved. */ }
  }

  failure(error: unknown): LocalNativeFailure {
    return error instanceof LocalNativeFailure ? error : new LocalNativeFailure('service', 'send');
  }

  close(): void {}

  private request(url: string, payload?: object): Promise<Record<string, unknown>> {
    const lease = this.lease;
    try {
      if (!lease || findRelay(this.identity).token !== lease.token) throw new Error('relay changed');
    } catch { throw new LocalControlRejected('本地会话已关闭或重新打开，请刷新后重试'); }
    return new Promise((resolve, reject) => {
      const req = http.request({ socketPath: lease.socketPath, path: url, method: payload ? 'POST' : 'GET',
        headers: { authorization: `Bearer ${lease.token}`, connection: 'close' }, signal: AbortSignal.timeout(payload ? 10_000 : 3_000) }, (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('error', reject);
        res.on('data', chunk => {
          raw += chunk;
          if (raw.length > 8_192) res.destroy(new LocalNativeFailure('protocol', 'send'));
        });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            let preflightTimedOut = false;
            if (res.statusCode === 409) {
              try { preflightTimedOut = JSON.parse(raw)?.preflightTimedOut === true; } catch { /* Keep the default reason. */ }
            }
            reject((res.statusCode ?? 500) < 500
              ? new LocalControlRejected(preflightTimedOut ? preflightTimeoutReason : rejectedReason)
              : new LocalNativeFailure('service', 'send'));
            return;
          }
          try { resolve(JSON.parse(raw) as Record<string, unknown>); } catch (error) { reject(error); }
        });
      });
      req.on('error', reject);
      req.end(payload ? JSON.stringify(payload) : undefined);
    });
  }
}
