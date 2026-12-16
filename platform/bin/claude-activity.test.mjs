import assert from 'node:assert/strict';
import test from 'node:test';
import {
  describeClaudeActivity,
  failRunningClaudeActivities,
  finishClaudeActivity,
} from '../app/lib/claudeActivity.mjs';
import {
  codexViewImageResourcePath,
  mergeToolResourcePath,
  viewImageResourcePath,
} from '../app/lib/toolResource.mjs';

test('classifies Claude Skill and subagent tool calls', () => {
  assert.deepEqual(
    describeClaudeActivity('Skill', { skill: 'commit-and-push', args: '--verify' }),
    {
      category: 'skill',
      title: 'commit-and-push',
      summary: '--verify',
      detail: '参数\n--verify',
    },
  );
  assert.deepEqual(
    describeClaudeActivity('Task', {
      description: 'Review API',
      subagent_type: 'Explore',
      model: 'haiku',
      prompt: 'Inspect the handlers',
    }),
    {
      category: 'subagent',
      title: 'Review API',
      summary: 'Explore · haiku',
      detail: 'Inspect the handlers',
    },
  );
});

test('recognizes view image tools and keeps only the weacon-home relative path', () => {
  assert.deepEqual(
    describeClaudeActivity('view_image', {
      path: '/workspace/home/user/.weacon/tasks/task-1/worktree/repo/screenshot.png',
      detail: 'original',
    }),
    {
      category: 'tool',
      title: 'view_image',
      summary: 'screenshot.png',
      detail: '{\n  "path": "/workspace/home/user/.weacon/tasks/task-1/worktree/repo/screenshot.png",\n  "detail": "original"\n}',
      resourcePath: 'tasks/task-1/worktree/repo/screenshot.png',
    },
  );
  assert.equal(describeClaudeActivity('viewImage', { path: '/tmp/private.png' }).resourcePath, undefined);
  assert.equal(describeClaudeActivity('View-Image', { path: '/home/user/.weacon/tasks/../secret.png' }).resourcePath, undefined);
  assert.equal(
    viewImageResourcePath('view_image', '{"path":"/home/user/.weacon/tasks/task-1/worktree/repo/codex.png","detail":"original"}'),
    'tasks/task-1/worktree/repo/codex.png',
  );
  assert.equal(viewImageResourcePath('exec', '{"path":"/home/user/.weacon/tasks/task-1/image.png"}'), undefined);
});

test('reads Codex view image arguments and preserves the path across lifecycle events', () => {
  const startedPath = codexViewImageResourcePath({
    name: 'view_image',
    arguments: '{"path":"/home/user/.weacon/tasks/task-1/worktree/repo/codex.png"}',
  });
  assert.equal(startedPath, '/home/user/.weacon/tasks/task-1/worktree/repo/codex.png');
  assert.equal(mergeToolResourcePath(startedPath, undefined), startedPath);
  assert.equal(
    mergeToolResourcePath(startedPath, '/home/user/.weacon/tasks/task-1/worktree/repo/completed.png'),
    '/home/user/.weacon/tasks/task-1/worktree/repo/completed.png',
  );
});

test('reads Codex native view image paths outside weacon-home without inspecting exec source', () => {
  assert.equal(
    codexViewImageResourcePath({
      type: 'ImageView',
      path: 'file:///tmp/rendered%20preview.png',
    }),
    '/tmp/rendered preview.png',
  );
  assert.equal(
    codexViewImageResourcePath({
      name: 'view_image',
      arguments: '{"path":"/var/tmp/direct.png","detail":"original"}',
    }),
    '/var/tmp/direct.png',
  );
  assert.equal(codexViewImageResourcePath({
    name: 'exec',
    input: 'const example = \'tools.view_image({"path":"/tmp/not-executed.png"})\';',
  }), undefined);
});

test('merges Claude tool results into their activity status', () => {
  const running = { kind: 'activity', actionId: 'action-1', status: 'running', title: 'Review API' };
  assert.deepEqual(
    finishClaudeActivity(running, [{ type: 'text', text: 'done' }], false),
    { ...running, result: 'done', status: 'success' },
  );
  assert.deepEqual(
    finishClaudeActivity(running, 'API unavailable', true),
    { ...running, result: 'API unavailable', status: 'error' },
  );
});

test('failed turns stop only running activities from the same action', () => {
  const messages = [
    { kind: 'activity', actionId: 'failed-turn', status: 'running', title: 'Subagent' },
    { kind: 'activity', actionId: 'other-turn', status: 'running', title: 'Skill' },
    { kind: 'activity', actionId: 'failed-turn', status: 'success', title: 'Read' },
  ];
  const next = failRunningClaudeActivities(messages, 'failed-turn', '2026-07-27T00:00:00Z');
  assert.equal(next[0].status, 'error');
  assert.match(next[0].result, /未收到工具执行结果/);
  assert.equal(next[1].status, 'running');
  assert.equal(next[2].status, 'success');
});

test('recognizes the scoped resume MCP tool as a child conversation activity', () => {
  assert.deepEqual(describeClaudeActivity('mcp__weacon-subagent__resume_subagent', { subagentId: 'child-chat', prompt: 'follow up' }), {
    category: 'subagent', title: '续聊后台 Subagent', summary: 'child-chat', detail: 'follow up',
  });
});
