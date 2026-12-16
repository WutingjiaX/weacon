import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tasksRoot } from '../identity.js';
import type { ListeningPort } from '../actions/ports.js';
import { readPortInventory } from '../port-inventory.js';

const CONFIG_PATH = path.join('.weacon', 'script.json');
const SCRIPT_ROOT = path.join('.weacon', 'scripts');
const SNAPSHOT_ROOT = path.join('scripts', 'snapshots');
const ID_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;
const MAX_CONFIG_SIZE = 256 * 1024;
const MAX_SCRIPTS = 30;
const LOG_READ_LIMIT = 256 * 1024;

export type ScriptStatus = 'stopped' | 'starting' | 'running' | 'stopping' | 'exited' | 'failed' | 'unknown';

export interface ScriptDefinition {
  id: string;
  name: string;
  description?: string;
  entry: string;
  cwd: string;
  args: string[];
  env: Record<string, string>;
  restart: 'never';
  stopTimeoutSeconds: number;
}

interface ResolvedScript extends ScriptDefinition {
  taskId: string;
  repoName: string;
  repoRoot: string;
  scriptRoot: string;
  entryPath: string;
  cwdPath: string;
  configHash: string;
}

interface PersistedRuntime {
  kind: 'script';
  taskId: string;
  repoName: string;
  scriptId: string;
  runId: string;
  configHash: string;
  pid: number;
  pgid: number;
  status: ScriptStatus;
  startedAt: string;
  finishedAt?: string;
  exitCode?: number | null;
  signal?: string | null;
  error?: string;
  stdoutPath: string;
  stderrPath: string;
  recordPath: string;
  command: string[];
  cwd: string;
}

export interface ScriptView extends ScriptDefinition {
  repoName: string;
  configPath: string;
  configHash: string;
  configChanged: boolean;
  runId?: string;
  pid?: number;
  status: ScriptStatus;
  startedAt?: string;
  finishedAt?: string;
  exitCode?: number | null;
  signal?: string | null;
  error?: string;
  ports: ListeningPort[];
}

export interface ScriptConfigError {
  repoName: string;
  configPath: string;
  message: string;
}

function plainObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('配置项必须是 object');
  return value as Record<string, unknown>;
}

function safeRelative(value: unknown, field: string, fallback?: string): string {
  const raw = String(value ?? fallback ?? '').trim().replaceAll('\\', '/');
  if (!raw || raw.startsWith('/') || raw.includes('\0')) throw new Error(`${field} 必须是相对路径`);
  const normalized = path.posix.normalize(raw).replace(/^\.\//, '');
  if (normalized === '..' || normalized.startsWith('../')) throw new Error(`${field} 不能越过所属目录`);
  return normalized;
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function realInside(root: string, relative: string, field: string): string {
  const rootReal = fs.realpathSync(root);
  const candidate = fs.realpathSync(path.resolve(rootReal, relative));
  if (!inside(rootReal, candidate)) throw new Error(`${field} 解析后越过所属目录`);
  return candidate;
}

export function parseScriptConfig(value: unknown): ScriptDefinition[] {
  const root = plainObject(value);
  if (root.version !== 1) throw new Error('version 必须为 1');
  if (!Array.isArray(root.scripts)) throw new Error('scripts 必须是 array');
  if (root.scripts.length > MAX_SCRIPTS) throw new Error(`scripts 不能超过 ${MAX_SCRIPTS} 项`);
  const ids = new Set<string>();
  return root.scripts.map((raw, index) => {
    const item = plainObject(raw);
    const id = String(item.id ?? '').trim();
    const name = String(item.name ?? '').trim();
    if (!ID_PATTERN.test(id)) throw new Error(`scripts[${index}].id 无效`);
    if (ids.has(id)) throw new Error(`script id 重复: ${id}`);
    ids.add(id);
    if (!name || name.length > 128) throw new Error(`scripts[${index}].name 无效`);
    const entry = safeRelative(item.entry, `scripts[${index}].entry`);
    const cwd = safeRelative(item.cwd, `scripts[${index}].cwd`, '.');
    const args = item.args == null ? [] : item.args;
    if (!Array.isArray(args) || args.length > 50 || args.some((arg) => typeof arg !== 'string' || arg.length > 4096)) {
      throw new Error(`scripts[${index}].args 无效`);
    }
    const envValue = item.env == null ? {} : plainObject(item.env);
    const env: Record<string, string> = {};
    for (const [key, envItem] of Object.entries(envValue)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof envItem !== 'string' || envItem.length > 16_384) {
        throw new Error(`scripts[${index}].env.${key} 无效`);
      }
      env[key] = envItem;
    }
    const restart = item.restart ?? 'never';
    if (restart !== 'never') throw new Error(`scripts[${index}].restart 当前仅支持 never`);
    const stopTimeoutSeconds = Number(item.stopTimeoutSeconds ?? 10);
    if (!Number.isInteger(stopTimeoutSeconds) || stopTimeoutSeconds < 1 || stopTimeoutSeconds > 60) {
      throw new Error(`scripts[${index}].stopTimeoutSeconds 必须在 1..60`);
    }
    return {
      id,
      name,
      ...(typeof item.description === 'string' && item.description ? { description: item.description.slice(0, 512) } : {}),
      entry,
      cwd,
      args: args as string[],
      env,
      restart: 'never',
      stopTimeoutSeconds,
    };
  });
}

function taskWorktree(taskId: string): string {
  if (!ID_PATTERN.test(taskId)) throw new Error('taskId 无效');
  const candidate = path.resolve(tasksRoot(), taskId, 'worktree');
  if (!inside(path.resolve(tasksRoot()), candidate)) throw new Error('taskId 越过任务目录');
  return candidate;
}

function repoRootFor(taskId: string, repoName: string): string {
  if (!ID_PATTERN.test(repoName)) throw new Error('repoName 无效');
  const root = taskWorktree(taskId);
  const candidate = path.resolve(root, repoName);
  if (path.dirname(candidate) !== root || !fs.existsSync(candidate)) throw new Error(`任务 repo 不存在: ${repoName}`);
  return fs.realpathSync(candidate);
}

function configRepoRootFor(taskId: string, repoName: string): string {
  repoRootFor(taskId, repoName);
  const snapshotRoot = path.resolve(tasksRoot(), taskId, SNAPSHOT_ROOT);
  const candidate = path.resolve(snapshotRoot, repoName);
  if (path.dirname(candidate) !== snapshotRoot) throw new Error('repoName 越过脚本快照目录');
  return candidate;
}

function resolveRepoScripts(taskId: string, repoName: string): ResolvedScript[] {
  const repoRoot = repoRootFor(taskId, repoName);
  const configRepoRoot = configRepoRootFor(taskId, repoName);
  const configFile = path.join(configRepoRoot, CONFIG_PATH);
  const stat = fs.statSync(configFile);
  if (stat.size > MAX_CONFIG_SIZE) throw new Error(`${CONFIG_PATH} 超过 256 KiB`);
  const definitions = parseScriptConfig(JSON.parse(fs.readFileSync(configFile, 'utf8')));
  const scriptRoot = path.join(configRepoRoot, SCRIPT_ROOT);
  return definitions.map((definition) => {
    const entryPath = realInside(scriptRoot, definition.entry, 'entry');
    if (!fs.statSync(entryPath).isFile()) throw new Error(`${definition.id}: entry 不是文件`);
    fs.accessSync(entryPath, fs.constants.X_OK);
    const cwdPath = realInside(repoRoot, definition.cwd, 'cwd');
    if (!fs.statSync(cwdPath).isDirectory()) throw new Error(`${definition.id}: cwd 不是目录`);
    const configHash = crypto.createHash('sha256').update(JSON.stringify(definition)).digest('hex');
    return { ...definition, taskId, repoName, repoRoot, scriptRoot, entryPath, cwdPath, configHash };
  });
}

function listRepoNames(taskId: string): string[] {
  const root = taskWorktree(taskId);
  return fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

function runtimeDir(taskId: string, repoName: string, scriptId: string): string {
  return path.join(tasksRoot(), taskId, 'scripts', repoName, scriptId);
}

function executionDir(taskId: string, repoName: string, scriptId: string, runId: string): string {
  return path.join(tasksRoot(), taskId, 'executions', 'scripts', repoName, scriptId, runId);
}

function stateFile(taskId: string, repoName: string, scriptId: string): string {
  return path.join(runtimeDir(taskId, repoName, scriptId), 'state.json');
}

function writeState(runtime: PersistedRuntime): void {
  const file = stateFile(runtime.taskId, runtime.repoName, runtime.scriptId);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(runtime, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
  fs.mkdirSync(path.dirname(runtime.recordPath), { recursive: true, mode: 0o700 });
  const recordTemp = `${runtime.recordPath}.${process.pid}.tmp`;
  fs.writeFileSync(recordTemp, `${JSON.stringify(runtime, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(recordTemp, runtime.recordPath);
}

function readState(taskId: string, repoName: string, scriptId: string): PersistedRuntime | null {
  try {
    const runtime = JSON.parse(fs.readFileSync(stateFile(taskId, repoName, scriptId), 'utf8')) as PersistedRuntime;
    return {
      ...runtime,
      kind: 'script',
      recordPath: runtime.recordPath ?? path.join(
        executionDir(taskId, repoName, scriptId, runtime.runId),
        'metadata.json',
      ),
      command: runtime.command ?? [],
      cwd: runtime.cwd ?? '',
    };
  } catch {
    return null;
  }
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function processMatches(runtime: PersistedRuntime): boolean {
  if (!processAlive(runtime.pid)) return false;
  if (process.platform !== 'linux') return true;
  try {
    const env = fs.readFileSync(`/proc/${runtime.pid}/environ`, 'utf8').split('\0');
    return env.includes(`WEACON_SCRIPT_RUN_ID=${runtime.runId}`);
  } catch {
    return false;
  }
}

function processGroupPids(rootPid: number, pgid: number): Set<number> {
  const result = new Set<number>([rootPid]);
  if (process.platform !== 'linux') return result;
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      // /proc/<pid>/stat fields after the parenthesized command begin with
      // state, ppid, pgrp. Matching pgrp keeps daemonized grandchildren
      // attributable even when their immediate parent has already exited.
      const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
      if (Number(fields[2]) === pgid) result.add(Number(entry));
    } catch { /* process disappeared */ }
  }
  return result;
}

function inheritedEnv(script: ResolvedScript, runId: string): NodeJS.ProcessEnv {
  const keys = ['PATH', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'HOME', 'USER', 'SHELL'];
  const env: NodeJS.ProcessEnv = {};
  for (const key of keys) if (process.env[key] != null) env[key] = process.env[key];
  return {
    ...env,
    ...script.env,
    WEACON_TASK_ID: script.taskId,
    WEACON_REPO_NAME: script.repoName,
    WEACON_REPO_ROOT: script.repoRoot,
    WEACON_WORKTREE_ROOT: taskWorktree(script.taskId),
    WEACON_SCRIPT_ID: script.id,
    WEACON_SCRIPT_RUN_ID: runId,
    WEACON_SCRIPT_ROOT: script.scriptRoot,
  };
}

class TaskScriptManager {
  private children = new Map<string, ChildProcess>();
  private locks = new Map<string, Promise<unknown>>();

  private key(taskId: string, repoName: string, scriptId: string): string {
    return `${taskId}:${repoName}:${scriptId}`;
  }

  private async locked<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const prior = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const chain = prior.then(() => current);
    this.locks.set(key, chain);
    await prior;
    try { return await operation(); } finally { release(); if (this.locks.get(key) === chain) this.locks.delete(key); }
  }

  private resolve(taskId: string, repoName: string, scriptId: string): ResolvedScript {
    const script = resolveRepoScripts(taskId, repoName).find((item) => item.id === scriptId);
    if (!script) throw new Error(`脚本未声明: ${repoName}/${scriptId}`);
    return script;
  }

  async start(taskId: string, repoName: string, scriptId: string): Promise<PersistedRuntime> {
    const key = this.key(taskId, repoName, scriptId);
    return this.locked(key, async () => {
      const existing = readState(taskId, repoName, scriptId);
      if (existing && processMatches(existing)) return existing;
      const script = this.resolve(taskId, repoName, scriptId);
      const runId = crypto.randomUUID();
      const dir = executionDir(taskId, repoName, scriptId, runId);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const stdoutPath = path.join(dir, 'stdout.log');
      const stderrPath = path.join(dir, 'stderr.log');
      const recordPath = path.join(dir, 'metadata.json');
      const stdoutFd = fs.openSync(stdoutPath, 'w', 0o600);
      const stderrFd = fs.openSync(stderrPath, 'w', 0o600);
      let child: ChildProcess;
      try {
        child = spawn(script.entryPath, script.args, {
          cwd: script.cwdPath,
          env: inheritedEnv(script, runId),
          detached: true,
          stdio: ['ignore', stdoutFd, stderrFd],
        });
      } finally {
        fs.closeSync(stdoutFd);
        fs.closeSync(stderrFd);
      }
      if (!child.pid) throw new Error(`脚本启动失败: ${repoName}/${scriptId}`);
      const runtime: PersistedRuntime = {
        kind: 'script', taskId, repoName, scriptId, runId, configHash: script.configHash,
        pid: child.pid, pgid: child.pid, status: 'running', startedAt: new Date().toISOString(),
        stdoutPath, stderrPath, recordPath, command: [script.entryPath, ...script.args], cwd: script.cwdPath,
      };
      writeState(runtime);
      this.children.set(key, child);
      child.once('error', (error) => {
        const current = readState(taskId, repoName, scriptId);
        if (current?.runId === runId) writeState({ ...current, status: 'failed', error: error.message, finishedAt: new Date().toISOString() });
      });
      child.once('exit', (code, signal) => {
        this.children.delete(key);
        const current = readState(taskId, repoName, scriptId);
        if (current?.runId !== runId || current.status === 'stopped') return;
        writeState({ ...current, status: code === 0 ? 'exited' : 'failed', exitCode: code, signal, finishedAt: new Date().toISOString() });
      });
      child.unref();
      return runtime;
    });
  }

  async stop(taskId: string, repoName: string, scriptId: string, runId?: string): Promise<PersistedRuntime> {
    const key = this.key(taskId, repoName, scriptId);
    return this.locked(key, async () => {
      const runtime = readState(taskId, repoName, scriptId);
      if (!runtime) throw new Error(`脚本没有运行记录: ${repoName}/${scriptId}`);
      if (runId && runtime.runId !== runId) throw new Error('运行实例已变化，请刷新后重试');
      if (!processMatches(runtime)) {
        const stopped = { ...runtime, status: 'stopped' as const, finishedAt: runtime.finishedAt ?? new Date().toISOString() };
        writeState(stopped);
        return stopped;
      }
      const definition = this.resolve(taskId, repoName, scriptId);
      writeState({ ...runtime, status: 'stopping' });
      try { process.kill(-runtime.pgid, 'SIGTERM'); } catch { process.kill(runtime.pid, 'SIGTERM'); }
      const deadline = Date.now() + definition.stopTimeoutSeconds * 1000;
      while (processAlive(runtime.pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
      if (processAlive(runtime.pid)) {
        try { process.kill(-runtime.pgid, 'SIGKILL'); } catch { process.kill(runtime.pid, 'SIGKILL'); }
      }
      const stopped = { ...runtime, status: 'stopped' as const, finishedAt: new Date().toISOString() };
      writeState(stopped);
      this.children.delete(key);
      return stopped;
    });
  }

  async restart(taskId: string, repoName: string, scriptId: string, runId?: string): Promise<PersistedRuntime> {
    const current = readState(taskId, repoName, scriptId);
    if (current && processMatches(current)) await this.stop(taskId, repoName, scriptId, runId);
    return this.start(taskId, repoName, scriptId);
  }

  async list(taskId: string): Promise<{ repos: Array<{ repoName: string; configPath: string; scripts: ScriptView[] }>; errors: ScriptConfigError[] }> {
    const ports = await readPortInventory().then((snapshot) => snapshot.ports).catch(() => [] as ListeningPort[]);
    const repos = [];
    const errors: ScriptConfigError[] = [];
    for (const repoName of listRepoNames(taskId)) {
      const configPath = `scripts/snapshots/${repoName}/.weacon/script.json`;
      if (!fs.existsSync(path.join(configRepoRootFor(taskId, repoName), CONFIG_PATH))) continue;
      try {
        const scripts = resolveRepoScripts(taskId, repoName).map((script): ScriptView => {
          let runtime = readState(taskId, repoName, script.id);
          if (runtime?.status === 'running' && !processMatches(runtime)) {
            runtime = { ...runtime, status: 'unknown', finishedAt: new Date().toISOString(), error: '脚本在 Agent 离线期间退出或无法验证' };
            writeState(runtime);
          }
          const pids = runtime && processMatches(runtime) ? processGroupPids(runtime.pid, runtime.pgid) : new Set<number>();
          return {
            ...script,
            configPath,
            configChanged: Boolean(runtime && runtime.configHash !== script.configHash),
            ...(runtime ? {
              runId: runtime.runId, pid: runtime.pid, status: runtime.status, startedAt: runtime.startedAt,
              finishedAt: runtime.finishedAt, exitCode: runtime.exitCode, signal: runtime.signal, error: runtime.error,
            } : { status: 'stopped' as const }),
            ports: ports.filter((port) => pids.has(port.pid)),
          };
        });
        repos.push({ repoName, configPath, scripts });
      } catch (error) {
        errors.push({ repoName, configPath, message: error instanceof Error ? error.message : String(error) });
      }
    }
    return { repos, errors };
  }

  logs(taskId: string, repoName: string, scriptId: string, stream: 'stdout' | 'stderr', cursor?: number, limit?: number) {
    repoRootFor(taskId, repoName);
    if (!ID_PATTERN.test(scriptId)) throw new Error('scriptId 无效');
    const runtime = readState(taskId, repoName, scriptId);
    if (!runtime) throw new Error('脚本没有运行记录');
    const file = stream === 'stderr' ? runtime.stderrPath : runtime.stdoutPath;
    const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
    const requestedLimit = Math.min(Math.max(Number(limit) || 64 * 1024, 1), LOG_READ_LIMIT);
    const offset = cursor == null ? Math.max(0, size - requestedLimit) : Math.min(Math.max(Number(cursor) || 0, 0), size);
    const length = Math.min(requestedLimit, size - offset);
    const buffer = Buffer.alloc(length);
    if (length > 0) {
      const fd = fs.openSync(file, 'r');
      try { fs.readSync(fd, buffer, 0, length, offset); } finally { fs.closeSync(fd); }
    }
    return { runId: runtime.runId, stream, content: buffer.toString('utf8'), cursor: offset, nextCursor: offset + length, eof: offset + length >= size };
  }
}

export const taskScriptManager = new TaskScriptManager();
