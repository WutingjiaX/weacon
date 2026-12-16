import { fork, type ChildProcess } from 'node:child_process';
import type { ActionResult } from './index.js';

export interface GitQueryRequest { id: number; payload: Record<string, unknown> }
interface GitQueryReply { id: number; result: ActionResult }
interface PendingQuery {
  key: string;
  resolve: (result: ActionResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

function failure(error: string): ActionResult {
  return { ok: false, type: 'task-git', error };
}

export class GitQueryService {
  private child?: ChildProcess;
  private stopping = false;
  private closed = false;
  private nextId = 0;
  private pending = new Map<number, PendingQuery>();
  private inFlight = new Map<string, Promise<ActionResult>>();

  constructor(
    private readonly workerUrl = new URL('./git-query-worker.js', import.meta.url),
    private readonly timeoutMs = 45_000,
    private readonly maxPending = 32,
  ) {}

  run(payload: Record<string, unknown>): Promise<ActionResult> {
    if (this.closed) return Promise.resolve(failure('task-git: service is shutting down'));
    const key = JSON.stringify([
      payload.operation ?? 'summary', payload.taskId, payload.repos, payload.repo,
      payload.path, payload.limit, payload.refreshRemote,
    ]);
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    if (this.stopping || this.pending.size >= this.maxPending) {
      return Promise.resolve(failure('task-git: query service busy; retry later'));
    }
    let child: ChildProcess;
    try {
      child = this.ensureWorker();
    } catch (error) {
      return Promise.resolve(failure(`task-git: worker startup failed: ${String(error)}`));
    }
    const id = ++this.nextId;
    let resolve!: (result: ActionResult) => void;
    const promise = new Promise<ActionResult>((complete) => { resolve = complete; });
    const timer = setTimeout(() => this.failWorker(child, 'task-git: query worker timed out'), this.timeoutMs);
    this.pending.set(id, { key, resolve, timer });
    this.inFlight.set(key, promise);
    child.ref();
    child.channel?.ref();
    try {
      child.send({ id, payload } satisfies GitQueryRequest, (error) => {
        if (error) this.failWorker(child, `task-git: worker send failed: ${error.message}`);
      });
    } catch (error) {
      this.failWorker(child, `task-git: worker send failed: ${String(error)}`);
    }
    return promise;
  }

  close(): void {
    this.closed = true;
    if (this.child) this.failWorker(this.child, 'task-git: service is shutting down');
  }

  private finish(id: number, result: ActionResult): void {
    const query = this.pending.get(id);
    if (!query) return;
    clearTimeout(query.timer);
    this.pending.delete(id);
    this.inFlight.delete(query.key);
    query.resolve(result);
    if (this.pending.size === 0) {
      this.child?.unref();
      this.child?.channel?.unref();
    }
  }

  private killWorker(child: ChildProcess): void {
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch { /* Worker or its process group already exited. */ }
  }

  private failWorker(child: ChildProcess, error: string): void {
    if (this.child !== child) return;
    this.stopping = true;
    this.killWorker(child);
    for (const id of this.pending.keys()) this.finish(id, failure(error));
  }

  private ensureWorker(): ChildProcess {
    if (this.child) return this.child;
    const child = fork(this.workerUrl, [], {
      execArgv: [],
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'advanced',
    });
    this.child = child;
    const onParentExit = () => this.killWorker(child);
    process.once('exit', onParentExit);
    child.on('message', (message: GitQueryReply) => {
      if (this.child === child && !this.stopping) this.finish(message.id, message.result);
    });
    child.once('error', (error) => this.failWorker(child, `task-git: worker failed: ${error.message}`));
    child.once('disconnect', () => this.failWorker(child, 'task-git: query worker disconnected'));
    child.once('exit', (code, signal) => {
      this.failWorker(child, `task-git: query worker exited (${signal ?? code})`);
    });
    child.once('close', () => {
      process.off('exit', onParentExit);
      if (this.child === child) {
        this.child = undefined;
        this.stopping = false;
      }
    });
    return child;
  }
}
