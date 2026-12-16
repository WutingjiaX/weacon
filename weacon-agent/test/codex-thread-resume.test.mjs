import assert from 'node:assert/strict';
import test from 'node:test';
import { resumeCodexThread } from '../dist/actions/tasks.js';

test('resumes a persisted Codex thread before a thread-level command', async () => {
  const calls = [];
  const appServer = {
    async request(method, params) {
      calls.push({ method, params });
      return { model: 'codex-test' };
    },
    setThreadFullAccess(threadId, fullAccess) {
      calls.push({ method: 'setThreadFullAccess', params: { threadId, fullAccess } });
    },
  };

  const result = await resumeCodexThread(appServer, 'thread-persisted', '/tmp/worktree', true);

  assert.deepEqual(result, { model: 'codex-test' });
  assert.deepEqual(calls, [
    {
      method: 'thread/resume',
      params: {
        threadId: 'thread-persisted',
        cwd: '/tmp/worktree',
        approvalPolicy: 'never',
        sandbox: 'danger-full-access',
        excludeTurns: true,
      },
    },
    {
      method: 'setThreadFullAccess',
      params: { threadId: 'thread-persisted', fullAccess: true },
    },
  ]);
});
