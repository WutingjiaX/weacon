import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { AppServerResponseError } from '../app-server-response-error.js';
import { withUserLocalBin } from '../provider-process-env.js';

export type Row = Record<string, unknown>;
export function row(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
}
export function agyCommand(): string { return process.env.WEACON_ANTIGRAVITY_CLI || 'agy'; }

/** Credentials stay on the device; never inherit the resident Agent's binding key. */
export function agyEnvironment(context: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(withUserLocalBin())) {
    if (/^(HOME|PATH|USER|LOGNAME|SHELL|LANG|LC_.*|TZ|TMPDIR|SSH_AUTH_SOCK|DBUS_SESSION_BUS_ADDRESS|XDG_.*|GEMINI_.*|GOOGLE_.*|GCP_.*|AGY_.*|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|https?_proxy|all_proxy|no_proxy|SSL_CERT_.*|NODE_EXTRA_CA_CERTS)$/.test(key)) env[key] = value;
  }
  return { ...env, ...context, WEACON_MANAGED_SESSION: '1' };
}

export function antigravitySystemPrompt(capabilities: Row, prompt: string): Row {
  if (!prompt) return {};
  if (row(capabilities.sessionCapabilities).systemPrompt) return { systemPrompt: { mode: 'append', content: [{ type: 'text', text: prompt }] } };
  if (row(row(row(capabilities._meta).antigravity).systemPrompt).append === true) return { _meta: { antigravity: { systemPrompt: { append: prompt } } } };
  throw new Error('Antigravity CLI does not support Weacon system instructions');
}

export class AcpClient {
  readonly child: ChildProcessWithoutNullStreams;
  readonly closed: Promise<void>;
  private sequence = 0;
  private pending = new Map<number, { resolve(value: Row): void; reject(error: Error): void; timer?: NodeJS.Timeout }>();
  private ended = false;
  private streamsClosed = false;
  private killSent = false;
  private closing?: Promise<void>;
  private stderr = '';
  private resolveClosed!: () => void;
  onUpdate: (params: Row) => void = () => {};
  onRequest: (method: string, params: Row) => Promise<unknown> = async () => { throw new Error('unsupported ACP client request'); };

  constructor(cwd: string, env: NodeJS.ProcessEnv = agyEnvironment(), permissions: 'managed' | 'native' = 'managed') {
    this.closed = new Promise(resolve => { this.resolveClosed = resolve; });
    this.child = spawn(agyCommand(), permissions === 'native' ? ['acp'] : ['acp', '--dangerously-skip-permissions'], {
      cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32',
    });
    let buffer = '';
    const decoder = new StringDecoder('utf8');
    this.child.stdout.on('data', (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      // An image/tool response can be large; cap malformed unterminated frames.
      if (buffer.length > 32 * 1024 * 1024) { this.fail(new Error('Antigravity ACP frame exceeds 32 MiB')); this.kill(); return; }
      for (;;) {
        const end = buffer.indexOf('\n');
        if (end < 0) break;
        const line = buffer.slice(0, end).trim(); buffer = buffer.slice(end + 1);
        if (!line) continue;
        try { this.receive(row(JSON.parse(line))); }
        catch { this.fail(new Error('Invalid Antigravity ACP JSON response')); this.kill(); return; }
      }
    });
    this.child.stderr.on('data', (chunk: Buffer) => { this.stderr = (this.stderr + chunk.toString('utf8')).slice(-8192); });
    this.child.stdin.on('error', () => this.fail(new Error('Antigravity ACP input closed')));
    this.child.once('error', error => this.fail(new Error(`Antigravity could not start: ${error.message}`)));
    this.child.once('exit', (code, signal) => {
      // Descendants can keep stdout/stderr open after the leader has exited.
      // Reject RPCs immediately, then reap the group while we still own it.
      this.fail(new Error(`Antigravity ACP exited (${code ?? signal})${this.stderr ? ': ' + this.stderr : ''}`));
      this.kill();
    });
    this.child.once('close', code => {
      this.streamsClosed = true;
      this.fail(new Error(`Antigravity ACP exited (${code ?? 'signal'})${this.stderr ? ': ' + this.stderr : ''}`));
      this.resolveClosed();
    });
  }

  private fail(error: Error): void {
    this.ended = true;
    for (const entry of this.pending.values()) { if (entry.timer) clearTimeout(entry.timer); entry.reject(error); }
    this.pending.clear();
  }
  private write(message: Row): void {
    if (this.ended || this.child.stdin.destroyed) throw new Error('Antigravity ACP connection is closed');
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }
  private receive(message: Row): void {
    if (typeof message.method === 'string') {
      const params = row(message.params);
      if (message.id === undefined) { if (message.method === 'session/update') this.onUpdate(params); return; }
      void this.onRequest(message.method, params).then(
        result => { if (!this.ended) this.write({ id: message.id, result }); },
        error => { if (!this.ended) this.write({ id: message.id, error: { code: -32602, message: error instanceof Error ? error.message : String(error) } }); },
      ).catch(() => {});
      return;
    }
    const entry = this.pending.get(Number(message.id));
    if (!entry) return;
    this.pending.delete(Number(message.id));
    if (entry.timer) clearTimeout(entry.timer);
    if (message.error) {
      const error = row(message.error);
      entry.reject(new AppServerResponseError(String(error.message || 'Antigravity ACP request failed'), typeof error.code === 'number' ? error.code : undefined));
    } else entry.resolve(row(message.result));
  }
  request(method: string, params: Row, timeoutMs = 30_000): Promise<Row> {
    if (this.ended) return Promise.reject(new Error('Antigravity ACP connection is closed'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id); reject(new Error(`Antigravity ${method} timed out`));
      }, timeoutMs) : undefined;
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ id, method, params }); }
      catch (error) { if (timer) clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }
  notify(method: string, params: Row): void { this.write({ method, params }); }
  initialize(): Promise<Row> {
    return this.request('initialize', {
      protocolVersion: 1, clientInfo: { name: 'weacon', title: 'Weacon', version: '1' },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
    });
  }
  kill(): void {
    if (!this.child.pid || this.streamsClosed || this.killSent) return;
    // Do not signal this numeric group again from a delayed Stop/close timer:
    // after the first kill it could disappear while an escaped process holds a pipe.
    this.killSent = true;
    try { if (process.platform !== 'win32') process.kill(-this.child.pid, 'SIGKILL'); else this.child.kill('SIGKILL'); }
    catch { /* Already exited. */ }
  }
  close(): Promise<void> {
    return this.closing ??= this.closeOnce();
  }
  private async closeOnce(): Promise<void> {
    if (this.streamsClosed) return;
    this.child.stdin.end();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>(resolve => {
      timer = setTimeout(() => {
        this.fail(new Error('Antigravity ACP connection closed'));
        this.kill();
        // Even an escaped descendant must not keep the Agent's pipe handles open.
        this.child.stdin.destroy(); this.child.stdout.destroy(); this.child.stderr.destroy();
        resolve();
      }, 1500);
    });
    try { await Promise.race([this.closed, deadline]); } finally { clearTimeout(timer); }
  }
}
