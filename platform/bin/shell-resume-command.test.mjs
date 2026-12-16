import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { shellResumeCommand } from '../module/tasks/shellResumeCommand.mjs';

const base = { taskId: 'task-one', sessionId: 'session-one', cwdPath: '.' };

test('builds a Claude Code shell resume command', () => {
  assert.equal(
    shellResumeCommand({ ...base, provider: 'claude-code' }),
    `cd "$HOME"/'.weacon/tasks/task-one/worktree' && CLAUDE_CONFIG_DIR="$HOME/.weacon/tasks/task-one/sessions/claude" claude --resume 'session-one' --dangerously-skip-permissions`,
  );
});

test('builds a Codex shell resume command', () => {
  assert.equal(
    shellResumeCommand({ ...base, provider: 'codex', cwdPath: 'repo/src' }),
    `cd "$HOME"/'.weacon/tasks/task-one/worktree/repo/src' && CODEX_HOME="$HOME/.weacon/tasks/task-one/sessions/codex" codex resume --dangerously-bypass-approvals-and-sandbox 'session-one'`,
  );
});

test('feature chats resume from isolated feature cwd and provider storage', () => {
  assert.equal(
    shellResumeCommand({ ...base, provider: 'claude-code', featureId: '42' }),
    `cd "$HOME"/'.weacon/feature/42/chat' && CLAUDE_CONFIG_DIR="$HOME/.weacon/feature/42/provider-sessions/claude" claude --resume 'session-one' --dangerously-skip-permissions`,
  );
});

test('builds a TraeX shell resume command and quotes shell values', () => {
  assert.equal(
    shellResumeCommand({ provider: 'traex', taskId: 'task-one', sessionId: "session'one", cwdPath: "repo's/src" }),
    `cd "$HOME"/'.weacon/tasks/task-one/worktree/repo'"'"'s/src' && TRAE_HOME="$HOME/.weacon/tasks/task-one/sessions/traex" traex resume --dangerously-bypass-approvals-and-sandbox 'session'"'"'one'`,
  );
});

test('builds a Pi shell resume command against its task-local native session', () => {
  assert.equal(
    shellResumeCommand({ ...base, provider: 'pi' }),
    `cd "$HOME"/'.weacon/tasks/task-one/worktree' && PI_CODING_AGENT_DIR="$HOME/.weacon/tasks/task-one/sessions/pi" pi --no-approve --session "$HOME/.weacon/tasks/task-one/sessions/pi/sessions/session-one.jsonl"`,
  );
});

test('Pi shell resume expands its session path without relying on the inline env assignment', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-pi-resume-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.weacon/tasks/task-one/worktree'), { recursive: true });
  const command = shellResumeCommand({ ...base, provider: 'pi' });
  const output = execFileSync('/bin/bash', ['-c', `pi() { printf '%s\n' "$PI_CODING_AGENT_DIR" "$@"; }; ${command}`], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home },
  }).trim().split('\n');

  assert.deepEqual(output, [
    path.join(home, '.weacon/tasks/task-one/sessions/pi'),
    '--no-approve',
    '--session',
    path.join(home, '.weacon/tasks/task-one/sessions/pi/sessions/session-one.jsonl'),
  ]);
});
