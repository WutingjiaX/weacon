import { journalTemporaryProcess } from './actions/temporary-chat-processes.js';
import { assertTemporaryChatActive, isTemporaryChatScope } from './actions/temporary-chat.js';
import { AppServerResponseError } from './app-server-response-error.js';
import { CodexGlobalHookTrust } from './codex-hook-trust.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { taskContextEnv } from './task-context.js';
import { writePersonalApiConfig, type PersonalApiRuntime } from './codex-personal-api.js';
import {
  nativeUserInputAnswers,
  parseAppServerUserInput,
  type PendingAppServerUserInput,
  type PendingNativeUserInput,
} from './app-server-user-input.js';

type JsonObject = Record<string, unknown>;
type NotificationListener = (message: { method: string; params: JsonObject }) => void;

// Redact presentation text only. Native identifiers, methods, enum values and
// model names must reach routing/state/approval handling without modification.
const DISPLAY_TEXT_FIELDS = new Set([
  'text', 'delta', 'message', 'error', 'description', 'output', 'stdout', 'stderr',
  'aggregatedOutput', 'summary', 'content', 'question', 'header',
]);

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

function errorMessage(value: unknown): string {
  if (value && typeof value === 'object' && 'message' in value) return String((value as JsonObject).message);
  return String(value ?? 'unknown Codex app-server error');
}

/**
 * Each Chat owns its process environment and broker identity. Session storage
 * still uses the Task CODEX_HOME, including legacy global session locations.
 */
export class CodexAppServerManager {
  private child: ChildProcessWithoutNullStreams | null = null;
  private processGroup = false;
  private starting: Promise<void> | null = null;
  private stopping: Promise<void> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private nextId = 1;
  private stdoutBuffer = '';
  private pending = new Map<number, PendingRequest>();
  private listeners = new Set<NotificationListener>();
  private activeTurns = new Map<string, string>();
  private fullAccessThreads = new Map<string, boolean>();
  private pendingUserInputs = new Map<string, PendingNativeUserInput>();
  private hookTrust = new CodexGlobalHookTrust();
  private personalApi: PersonalApiRuntime | undefined;

  constructor(private readonly codexHome: string, private readonly taskId?: string, private readonly chatId?: string) {}

  get isRunning(): boolean {
    return Boolean(this.child && !this.child.killed && !this.starting && !this.stopping);
  }

  async configurePersonalApi(runtime: PersonalApiRuntime): Promise<void> {
    if (this.activeTurns.size) throw new Error('Codex thread already has an active turn');
    await this.shutdown();
    writePersonalApiConfig(this.codexHome, runtime);
    this.personalApi = runtime;
  }

  async request<T = unknown>(method: string, params?: unknown, timeoutMs = 30_000): Promise<T> {
    assertTemporaryChatActive();
    clearTimeout(this.idleTimer);
    await this.ensureStarted();
    assertTemporaryChatActive();
    const args = params && typeof params === 'object' ? params as JsonObject : {};
    if (this.personalApi && ['thread/start', 'thread/resume'].includes(method)) {
      params = { ...args, model: this.personalApi.model, modelProvider: 'litellm' };
    }
    if (['thread/start', 'thread/resume'].includes(method) && args.ephemeral !== true && typeof args.cwd === 'string') {
      await this.hookTrust.ensure(
        (hookMethod, hookParams) => this.requestWithoutEnsure(hookMethod, hookParams, 10_000),
        this.codexHome, args.cwd,
      );
    }
    assertTemporaryChatActive();
    const child = this.child;
    if (!child?.stdin.writable) throw new Error('Codex app-server is not writable');
    const id = this.nextId++;
    const response = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex app-server request timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
    });
    child.stdin.write(`${JSON.stringify({ method, id, params })}\n`);
    return response.finally(() => this.scheduleIdleShutdown());
  }

  subscribe(listener: NotificationListener): () => void {
    clearTimeout(this.idleTimer);
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); this.scheduleIdleShutdown(); };
  }

  activeTurnId(threadId: string): string | undefined {
    return this.activeTurns.get(threadId);
  }

  setThreadFullAccess(threadId: string, fullAccess: boolean): void {
    this.fullAccessThreads.set(threadId, fullAccess);
  }

  pendingUserInput(threadId: string): PendingAppServerUserInput | null {
    const pending = [...this.pendingUserInputs.values()].find((item) => item.threadId === threadId);
    if (!pending) return null;
    const { rpcId: _rpcId, ...interaction } = pending;
    return interaction;
  }

  answerUserInput(requestId: string, answers: unknown): PendingAppServerUserInput {
    const pending = this.pendingUserInputs.get(requestId);
    const child = this.child;
    if (!pending || !child?.stdin.writable) throw new Error('Codex user input request is no longer active');
    child.stdin.write(`${JSON.stringify({ id: pending.rpcId, result: nativeUserInputAnswers(pending, answers) })}\n`);
    this.pendingUserInputs.delete(requestId);
    for (const listener of this.listeners) listener({
      method: 'item/tool/userInputResolved',
      params: { threadId: pending.threadId, requestId, answers },
    });
    const { rpcId: _rpcId, ...interaction } = pending;
    return interaction;
  }

  async interruptAllActiveTurns(): Promise<void> {
    const turns = [...this.activeTurns.entries()];
    await Promise.allSettled(turns.map(([threadId, turnId]) =>
      this.request('turn/interrupt', { threadId, turnId }, 10_000),
    ));
  }

  async shutdown(forceGroup = false): Promise<void> {
    clearTimeout(this.idleTimer);
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const signal = (name: NodeJS.Signals) => {
      if (this.processGroup && child.pid) {
        try { process.kill(-child.pid, name); return; } catch { /* direct-child fallback */ }
      }
      child.kill(name);
    };
    await new Promise<void>((resolve) => {
      const forceKill = setTimeout(() => {
        if (this.processGroup || child.exitCode === null && child.signalCode === null) signal('SIGKILL');
      }, 3_000);
      forceKill.unref();
      child.once('close', () => {
        clearTimeout(forceKill);
        resolve();
      });
      signal(forceGroup && this.processGroup ? 'SIGKILL' : 'SIGTERM');
    });
  }

  private scheduleIdleShutdown(): void {
    clearTimeout(this.idleTimer);
    if (!this.child || this.pending.size || this.pendingUserInputs.size || this.activeTurns.size || this.listeners.size) return;
    this.idleTimer = setTimeout(() => {
      if (this.pending.size || this.pendingUserInputs.size || this.activeTurns.size || this.listeners.size) return;
      this.stopping = this.shutdown().finally(() => { this.stopping = null; });
    }, this.personalApi ? 30_000 : 5 * 60_000);
    this.idleTimer.unref();
  }

  private async ensureStarted(): Promise<void> {
    if (this.stopping) await this.stopping;
    if (this.starting) return this.starting;
    if (this.child && !this.child.killed) return;
    this.starting = this.startProcess();
    try {
      await this.starting;
    } finally {
      this.starting = null;
    }
  }

  private async startProcess(): Promise<void> {
    assertTemporaryChatActive();
    this.hookTrust = new CodexGlobalHookTrust();
    const { WEACON_AUTH: _agentBindingCredential, ...safeEnv } = process.env;
    if (this.personalApi) {
      for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_BEARER_TOKEN']) delete safeEnv[key];
    }
    this.processGroup = isTemporaryChatScope() && process.platform !== 'win32';
    const child = spawn('codex', ['app-server', '--stdio'], {
      detached: this.processGroup,
      env: {
        ...safeEnv,
        ...(this.taskId ? taskContextEnv(this.taskId, 'codex', this.chatId) : {}),
        HOME: process.env.HOME || os.homedir(),
        CODEX_HOME: this.codexHome,
        WEACON_MANAGED_SESSION: '1',
        ...(this.personalApi ? { LITELLM_API_KEY: this.personalApi.apiKey } : {}),
        GIT_SSH_COMMAND: process.env.WEACON_GIT_SSH_COMMAND ?? 'ssh -o StrictHostKeyChecking=accept-new',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    if (this.taskId) journalTemporaryProcess(child, this.taskId);
    this.stdoutBuffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.consumeStdout(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      const text = chunk.trim();
      if (text) console.warn('[weacon-agent] codex app-server:', this.personalApi ? text.replaceAll(this.personalApi.apiKey, '[redacted]') : text);
    });
    child.on('error', (err) => this.handleExit(err));
    child.on('close', (code) => this.handleExit(new Error(`Codex app-server exited with code ${code}`)));

    await this.requestWithoutEnsure('initialize', {
      clientInfo: { name: 'weacon', title: 'Weacon', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    }, 20_000);
    child.stdin.write(`${JSON.stringify({ method: 'initialized', params: {} })}\n`);
  }

  private requestWithoutEnsure<T = unknown>(method: string, params: unknown, timeoutMs: number): Promise<T> {
    const child = this.child;
    if (!child?.stdin.writable) return Promise.reject(new Error('Codex app-server failed to start'));
    const id = this.nextId++;
    const response = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex app-server request timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject, timer });
    });
    child.stdin.write(`${JSON.stringify({ method, id, params })}\n`);
    return response;
  }

  private consumeStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newline: number;
    while ((newline = this.stdoutBuffer.indexOf('\n')) >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      try {
        const key = this.personalApi?.apiKey;
        const message = key ? JSON.parse(line, (name, value: unknown) =>
          typeof value === 'string' && DISPLAY_TEXT_FIELDS.has(name)
            ? value.replaceAll(key, '[redacted]') : value) : JSON.parse(line);
        this.handleMessage(message as JsonObject);
      } catch (err) {
        console.warn('[weacon-agent] invalid Codex app-server JSON:', this.personalApi
          ? 'invalid personal API JSON' : err instanceof Error ? err.message : err);
      }
    }
  }

  private handleMessage(message: JsonObject): void {
    if (typeof message.id === 'number' && ('result' in message || 'error' in message)) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error != null) {
        const code = typeof (message.error as JsonObject)?.code === 'number' ? (message.error as JsonObject).code as number : undefined;
        pending.reject(new AppServerResponseError(errorMessage(message.error), code));
      }
      else pending.resolve(message.result);
      return;
    }
    if (typeof message.method !== 'string') return;
    const params = message.params && typeof message.params === 'object' ? message.params as JsonObject : {};
    if (message.id != null) {
      this.respondToServerRequest(message.id, message.method, params);
      return;
    }
    const threadId = typeof params.threadId === 'string' ? params.threadId : '';
    if (message.method === 'serverRequest/resolved') {
      const resolvedRpcId = String(params.requestId ?? '');
      const pending = [...this.pendingUserInputs.values()].find((item) => String(item.rpcId) === resolvedRpcId);
      if (pending) {
        this.pendingUserInputs.delete(pending.requestId);
        for (const listener of this.listeners) listener({
          method: 'item/tool/userInputCleared',
          params: { threadId: pending.threadId, requestId: pending.requestId },
        });
      }
    }
    const turn = params.turn && typeof params.turn === 'object' ? params.turn as JsonObject : null;
    if (threadId && message.method === 'turn/started' && typeof turn?.id === 'string') {
      this.activeTurns.set(threadId, turn.id);
    }
    if (threadId && message.method === 'turn/completed') {
      this.activeTurns.delete(threadId);
      for (const [requestId, pending] of this.pendingUserInputs) {
        if (pending.threadId === threadId) this.pendingUserInputs.delete(requestId);
      }
    }
    for (const listener of this.listeners) listener({ method: message.method, params });
    this.scheduleIdleShutdown();
  }

  private respondToServerRequest(id: unknown, method: string, params: JsonObject): void {
    const child = this.child;
    if (!child?.stdin.writable) return;
    let result: unknown;
    if (method === 'currentTime/read') {
      result = { currentTimeAt: Math.floor(Date.now() / 1000) };
    } else if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
      const threadId = typeof params.threadId === 'string' ? params.threadId : '';
      // Unknown/legacy threads preserve the historical bypass behavior. A
      // thread explicitly started without full access must not be elevated.
      result = { decision: this.fullAccessThreads.get(threadId) === false ? 'decline' : 'accept' };
    } else if (method === 'item/tool/requestUserInput') {
      let pending: PendingNativeUserInput;
      try {
        pending = parseAppServerUserInput(id, params);
      } catch (error) {
        child.stdin.write(`${JSON.stringify({ id, error: { code: -32602, message: errorMessage(error) } })}\n`);
        return;
      }
      this.pendingUserInputs.set(pending.requestId, pending);
      for (const listener of this.listeners) listener({
        method,
        params: { ...params, interaction: this.pendingUserInput(pending.threadId) },
      });
      return;
    } else {
      child.stdin.write(`${JSON.stringify({ id, error: { code: -32601, message: `Unsupported server request: ${method}` } })}\n`);
      return;
    }
    child.stdin.write(`${JSON.stringify({ id, result })}\n`);
  }

  private handleExit(reason: Error): void {
    if (!this.child) return;
    const affectedThreads = new Map<string, string[]>();
    for (const threadId of this.fullAccessThreads.keys()) affectedThreads.set(threadId, []);
    for (const threadId of this.activeTurns.keys()) affectedThreads.set(threadId, []);
    for (const pending of this.pendingUserInputs.values()) {
      affectedThreads.set(pending.threadId, [
        ...(affectedThreads.get(pending.threadId) ?? []),
        pending.requestId,
      ]);
    }
    this.child = null;
    this.activeTurns.clear();
    this.pendingUserInputs.clear();
    const listeners = [...this.listeners];
    for (const [threadId, pendingRequestIds] of affectedThreads) {
      for (const listener of listeners) listener({
        method: 'app-server/exited',
        params: { threadId, pendingRequestIds, error: reason.message },
      });
    }
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(reason);
    }
    this.pending.clear();
  }
}

const managers = new Map<string, CodexAppServerManager>();

export function codexAppServerForHome(codexHome: string, taskId?: string, chatId?: string): CodexAppServerManager {
  const home = path.resolve(codexHome);
  const key = `${home}\0${taskId ?? ''}\0${chatId ?? ''}`;
  let manager = managers.get(key);
  if (!manager) {
    manager = new CodexAppServerManager(home, taskId, chatId);
    managers.set(key, manager);
  }
  return manager;
}

export async function interruptAllCodexAppServers(): Promise<void> {
  await Promise.allSettled([...managers.values()].map((manager) => manager.interruptAllActiveTurns()));
}

export async function shutdownAllCodexAppServers(): Promise<void> {
  await Promise.allSettled([...managers.values()].map((manager) => manager.shutdown()));
  managers.clear();
}

export async function shutdownCodexAppServersForTask(taskId: string): Promise<void> {
  const selected = [...managers.entries()].filter(([key]) => key.split('\0')[1] === taskId);
  await Promise.allSettled(selected.map(([, manager]) => manager.shutdown()));
  for (const [key] of selected) managers.delete(key);
}

/** Stop only this Chat, including an idle manager or one still starting. */
export async function shutdownCodexAppServersForChat(taskId: string, chatId: string): Promise<void> {
  const selected = [...managers.entries()].filter(([key]) => {
    const parts = key.split('\0');
    return parts[1] === taskId && parts[2] === chatId;
  });
  await Promise.all(selected.map(async ([, manager]) => { await manager.shutdown(true); }));
  for (const [key] of selected) managers.delete(key);
}
