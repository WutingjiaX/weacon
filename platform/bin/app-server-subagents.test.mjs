import assert from 'node:assert/strict';
import test from 'node:test';
import { selectCodexSubagents, selectTraexSubagents } from '../app/lib/appServerSubagents.mjs';

test('modern Codex spawn and multi-agent wait restore results without child notifications', () => {
  const agents = selectCodexSubagents([
    activity('a', 'spawnAgent', { receiverThreadIds: ['child-a'] }),
    activity('b', 'spawnAgent', { receiverThreadIds: ['child-b'] }),
    activity('wait', 'wait', { receiverThreadIds: ['child-a', 'child-b'], agentsStates: {
      'child-a': { status: 'completed', message: 'answer' },
      'child-b': { status: 'errored', message: 'failure' },
    } }),
  ], true);
  assert.deepEqual(agents.map((a) => a.status), ['completed', 'failed']);
  assert.equal(agents[0].activities[0].text, 'answer');
});

test('parent completion does not imply child completion and final results are deduplicated', () => {
  const spawn = activity('a', 'spawnAgent', { receiverThreadIds: ['child'] });
  assert.equal(selectCodexSubagents([spawn], false)[0].status, 'running');
  const [agent] = selectCodexSubagents([spawn,
    { key: 'answer', kind: 'assistant', threadId: 'child', text: 'done' },
    activity('wait', 'wait', { agentsStates: { child: { status: 'completed', message: 'done' } } }),
  ], true);
  assert.equal(agent.activities.length, 1);
});

function activity(key, tool, source = {}) {
  return {
    key,
    kind: 'activity',
    category: 'subagent',
    status: 'success',
    sourceItem: { type: 'collab_tool_call', tool, ...source },
  };
}

test('Codex keeps a completed spawn call running until its child thread completes', () => {
  const messages = [
    activity('spawn-1', 'spawn_agent', { prompt: 'inspect auth', newThreadId: 'child-1' }),
    { key: 'child-tool', kind: 'activity', category: 'command', threadId: 'child-1', title: 'npm test', detail: 'ok' },
    { key: 'child-answer', kind: 'assistant', threadId: 'child-1', text: 'Auth is valid.' },
  ];
  const [running] = selectCodexSubagents(messages, true);
  assert.equal(running.status, 'running');
  assert.deepEqual(running.activities.map((item) => item.kind), ['tool', 'message']);

  const [completed] = selectCodexSubagents([
    ...messages,
    { key: 'child-done', kind: 'thread-status', threadId: 'child-1', status: 'completed' },
  ], true);
  assert.equal(completed.status, 'completed');
});

test('Codex status calls update an existing child without creating duplicate cards', () => {
  const subagents = selectCodexSubagents([
    activity('spawn-1', 'spawn_agent', { newThreadId: 'child-1' }),
    activity('wait-1', 'wait', { receiverThreadId: 'child-1', agentStatus: { status: 'failed' } }),
  ], true);
  assert.equal(subagents.length, 1);
  assert.equal(subagents[0].status, 'failed');
});

test('Codex uses a safe task label and never exposes encrypted spawn arguments as the result', () => {
  const [subagent] = selectCodexSubagents([
    activity('spawn-1', 'spawn_agent', {
      input: JSON.stringify({ task_name: 'data_rpc', message: 'gAAAAABencrypted' }),
      newThreadId: 'child-1',
      detail: 'must not be rendered',
    }),
    { key: 'child-done', kind: 'thread-status', threadId: 'child-1', status: 'completed' },
  ], true);
  assert.equal(subagent.name, 'data_rpc');
  assert.equal(subagent.detail, undefined);
});

test('TraeX ignores collaboration controls that do not create an agent', () => {
  const subagents = selectTraexSubagents([
    activity('send-1', 'send_message', { agentId: 'agent-1' }),
    activity('wait-1', 'wait_agent', { agentId: 'agent-1' }),
    activity('list-1', 'list_agents'),
  ], true);
  assert.deepEqual(subagents, []);
});

test('TraeX recognizes only its explicit spawn aliases', () => {
  const spawn = activity('spawn-1', 'delegate_task', { description: 'review UI', agentId: 'agent-1' });
  spawn.detail = 'safe provider detail';
  const subagents = selectTraexSubagents([spawn], true);
  assert.equal(subagents.length, 1);
  assert.equal(subagents[0].name, 'review UI');
  assert.equal(subagents[0].status, 'running');
  assert.equal(subagents[0].detail, 'safe provider detail');
});

test('Codex-only state and receiver fields do not change TraeX behavior', () => {
  const spawn = activity('spawn', 'spawn_agent', { agentId: 'traex-child', receiverThreadIds: ['codex-child'],
    agentsStates: { 'traex-child': { status: 'errored', message: 'Codex-only result' } } });
  const [running] = selectTraexSubagents([spawn], true);
  assert.equal(running.threadId, 'traex-child');
  assert.equal(running.status, 'running');
  assert.deepEqual(running.activities, []);
  assert.equal(selectTraexSubagents([spawn], false)[0].status, 'completed');
});
