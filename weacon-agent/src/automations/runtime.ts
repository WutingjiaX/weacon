import fs from 'node:fs';
import path from 'node:path';
import { tasksRoot } from '../identity.js';
import type { TaskSetupAutomation } from './task-setup.js';

export type AutomationRunStatus =
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'timed_out'
  | 'interrupted';

export interface AutomationRunRecord {
  kind: 'automation';
  runId: string;
  taskId: string;
  automationId?: string;
  stepId: string;
  repoName?: string;
  command: string;
  cwd: string;
  pid: number;
  pgid: number;
  status: AutomationRunStatus;
  blocking: boolean;
  timeoutSeconds: number;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  error?: string;
  stdoutPath: string;
  stderrPath: string;
}

export interface AutomationStepView {
  id: string;
  executionKey: string;
  automationId: string;
  stepId: string;
  name: string;
  blocking: boolean;
  cwdRepo?: string;
  cwdPath?: string;
  timeoutSeconds: number;
  command: string;
  status: 'pending' | AutomationRunStatus;
  runId?: string;
  pid?: number;
  pgid?: number;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  error?: string;
  stdout?: string;
  stderr?: string;
}

const SAFE_NAME = /^[A-Za-z0-9._-]{1,128}$/;
const LOG_TAIL_BYTES = 64 * 1024;

function taskDirectory(taskId: string): string {
  if (!SAFE_NAME.test(taskId)) throw new Error(`invalid taskId: ${taskId}`);
  return path.join(tasksRoot(), taskId);
}

export function writeAutomationRecord(file: string, value: AutomationRunRecord): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

function readRecord(file: string): AutomationRunRecord | null {
  try {
    const record = JSON.parse(fs.readFileSync(file, 'utf8')) as AutomationRunRecord;
    if (record.kind !== 'automation' || !record.runId || !Number.isSafeInteger(record.pid)) return null;
    return record;
  } catch {
    return null;
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Protect against killing an unrelated process after Linux reuses a stale PID. */
export function automationProcessMatches(record: AutomationRunRecord): boolean {
  if (!processAlive(record.pid)) return false;
  if (process.platform !== 'linux') return true;
  try {
    const environment = fs.readFileSync(`/proc/${record.pid}/environ`, 'utf8').split('\0');
    if (environment.includes(`WEACON_AUTOMATION_RUN_ID=${record.runId}`)) return true;
    // Records created before the run-id marker was introduced are accepted
    // only when both their process group and working directory still match.
    const stat = fs.readFileSync(`/proc/${record.pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
    const cwd = fs.realpathSync(`/proc/${record.pid}/cwd`);
    return Number(fields[2]) === record.pgid && cwd === fs.realpathSync(record.cwd);
  } catch {
    return false;
  }
}

function tailFile(file: string): string {
  try {
    const size = fs.statSync(file).size;
    const length = Math.min(size, LOG_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    const fd = fs.openSync(file, 'r');
    try {
      fs.readSync(fd, buffer, 0, length, size - length);
    } finally {
      fs.closeSync(fd);
    }
    return buffer.toString('utf8');
  } catch {
    return '';
  }
}

function recordsForTask(taskId: string): Array<{ file: string; record: AutomationRunRecord }> {
  const root = path.join(taskDirectory(taskId), 'executions', 'automations');
  if (!fs.existsSync(root)) return [];
  const result: Array<{ file: string; record: AutomationRunRecord }> = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !SAFE_NAME.test(entry.name)) continue;
    const file = path.join(root, entry.name, 'metadata.json');
    const record = readRecord(file);
    if (!record || record.taskId !== taskId || record.runId !== entry.name) continue;
    if (record.status === 'running' && !automationProcessMatches(record)) {
      const finishedAt = new Date().toISOString();
      const interrupted: AutomationRunRecord = {
        ...record,
        status: 'interrupted',
        finishedAt,
        durationMs: Math.max(0, Date.now() - new Date(record.startedAt).getTime()),
        error: 'Automation process exited while the Agent was unavailable',
      };
      writeAutomationRecord(file, interrupted);
      result.push({ file, record: interrupted });
    } else {
      result.push({ file, record });
    }
  }
  return result.sort((left, right) => left.record.startedAt.localeCompare(right.record.startedAt));
}

function viewFromStep(step: TaskSetupAutomation, record?: AutomationRunRecord): AutomationStepView {
  const automationId = step.automationId ?? (step.id.split('.').slice(0, -1).join('.') || 'automation');
  const stepId = step.stepId ?? step.id.split('.').at(-1) ?? step.id;
  return {
    id: step.id,
    executionKey: `${step.cwdRepo ?? ''}:${step.id}`,
    automationId,
    stepId,
    name: step.name,
    blocking: step.blocking,
    cwdRepo: step.cwdRepo,
    cwdPath: step.cwdPath,
    timeoutSeconds: step.timeoutSeconds,
    command: step.run,
    status: record?.status ?? 'pending',
    ...(record ? {
      runId: record.runId,
      pid: record.pid,
      pgid: record.pgid,
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
      durationMs: record.durationMs,
      exitCode: record.exitCode,
      signal: record.signal,
      error: record.error,
      stdout: tailFile(record.stdoutPath),
      stderr: tailFile(record.stderrPath),
    } : {}),
  };
}

export function listTaskAutomationRuns(taskId: string, steps: TaskSetupAutomation[]): AutomationStepView[] {
  const latest = new Map<string, AutomationRunRecord>();
  for (const { record } of recordsForTask(taskId)) {
    const key = `${record.repoName ?? ''}:${record.automationId ?? ''}.${record.stepId}`;
    latest.set(key, record);
  }
  return steps.map((step) => viewFromStep(step, latest.get(`${step.cwdRepo ?? ''}:${step.id}`)));
}

export function cancelPersistedTaskAutomation(taskId: string): boolean {
  const running = recordsForTask(taskId)
    .filter(({ record }) => record.status === 'running' && automationProcessMatches(record))
    .sort((left, right) => right.record.startedAt.localeCompare(left.record.startedAt));
  if (running.length === 0) return false;
  for (const { file, record } of running) {
    try {
      process.kill(-record.pgid, 'SIGTERM');
    } catch {
      try { process.kill(record.pid, 'SIGTERM'); } catch {}
    }
    writeAutomationRecord(file, {
      ...record,
      status: 'cancelled',
      finishedAt: new Date().toISOString(),
      durationMs: Math.max(0, Date.now() - new Date(record.startedAt).getTime()),
      error: 'cancelled by user',
    });
    setTimeout(() => {
      if (!automationProcessMatches(record)) return;
      try { process.kill(-record.pgid, 'SIGKILL'); } catch {
        try { process.kill(record.pid, 'SIGKILL'); } catch {}
      }
    }, 5_000).unref();
  }
  return true;
}
