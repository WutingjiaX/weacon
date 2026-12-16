import assert from 'node:assert/strict';
import test from 'node:test';
import { claudeProcessEnv } from '../dist/actions/tasks.js';

test('disables the Claude print-mode background wait ceiling', () => {
  const previous = process.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS;
  const previousAuth = process.env.WEACON_AUTH;
  const previousLocalUrl = process.env.WEACON_AGENT_LOCAL_URL;
  process.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS = '600000';
  process.env.WEACON_AUTH = 'must-not-leak';
  process.env.WEACON_AGENT_LOCAL_URL = 'http://127.0.0.1:12345';
  try {
    const env = claudeProcessEnv('/tmp/task-claude-home', 'task-current');
    assert.equal(env.CLAUDE_CONFIG_DIR, '/tmp/task-claude-home');
    assert.equal(env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS, '0');
    assert.equal(env.WEACON_AUTH, undefined);
    assert.equal(env.WEACON_AGENT_LOCAL_URL, 'http://127.0.0.1:12345');
    assert.ok(env.WEACON_TASK_CONTEXT_TOKEN);
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS;
    else process.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS = previous;
    if (previousAuth === undefined) delete process.env.WEACON_AUTH;
    else process.env.WEACON_AUTH = previousAuth;
    if (previousLocalUrl === undefined) delete process.env.WEACON_AGENT_LOCAL_URL;
    else process.env.WEACON_AGENT_LOCAL_URL = previousLocalUrl;
  }
});
