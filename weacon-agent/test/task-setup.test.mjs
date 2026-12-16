import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  captureAutomationProfileEnvironment,
  loadTaskSetupAutomations,
  parseTaskSetupAutomations,
  runTaskSetupStep,
} from '../dist/automations/task-setup.js';
import {
  cancelPersistedTaskAutomation,
  listTaskAutomationRuns,
  writeAutomationRecord,
} from '../dist/automations/runtime.js';

test('loads task setup automations from task snapshots in repo order', () => {
  const task = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-task-setup-config-'));
  const worktree = path.join(task, 'worktree');
  const snapshots = path.join(task, 'scripts', 'snapshots');
  try {
    for (const repo of ['frontend', 'backend']) {
      fs.mkdirSync(path.join(worktree, repo), { recursive: true });
      fs.mkdirSync(path.join(snapshots, repo, '.weacon'), { recursive: true });
    }
    fs.writeFileSync(path.join(snapshots, 'frontend', '.weacon', 'automations.json'), JSON.stringify({
      version: 1,
      automations: [{
        id: 'workspace',
        trigger: 'task.after_worktree_created',
        steps: [{ id: 'install', name: 'install', run: 'pnpm install', blocking: true, cwd: '.' }],
      }],
    }));
    fs.writeFileSync(path.join(snapshots, 'backend', '.weacon', 'automations.json'), JSON.stringify({
      version: 1,
      automations: [
        { id: 'ignore', trigger: 'session.before_start', steps: [{ id: 'ignore', run: 'false' }] },
        { id: 'workspace', trigger: 'task.after_worktree_created', steps: [{ id: 'download', run: 'go mod download', blocking: false }] },
      ],
    }));
    const resolved = loadTaskSetupAutomations(worktree, ['frontend', 'backend'], snapshots);
    assert.deepEqual(resolved.sources, [
      'scripts/snapshots/frontend/.weacon/automations.json',
      'scripts/snapshots/backend/.weacon/automations.json',
    ]);
    assert.deepEqual(resolved.steps.map((step) => [step.id, step.cwdRepo, step.blocking]), [
      ['workspace.install', 'frontend', true],
      ['workspace.download', 'backend', false],
    ]);
  } finally {
    fs.rmSync(task, { recursive: true, force: true });
  }
});

test('repository config is fail-closed when invalid', () => {
  const task = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-task-setup-invalid-'));
  const worktree = path.join(task, 'worktree');
  const snapshots = path.join(task, 'scripts', 'snapshots');
  try {
    fs.mkdirSync(path.join(worktree, 'demo'), { recursive: true });
    fs.mkdirSync(path.join(snapshots, 'demo', '.weacon'), { recursive: true });
    fs.writeFileSync(path.join(snapshots, 'demo', '.weacon', 'automations.json'), '{ nope');
    assert.throws(() => loadTaskSetupAutomations(worktree, ['demo'], snapshots), /invalid JSON/);
  } finally {
    fs.rmSync(task, { recursive: true, force: true });
  }
});

test('loads automation definitions from an immutable task snapshot while keeping repo cwd', () => {
  const task = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-task-setup-snapshot-'));
  const worktree = path.join(task, 'worktree');
  const snapshots = path.join(task, 'scripts', 'snapshots');
  try {
    fs.mkdirSync(path.join(worktree, 'demo', '.weacon'), { recursive: true });
    fs.mkdirSync(path.join(snapshots, 'demo', '.weacon'), { recursive: true });
    fs.writeFileSync(path.join(worktree, 'demo', '.weacon', 'automations.json'), JSON.stringify({
      version: 1,
      automations: [{ id: 'repo', trigger: 'task.after_worktree_created', steps: [{ id: 'wrong', run: 'false' }] }],
    }));
    fs.writeFileSync(path.join(snapshots, 'demo', '.weacon', 'automations.json'), JSON.stringify({
      version: 1,
      automations: [{ id: 'managed', trigger: 'task.after_worktree_created', steps: [{ id: 'right', run: 'true' }] }],
    }));
    const resolved = loadTaskSetupAutomations(worktree, ['demo'], snapshots);
    assert.deepEqual(resolved.steps.map((step) => step.id), ['managed.right']);
    assert.deepEqual(resolved.sources, ['scripts/snapshots/demo/.weacon/automations.json']);
  } finally {
    fs.rmSync(task, { recursive: true, force: true });
  }
});

test('task setup parser preserves blocking semantics and validates timeout', () => {
  const steps = parseTaskSetupAutomations([
    { id: 'install', name: 'install', run: 'true', blocking: true },
    { id: 'warm', name: 'warm', run: 'true', blocking: false, timeoutSeconds: 12 },
  ]);
  assert.equal(steps[0].blocking, true);
  assert.equal(steps[1].blocking, false);
  assert.equal(steps[1].timeoutSeconds, 12);
  assert.equal(parseTaskSetupAutomations([
    { id: 'long', name: 'long', run: 'true', timeoutSeconds: 7200 },
  ])[0].timeoutSeconds, 7200);
  assert.throws(
    () => parseTaskSetupAutomations([{ id: 'bad', name: 'bad', run: 'true', timeoutSeconds: 0 }]),
    /between 1 and 7200/,
  );
  assert.throws(
    () => parseTaskSetupAutomations([{ id: 'too-long', name: 'too-long', run: 'true', timeoutSeconds: 7201 }]),
    /between 1 and 7200/,
  );
});

test('task setup command runs in the selected repository', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-task-setup-'));
  try {
    fs.mkdirSync(path.join(root, 'demo'));
    const [step] = parseTaskSetupAutomations([
      { id: 'pwd', name: 'pwd', run: 'pwd', cwdRepo: 'demo', blocking: false },
    ]);
    const result = await runTaskSetupStep(step, root);
    assert.equal(result.ok, true);
    assert.equal(result.output.trim(), path.join(root, 'demo'));
    assert.ok(result.pid);
    assert.equal(result.pgid, result.pid);
    assert.ok(result.runId);
    assert.ok(result.recordPath);
    const record = JSON.parse(fs.readFileSync(result.recordPath, 'utf8'));
    assert.equal(record.kind, 'automation');
    assert.equal(record.command, 'pwd');
    assert.equal(record.cwd, path.join(root, 'demo'));
    assert.equal(record.pid, result.pid);
    assert.equal(record.status, 'succeeded');
    assert.equal(fs.readFileSync(record.stdoutPath, 'utf8').trim(), path.join(root, 'demo'));
    assert.equal(fs.readFileSync(record.stderrPath, 'utf8'), '');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('automation environment is freshly loaded from the user login and interactive profile', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-automation-profile-'));
  const bin = path.join(home, 'profile-bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(home, '.bash_profile'), [
    'printf "profile banner that must not enter env data"',
    `export PATH=${JSON.stringify(bin)}:$PATH`,
    'export AUTOMATION_PROFILE_VALUE=first',
    'export WEACON_AUTOMATION_RUN_ID=profile-must-not-override-platform',
  ].join('\n'));
  try {
    const baseEnvironment = { ...process.env, HOME: home, SHELL: '/bin/bash' };
    const first = await captureAutomationProfileEnvironment(baseEnvironment);
    assert.equal(first.AUTOMATION_PROFILE_VALUE, 'first');
    assert.equal(first.PATH?.split(path.delimiter)[0], bin);
    assert.equal(first.WEACON_AUTOMATION_RUN_ID, undefined);

    fs.writeFileSync(path.join(home, '.bash_profile'), [
      `export PATH=${JSON.stringify(bin)}:$PATH`,
      'export AUTOMATION_PROFILE_VALUE=second',
    ].join('\n'));
    const second = await captureAutomationProfileEnvironment(baseEnvironment);
    assert.equal(second.AUTOMATION_PROFILE_VALUE, 'second');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('task setup command runs in a nested target path without a compatibility symlink', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-task-setup-nested-'));
  try {
    const nested = path.join(root, 'creation_workspace', 'repos', 'aigc_dag');
    fs.mkdirSync(nested, { recursive: true });
    const [step] = parseTaskSetupAutomations([
      { id: 'pwd-nested', name: 'pwd nested', run: 'pwd', cwdRepo: 'aigc_dag', blocking: false },
    ]);
    const result = await runTaskSetupStep(step, root, undefined, undefined, { aigc_dag: nested });
    assert.equal(fs.existsSync(path.join(root, 'aigc_dag')), false);
    assert.equal(result.ok, true);
    assert.equal(result.output.trim(), nested);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('task setup runner streams stdout and stderr while retaining final output', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-task-setup-output-'));
  try {
    const [step] = parseTaskSetupAutomations([
      { id: 'logs', name: 'logs', run: 'printf stdout; printf stderr >&2', blocking: false },
    ]);
    const chunks = [];
    const result = await runTaskSetupStep(step, root, (chunk) => chunks.push(chunk));
    assert.equal(result.ok, true);
    assert.match(result.output, /stdout/);
    assert.match(result.output, /stderr/);
    assert.deepEqual(new Set(chunks.map((chunk) => chunk.stream)), new Set(['stdout', 'stderr']));
    assert.match(chunks.map((chunk) => chunk.chunk).join(''), /stdout/);
    assert.match(chunks.map((chunk) => chunk.chunk).join(''), /stderr/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('task setup cancellation terminates the running process group', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-task-setup-cancel-'));
  try {
    const [step] = parseTaskSetupAutomations([
      { id: 'wait', name: 'wait', run: 'sleep 30', blocking: true },
    ]);
    const controller = new AbortController();
    const startedAt = Date.now();
    const pending = runTaskSetupStep(step, root, undefined, controller.signal);
    setTimeout(() => controller.abort(), 100);
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.cancelled, true);
    assert.match(result.error ?? '', /cancelled/);
    assert.ok(Date.now() - startedAt < 5_000);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('persisted automation state and cancellation survive Agent memory loss', async () => {
  const taskId = `runtime-test-${crypto.randomUUID()}`;
  const runId = crypto.randomUUID();
  const taskRoot = path.join(os.homedir(), '.weacon', 'tasks', taskId);
  const runRoot = path.join(taskRoot, 'executions', 'automations', runId);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-automation-runtime-'));
  fs.mkdirSync(runRoot, { recursive: true });
  const stdoutPath = path.join(runRoot, 'stdout.log');
  const stderrPath = path.join(runRoot, 'stderr.log');
  fs.writeFileSync(stdoutPath, 'restored stdout\n');
  fs.writeFileSync(stderrPath, 'restored stderr\n');
  const child = spawn('/bin/bash', ['-lc', 'sleep 30'], {
    cwd,
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, WEACON_AUTOMATION_RUN_ID: runId },
  });
  assert.ok(child.pid);
  child.unref();
  try {
    writeAutomationRecord(path.join(runRoot, 'metadata.json'), {
      kind: 'automation',
      runId,
      taskId,
      automationId: 'setup',
      stepId: 'wait',
      repoName: 'demo',
      command: 'sleep 30',
      cwd,
      pid: child.pid,
      pgid: child.pid,
      status: 'running',
      blocking: false,
      timeoutSeconds: 30,
      startedAt: new Date().toISOString(),
      stdoutPath,
      stderrPath,
    });
    const [step] = parseTaskSetupAutomations([{
      id: 'setup.wait',
      automationId: 'setup',
      stepId: 'wait',
      name: 'wait',
      run: 'sleep 30',
      cwdRepo: 'demo',
      blocking: false,
    }]);
    const [view] = listTaskAutomationRuns(taskId, [step]);
    assert.equal(view.status, 'running');
    assert.match(view.stdout, /restored stdout/);
    assert.match(view.stderr, /restored stderr/);
    assert.equal(cancelPersistedTaskAutomation(taskId), true);
    const [cancelled] = listTaskAutomationRuns(taskId, [step]);
    assert.equal(cancelled.status, 'cancelled');
  } finally {
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    fs.rmSync(taskRoot, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('task setup parser rejects traversal', () => {
  assert.throws(
    () => parseTaskSetupAutomations([{ id: 'escape', name: 'escape', run: 'true', cwdPath: '../outside' }]),
    /stay inside the worktree/,
  );
});

test('task setup runner rejects a cwd symlink that escapes the repository', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-task-setup-link-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-task-setup-outside-'));
  try {
    fs.mkdirSync(path.join(root, 'demo'));
    fs.symlinkSync(outside, path.join(root, 'demo', 'outside'));
    const [step] = parseTaskSetupAutomations([
      { id: 'escape', name: 'escape', run: 'true', cwdRepo: 'demo', cwdPath: 'outside' },
    ]);
    const result = await runTaskSetupStep(step, root);
    assert.equal(result.ok, false);
    assert.match(result.error, /cwd escapes/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
