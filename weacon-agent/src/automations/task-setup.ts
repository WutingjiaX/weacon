import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import {
  type AutomationRunRecord,
  writeAutomationRecord,
} from './runtime.js';

export interface TaskSetupAutomation {
  id: string;
  name: string;
  run: string;
  blocking: boolean;
  automationId?: string;
  stepId?: string;
  cwdRepo?: string;
  cwdPath?: string;
  timeoutSeconds: number;
}

export interface TaskSetupStepResult {
  id: string;
  name: string;
  blocking: boolean;
  ok: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  durationMs: number;
  output: string;
  runId?: string;
  pid?: number;
  pgid?: number;
  recordPath?: string;
  cancelled?: boolean;
  error?: string;
}

export interface TaskSetupOutputChunk {
  stream: 'stdout' | 'stderr';
  chunk: string;
}

interface RepositoryAutomationFile {
  version?: unknown;
  automations?: unknown;
}

const ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const OUTPUT_LIMIT = 64 * 1024;
const MAX_TIMEOUT_SECONDS = 2 * 60 * 60;
const PROFILE_ENV_LIMIT = 1024 * 1024;
const PROFILE_ENV_TIMEOUT_MS = 10_000;
const CONFIG_RELATIVE_PATH = path.join('.weacon', 'automations.json');
const CONFIG_SIZE_LIMIT = 256 * 1024;
const PROFILE_ENV_IGNORED_KEYS = new Set(['PWD', 'OLDPWD', 'SHLVL', '_']);

function taskDirectoryForWorktree(worktreeRoot: string): string {
  return path.basename(worktreeRoot) === 'worktree' ? path.dirname(worktreeRoot) : worktreeRoot;
}

function immediateChild(root: string, name: string): string {
  if (!ID_PATTERN.test(name)) throw new Error(`invalid cwdRepo: ${name}`);
  return path.join(root, name);
}

export function parseTaskSetupAutomations(value: unknown): TaskSetupAutomation[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error('automations must be an array');
  if (value.length > 20) throw new Error('automations exceeds the 20 step limit');
  return value.map((entry, index) => {
    const item = (entry ?? {}) as Record<string, unknown>;
    const id = String(item.id ?? `step-${index + 1}`).trim();
    const name = String(item.name ?? id).trim();
    const run = String(item.run ?? '').trim();
    const cwdRepo = String(item.cwdRepo ?? '').trim() || undefined;
    const cwdPath = String(item.cwdPath ?? '').trim() || undefined;
    const requestedTimeout = Number(item.timeoutSeconds ?? 300);
    if (!ID_PATTERN.test(id)) throw new Error(`invalid automation id: ${id}`);
    if (!name || name.length > 128) throw new Error(`invalid automation name: ${name}`);
    if (!run || run.length > 16_384) throw new Error(`invalid command for automation ${id}`);
    if (cwdPath && (path.isAbsolute(cwdPath) || cwdPath.split(/[\\/]/).includes('..'))) {
      throw new Error(`automation ${id} cwdPath must stay inside the worktree`);
    }
    if (!Number.isFinite(requestedTimeout) || requestedTimeout < 1 || requestedTimeout > MAX_TIMEOUT_SECONDS) {
      throw new Error(`automation ${id} timeoutSeconds must be between 1 and ${MAX_TIMEOUT_SECONDS}`);
    }
    return {
      id,
      name,
      run,
      blocking: item.blocking !== false,
      automationId: typeof item.automationId === 'string' ? item.automationId : undefined,
      stepId: typeof item.stepId === 'string' ? item.stepId : undefined,
      cwdRepo,
      cwdPath,
      timeoutSeconds: Math.trunc(requestedTimeout),
    };
  });
}

/** Read task setup steps from each checked-out repository in task repo order. */
export function loadTaskSetupAutomations(
  worktreeRoot: string,
  repoNames: string[],
  configRoot: string,
): { steps: TaskSetupAutomation[]; sources: string[] } {
  const steps: TaskSetupAutomation[] = [];
  const sources: string[] = [];
  for (const repoName of repoNames) {
    const repoRoot = immediateChild(configRoot, repoName);
    const configPath = path.join(repoRoot, CONFIG_RELATIVE_PATH);
    if (!fs.existsSync(configPath)) continue;
    const realRepoRoot = fs.realpathSync(repoRoot);
    const realConfigPath = fs.realpathSync(configPath);
    if (path.relative(realRepoRoot, realConfigPath).startsWith('..')) {
      throw new Error(`${repoName}/${CONFIG_RELATIVE_PATH} escapes the task snapshot`);
    }
    const stat = fs.statSync(realConfigPath);
    if (!stat.isFile() || stat.size > CONFIG_SIZE_LIMIT) {
      throw new Error(`${repoName}/${CONFIG_RELATIVE_PATH} must be a file no larger than 256 KiB`);
    }
    let parsed: RepositoryAutomationFile;
    try {
      parsed = JSON.parse(fs.readFileSync(realConfigPath, 'utf8')) as RepositoryAutomationFile;
    } catch (error) {
      throw new Error(`${repoName}/${CONFIG_RELATIVE_PATH} is invalid JSON: ${error instanceof Error ? error.message : error}`);
    }
    if (parsed.version !== 1) throw new Error(`${repoName}/${CONFIG_RELATIVE_PATH} requires version: 1`);
    if (!Array.isArray(parsed.automations)) {
      throw new Error(`${repoName}/${CONFIG_RELATIVE_PATH} automations must be an array`);
    }
    const taskAutomations = parsed.automations.filter((entry) => {
      const item = (entry ?? {}) as Record<string, unknown>;
      return item.trigger === 'task.after_worktree_created';
    });
    for (const [automationIndex, entry] of taskAutomations.entries()) {
      const automation = (entry ?? {}) as Record<string, unknown>;
      const automationId = String(automation.id ?? `automation-${automationIndex + 1}`).trim();
      if (!ID_PATTERN.test(automationId)) throw new Error(`invalid automation id in ${repoName}: ${automationId}`);
      if (!Array.isArray(automation.steps)) throw new Error(`automation ${automationId} steps must be an array`);
      const normalized = automation.steps.map((rawStep, stepIndex) => {
        const step = (rawStep ?? {}) as Record<string, unknown>;
        const stepId = String(step.id ?? `step-${stepIndex + 1}`).trim();
        return {
          ...step,
          id: `${automationId}.${stepId}`,
          name: String(step.name ?? `${automationId} / ${stepId}`),
          automationId,
          stepId,
          cwdRepo: repoName,
          cwdPath: String(step.cwd ?? step.cwdPath ?? '').trim() || undefined,
        };
      });
      steps.push(...parseTaskSetupAutomations(normalized));
    }
    sources.push(`${path.relative(taskDirectoryForWorktree(worktreeRoot), configPath).replaceAll('\\', '/')}`);
  }
  if (steps.length > 20) throw new Error('repository automations exceed the 20 step task limit');
  return { steps, sources };
}

function appendOutput(current: string, chunk: Buffer | string): string {
  const next = current + chunk.toString();
  return next.length > OUTPUT_LIMIT ? next.slice(-OUTPUT_LIMIT) : next;
}

function stopProcessGroup(child: ChildProcess): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    try { child.kill('SIGTERM'); } catch {}
  }
}

function parseProfileEnvironment(buffer: Buffer): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const entry of buffer.toString().split('\0')) {
    if (!entry) continue;
    const separator = entry.indexOf('=');
    if (separator <= 0) continue;
    const key = entry.slice(0, separator);
    if (
      PROFILE_ENV_IGNORED_KEYS.has(key)
      || key.startsWith('BASH_FUNC_')
      || key.startsWith('WEACON_')
    ) continue;
    environment[key] = entry.slice(separator + 1);
  }
  return environment;
}

/** Resolve the user's latest login + interactive shell environment for every
 * automation run. Use a unique NUL-delimited marker to skip shell banners.
 * macOS login shells may close inherited file descriptors other than stdio. */
export function captureAutomationProfileEnvironment(
  baseEnvironment: NodeJS.ProcessEnv = process.env,
  abortSignal?: AbortSignal,
): Promise<NodeJS.ProcessEnv> {
  const shell = baseEnvironment.SHELL || '/bin/bash';
  return new Promise((resolve, reject) => {
    let settled = false;
    let size = 0;
    const chunks: Buffer[] = [];
    let stderr = '';
    const marker = crypto.randomUUID();
    const separator = Buffer.from('\0' + marker + '\0');
    const command = "printf '\\000" + marker + "\\000'; /usr/bin/env -0";
    const child = spawn(shell, ['-lic', command], {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: baseEnvironment,
    });
    const finish = (error?: Error, environment?: NodeJS.ProcessEnv) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      abortSignal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(environment ?? {});
    };
    const terminate = () => stopProcessGroup(child);
    const onAbort = () => {
      terminate();
      finish(new Error('cancelled while loading the shell profile'));
    };
    const timeout = setTimeout(() => {
      terminate();
      finish(new Error(`shell profile did not finish within ${PROFILE_ENV_TIMEOUT_MS / 1000}s`));
    }, PROFILE_ENV_TIMEOUT_MS);
    timeout.unref();
    child.stdio[2]?.on('data', (chunk: Buffer | string) => {
      stderr = appendOutput(stderr, chunk);
    });
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > PROFILE_ENV_LIMIT) {
        terminate();
        finish(new Error('shell profile environment exceeds 1 MiB'));
        return;
      }
      chunks.push(chunk);
    });
    child.once('error', (error) => finish(new Error(`failed to load shell profile with ${shell}: ${error.message}`)));
    child.once('close', (exitCode, signal) => {
      if (settled) return;
      if (exitCode !== 0) {
        const detail = stderr.trim();
        finish(new Error(
          `shell profile exited with code ${exitCode}${signal ? ` (${signal})` : ''}${detail ? `: ${detail}` : ''}`,
        ));
        return;
      }
      const output = Buffer.concat(chunks);
      const start = output.indexOf(separator);
      if (start < 0) return finish(new Error('shell profile did not produce an environment'));
      finish(undefined, parseProfileEnvironment(output.subarray(start + separator.length)));
    });
    abortSignal?.addEventListener('abort', onAbort, { once: true });
    if (abortSignal?.aborted) onAbort();
  });
}

export async function runTaskSetupStep(
  step: TaskSetupAutomation,
  worktreeRoot: string,
  onOutput?: (output: TaskSetupOutputChunk) => void,
  abortSignal?: AbortSignal,
  repoRoots?: Record<string, string>,
): Promise<TaskSetupStepResult> {
  const startedAt = Date.now();
  let cwd: string;
  try {
    const repoRoot = step.cwdRepo
      ? repoRoots?.[step.cwdRepo] ?? immediateChild(worktreeRoot, step.cwdRepo)
      : worktreeRoot;
    const realRepoRoot = fs.realpathSync(repoRoot);
    cwd = fs.realpathSync(path.resolve(repoRoot, step.cwdPath ?? '.'));
    const relative = path.relative(realRepoRoot, cwd);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error(`automation ${step.id} cwd escapes its repository`);
    }
  } catch (error) {
    return {
      id: step.id,
      name: step.name,
      blocking: step.blocking,
      ok: false,
      exitCode: null,
      signal: null,
      durationMs: Date.now() - startedAt,
      output: '',
      error: error instanceof Error ? error.message : String(error),
    };
  }

  let profileEnvironment: NodeJS.ProcessEnv;
  try {
    profileEnvironment = await captureAutomationProfileEnvironment(process.env, abortSignal);
  } catch (error) {
    return {
      id: step.id,
      name: step.name,
      blocking: step.blocking,
      ok: false,
      exitCode: null,
      signal: null,
      durationMs: Date.now() - startedAt,
      output: '',
      ...(abortSignal?.aborted ? { cancelled: true } : {}),
      error: error instanceof Error ? error.message : String(error),
    };
  }

  return new Promise((resolve) => {
    const runId = crypto.randomUUID();
    const taskDirectory = taskDirectoryForWorktree(worktreeRoot);
    const runDirectory = path.join(taskDirectory, 'executions', 'automations', runId);
    const stdoutPath = path.join(runDirectory, 'stdout.log');
    const stderrPath = path.join(runDirectory, 'stderr.log');
    const recordPath = path.join(runDirectory, 'metadata.json');
    fs.mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
    fs.writeFileSync(stdoutPath, '', { mode: 0o600 });
    fs.writeFileSync(stderrPath, '', { mode: 0o600 });
    let output = '';
    let timedOut = false;
    let cancelled = abortSignal?.aborted === true;
    const stdoutFd = fs.openSync(stdoutPath, 'a', 0o600);
    const stderrFd = fs.openSync(stderrPath, 'a', 0o600);
    let child: ChildProcess;
    try {
      child = spawn('/bin/bash', ['-c', step.run], {
        cwd,
        detached: true,
        stdio: ['ignore', stdoutFd, stderrFd],
        env: {
          ...profileEnvironment,
          HOME: profileEnvironment.HOME ?? process.env.HOME,
          LANG: profileEnvironment.LANG ?? process.env.LANG ?? 'C.UTF-8',
          WEACON_WORKTREE_ROOT: worktreeRoot,
          WEACON_TASK_SCRIPTS_ROOT: path.join(taskDirectory, 'scripts', 'snapshots'),
          WEACON_AUTOMATION_RUN_ID: runId,
        },
      });
    } finally {
      fs.closeSync(stdoutFd);
      fs.closeSync(stderrFd);
    }
    if (!child.pid) {
      resolve({
        id: step.id, name: step.name, blocking: step.blocking, ok: false,
        exitCode: null, signal: null, durationMs: Date.now() - startedAt, output: '',
        runId, recordPath, error: 'automation process started without a pid',
      });
      return;
    }
    const baseRecord: AutomationRunRecord = {
      kind: 'automation',
      runId,
      taskId: path.basename(taskDirectory),
      automationId: step.automationId,
      stepId: step.stepId ?? step.id,
      repoName: step.cwdRepo,
      command: step.run,
      cwd,
      pid: child.pid,
      pgid: child.pid,
      status: 'running',
      blocking: step.blocking,
      timeoutSeconds: step.timeoutSeconds,
      startedAt: new Date(startedAt).toISOString(),
      stdoutPath,
      stderrPath,
    };
    writeAutomationRecord(recordPath, baseRecord);
    let stdoutOffset = 0;
    let stderrOffset = 0;
    const readOutput = (file: string, stream: 'stdout' | 'stderr', offset: number): number => {
      const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
      if (size <= offset) return offset;
      const buffer = Buffer.alloc(size - offset);
      const fd = fs.openSync(file, 'r');
      try { fs.readSync(fd, buffer, 0, buffer.length, offset); } finally { fs.closeSync(fd); }
      output = appendOutput(output, buffer);
      onOutput?.({ stream, chunk: buffer.toString() });
      return size;
    };
    const flushOutput = () => {
      stdoutOffset = readOutput(stdoutPath, 'stdout', stdoutOffset);
      stderrOffset = readOutput(stderrPath, 'stderr', stderrOffset);
    };
    const outputPoll = setInterval(flushOutput, 400);
    outputPoll.unref();
    const forceStop = () => {
      stopProcessGroup(child);
      setTimeout(() => {
        if (child.exitCode == null && child.signalCode == null && child.pid) {
          try { process.kill(-child.pid, 'SIGKILL'); } catch {}
        }
      }, 5_000).unref();
    };
    const onAbort = () => {
      cancelled = true;
      forceStop();
    };
    abortSignal?.addEventListener('abort', onAbort, { once: true });
    if (cancelled) forceStop();
    const timeout = setTimeout(() => {
      timedOut = true;
      forceStop();
    }, step.timeoutSeconds * 1000);
    timeout.unref();
    child.once('error', (error) => {
      clearTimeout(timeout);
      clearInterval(outputPoll);
      flushOutput();
      abortSignal?.removeEventListener('abort', onAbort);
      const durationMs = Date.now() - startedAt;
      writeAutomationRecord(recordPath, {
        ...baseRecord, status: 'failed', finishedAt: new Date().toISOString(),
        durationMs, error: error.message,
      });
      resolve({
        id: step.id,
        name: step.name,
        blocking: step.blocking,
        ok: false,
        exitCode: null,
        signal: null,
        durationMs,
        output,
        runId,
        pid: child.pid,
        pgid: child.pid,
        recordPath,
        error: error.message,
      });
    });
    child.once('close', (exitCode, signal) => {
      clearTimeout(timeout);
      clearInterval(outputPoll);
      flushOutput();
      abortSignal?.removeEventListener('abort', onAbort);
      const ok = exitCode === 0 && !timedOut && !cancelled;
      const durationMs = Date.now() - startedAt;
      const error = cancelled
        ? 'cancelled by user'
        : timedOut
          ? `timed out after ${step.timeoutSeconds}s`
          : ok ? undefined : `exited with code ${exitCode}`;
      writeAutomationRecord(recordPath, {
        ...baseRecord,
        status: cancelled ? 'cancelled' : timedOut ? 'timed_out' : ok ? 'succeeded' : 'failed',
        finishedAt: new Date().toISOString(),
        durationMs,
        exitCode,
        signal,
        ...(error ? { error } : {}),
      });
      resolve({
        id: step.id,
        name: step.name,
        blocking: step.blocking,
        ok,
        exitCode,
        signal,
        durationMs,
        output,
        runId,
        pid: child.pid,
        pgid: child.pid,
        recordPath,
        ...(cancelled
          ? { cancelled: true, error: 'cancelled by user' }
          : !ok
            ? { error: timedOut ? `timed out after ${step.timeoutSeconds}s` : `exited with code ${exitCode}` }
            : {}),
      });
    });
  });
}
