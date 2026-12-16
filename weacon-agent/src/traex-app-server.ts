import { assertTemporaryChatActive, isTemporaryChatScope } from './actions/temporary-chat.js';
import { journalTemporaryProcess } from './actions/temporary-chat-processes.js';
import { AppServerResponseError } from './app-server-response-error.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { taskContextEnv } from './task-context.js';
import { withUserLocalBin } from './provider-process-env.js';
import {
  nativeUserInputAnswers,
  parseAppServerUserInput,
  type PendingAppServerUserInput,
  type PendingNativeUserInput,
} from './app-server-user-input.js';

type JsonObject = Record<string, unknown>;
type NotificationListener = (message: { method: string; params: JsonObject }) => void;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

interface NativeLaunch {
  cwd: string;
  approve?: (method: string, params: Readonly<JsonObject>) => Promise<boolean>;
}

export function traexProcessEnv(traexHome: string, taskId?: string, chatId?: string): NodeJS.ProcessEnv {
  const { WEACON_AUTH: _agentBindingCredential, ...safeEnv } = process.env;
  return {
    ...withUserLocalBin(safeEnv),
    ...(taskId ? taskContextEnv(taskId, 'traex', chatId) : {}),
    TRAE_HOME: traexHome,
    WEACON_MANAGED_SESSION: '1',
    GIT_SSH_COMMAND: process.env.WEACON_GIT_SSH_COMMAND ?? 'ssh -o StrictHostKeyChecking=accept-new',
  };
}

function nativeLaunchEnv(traexHome: string): NodeJS.ProcessEnv {
  const { WEACON_AUTH: _credential, WEACON_TASK_CONTEXT_TOKEN: _taskCredential, WEACON_CHAT_ID: _chat,
    WEACON_TASK_ID: _task, WEACON_MANAGED_SESSION: _managed, ...env } = process.env;
  return { ...withUserLocalBin(env), TRAE_HOME: traexHome };
}

function errorMessage(value: unknown): string {
  if (value && typeof value === 'object' && 'message' in value) return String((value as JsonObject).message);
  return String(value ?? 'unknown TraeX app-server error');
}

/** A Chat-scoped TraeX process with Task-scoped session storage. */
export class TraexAppServerManager {
  private child: ChildProcessWithoutNullStreams | null = null;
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

  constructor(private readonly traexHome: string, private readonly taskId?: string, private readonly chatId?: string,
    private readonly nativeLaunch?: NativeLaunch) {}

  async request<T = unknown>(method: string, params?: unknown, timeoutMs = 30_000): Promise<T> {
    clearTimeout(this.idleTimer);
    assertTemporaryChatActive();
    await this.ensureStarted();
    assertTemporaryChatActive();
    return this.requestStarted<T>(method, params, timeoutMs).finally(() => this.scheduleIdleShutdown());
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
    if (!pending || !child?.stdin.writable) throw new Error('TraeX user input request is no longer active');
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
    await Promise.allSettled([...this.activeTurns].map(([threadId, turnId]) =>
      this.request('turn/interrupt', { threadId, turnId }, 10_000),
    ));
  }

  async shutdown(): Promise<void> {
    clearTimeout(this.idleTimer);
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => child.kill('SIGKILL'), 3_000);
      timer.unref();
      child.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill('SIGTERM');
    });
  }

  private scheduleIdleShutdown(): void {
    clearTimeout(this.idleTimer);
    if (!this.child || this.pending.size || this.pendingUserInputs.size || this.activeTurns.size || this.listeners.size) return;
    this.idleTimer = setTimeout(() => {
      if (this.pending.size || this.pendingUserInputs.size || this.activeTurns.size || this.listeners.size) return;
      this.stopping = this.shutdown().finally(() => { this.stopping = null; });
    }, 5 * 60_000);
    this.idleTimer.unref();
  }

  private async ensureStarted(): Promise<void> {
    if (this.stopping) await this.stopping;
    if (this.child && !this.child.killed) return;
    if (this.starting) return this.starting;
    this.starting = this.startProcess();
    try {
      await this.starting;
    } finally {
      this.starting = null;
    }
  }

  private async startProcess(): Promise<void> {
    assertTemporaryChatActive();
    const child = spawn('traex', ['app-server', '--listen', 'stdio://'], {
      env: this.nativeLaunch ? nativeLaunchEnv(this.traexHome) : traexProcessEnv(this.traexHome, this.taskId, this.chatId),
      ...(this.nativeLaunch ? { cwd: this.nativeLaunch.cwd } : {}),
      detached: isTemporaryChatScope() && process.platform !== 'win32',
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
      if (text) console.warn('[weacon-agent] traex app-server:', text);
    });
    child.on('error', (error) => this.handleExit(error));
    child.on('close', (code) => this.handleExit(new Error(`TraeX app-server exited with code ${code}`)));
    await this.requestStarted('initialize', {
      clientInfo: { name: 'weacon', title: 'Weacon', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    }, 20_000);
    child.stdin.write(`${JSON.stringify({ method: 'initialized', params: {} })}\n`);
  }

  private requestStarted<T = unknown>(method: string, params: unknown, timeoutMs: number): Promise<T> {
    const child = this.child;
    if (!child?.stdin.writable) return Promise.reject(new Error('TraeX app-server is not writable'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`TraeX app-server request timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject, timer });
      child.stdin.write(`${JSON.stringify({ method, id, params })}\n`);
    });
  }

  private consumeStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newline: number;
    while ((newline = this.stdoutBuffer.indexOf('\n')) >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      try {
        this.handleMessage(JSON.parse(line) as JsonObject);
      } catch (error) {
        console.warn('[weacon-agent] invalid TraeX app-server JSON:', error instanceof Error ? error.message : error);
      }
    }
  }

  private handleMessage(message: JsonObject): void {
    if (typeof message.id === 'number' && ('result' in message || 'error' in message)) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error != null) pending.reject(new AppServerResponseError(errorMessage(message.error)));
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
    if (threadId && message.method === 'turn/started' && typeof turn?.id === 'string') this.activeTurns.set(threadId, turn.id);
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
      if (this.nativeLaunch) {
        const approval = this.nativeLaunch.approve?.(method, params) ?? Promise.resolve(false);
        void approval.catch(() => false).then((approved) => {
          if (this.child === child && child.stdin.writable) child.stdin.write(`${JSON.stringify({ id, result: {
            decision: approved ? 'accept' : 'decline',
          } })}\n`);
        });
        return;
      }
      const threadId = typeof params.threadId === 'string' ? params.threadId : '';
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

const managers = new Map<string, TraexAppServerManager>();

export function traexAppServerForHome(traexHome: string, taskId?: string, chatId?: string): TraexAppServerManager {
  const home = path.resolve(traexHome);
  const key = `${home}\0${taskId ?? ''}\0${chatId ?? ''}`;
  let manager = managers.get(key);
  if (!manager) {
    manager = new TraexAppServerManager(home, taskId, chatId);
    managers.set(key, manager);
  }
  return manager;
}

export async function interruptAllTraexAppServers(): Promise<void> {
  await Promise.allSettled([...managers.values()].map((manager) => manager.interruptAllActiveTurns()));
}

export async function shutdownAllTraexAppServers(): Promise<void> {
  await Promise.allSettled([...managers.values()].map((manager) => manager.shutdown()));
  managers.clear();
}

export async function shutdownTraexAppServersForTask(taskId: string): Promise<void> {
  const selected = [...managers.entries()].filter(([key]) => key.split('\0')[1] === taskId);
  await Promise.allSettled(selected.map(([, manager]) => manager.shutdown()));
  for (const [key] of selected) managers.delete(key);
}

export async function shutdownTraexAppServersForChat(taskId: string, chatId: string): Promise<void> {
  const selected = [...managers.entries()].filter(([key]) => key.split('\0')[1] === taskId && key.split('\0')[2] === chatId);
  await Promise.all(selected.map(([, manager]) => manager.shutdown()));
  for (const [key] of selected) managers.delete(key);
}
