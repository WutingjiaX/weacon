import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { trackCodexChildren } from '../dist/codex-subagents.js';
import { appendCodexSubagentHistoryEvent, cloneCodexSubagentHistory, readCodexChildThreadIds, readCodexSessionHistory } from '../dist/actions/session-history.js';
import { streamCodexAppServerRun } from '../dist/actions/tasks.js';

const spawn = (parent, child, modern = true) => ({ method: 'item/completed', params: { threadId: parent, item: modern
  ? { id: `spawn-${child}`, type: 'collabAgentToolCall', tool: 'spawnAgent', receiverThreadIds: [child] }
  : { id: `spawn-${child}`, type: 'collabToolCall', tool: 'spawn_agent', newThreadId: child } } });

test('descendant registration supports both protocols and rejects unrelated threads', () => {
  const children = new Set();
  assert.equal(trackCodexChildren('root', children, spawn('other', 'foreign')), false);
  trackCodexChildren('root', children, spawn('root', 'child'));
  trackCodexChildren('root', children, spawn('child', 'nested', false));
  assert.deepEqual([...children], ['child', 'nested']);
});

test('resumed stream captures child output and history fills gaps without inherited or unrelated messages', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-subagents-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  appendCodexSubagentHistoryEvent('root', home, spawn('root', 'child'));
  assert.deepEqual([...readCodexChildThreadIds('root', home)], ['child']);
  let emit;
  const server = { subscribe(fn) { emit = fn; return () => {}; }, activeTurnId() {} };
  await streamCodexAppServerRun({ taskId: 'task', chatId: 'chat', type: 'task-chat-send-codex',
    sessionId: 'root', codexHome: home, cwd: home, operation: 'turn', appServer: server, startedPayload: {},
    start: async () => {
      for (const threadId of ['child', 'foreign']) emit({ method: 'item/completed', params: { threadId, item: { id: 'a', type: 'agentMessage', text: `${threadId} live` } } });
      emit({ method: 'item/completed', params: { threadId: 'root', item: { id: 'wait', type: 'collabAgentToolCall', tool: 'wait', receiverThreadIds: ['child'], agentsStates: { child: { status: 'completed', message: 'recovered' } } } } });
      emit({ method: 'turn/completed', params: { threadId: 'root', turn: { status: 'completed' } } });
    },
  });
  const dir = path.join(home, 'sessions'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'rollout-root.jsonl'), JSON.stringify({ type: 'session_meta', payload: { id: 'root' } }));
  const message = (text, timestamp) => ({ type: 'response_item', timestamp, payload: { id: text === 'child live' ? 'a' : text, type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } });
  const now = new Date(Date.now() + 1000).toISOString();
  fs.writeFileSync(path.join(dir, 'rollout-child.jsonl'), [message('inherited', '2000-01-01T00:00:00Z'), message('child live', now), message('recovered', now)].map(JSON.stringify).join('\n'));
  const history = readCodexSessionHistory('root', home);
  const texts = history.events.flatMap((e) => e.payload.event?.params?.item?.text ?? []);
  assert.deepEqual(texts, ['child live', 'recovered']);
  assert.equal(history.events.find((e) => e.payload.event?.params?.item?.id === 'wait').payload.event.params.item.agentsStates.child.status, 'completed');
});

test('fork inherits a snapshot, not original descendants or their future history', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-fork-isolation-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  appendCodexSubagentHistoryEvent('root', home, spawn('root', 'child'));
  cloneCodexSubagentHistory('root', 'fork', home);
  assert.deepEqual([...readCodexChildThreadIds('fork', home)], []);
  appendCodexSubagentHistoryEvent('fork', home, spawn('fork', 'own-child'));
  assert.deepEqual([...readCodexChildThreadIds('fork', home)], ['own-child']);
  const sessions = path.join(home, 'sessions'); fs.mkdirSync(sessions);
  fs.writeFileSync(path.join(sessions, 'rollout-fork.jsonl'), JSON.stringify({ type: 'session_meta', payload: { id: 'fork' } }));
  fs.writeFileSync(path.join(sessions, 'rollout-child.jsonl'), JSON.stringify({ timestamp: new Date(Date.now() + 1000).toISOString(), type: 'response_item', payload: { id: 'future', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'original future output' }] } }));
  assert.equal(JSON.stringify(readCodexSessionHistory('fork', home)).includes('original future output'), false);
});

test('history merges native times, deduplicates turn events and preserves equal-text distinct items', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-history-order-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, 'sessions')); fs.mkdirSync(path.join(home, 'weacon-subagents'));
  const at = (n) => `2026-09-17T01:00:0${n}.000Z`;
  fs.writeFileSync(path.join(home, 'weacon-subagents/root.jsonl'), [
    { createdAt: at(0), event: spawn('root', 'child') },
    { createdAt: at(3), event: { method: 'turn/completed', params: { threadId: 'child', turn: { id: 'turn', status: 'completed' } } } },
  ].map(JSON.stringify).join('\n'));
  fs.writeFileSync(path.join(home, 'sessions/rollout-root.jsonl'), JSON.stringify({ type: 'session_meta', payload: { id: 'root' } }));
  const rows = [
    { type: 'event_msg', timestamp: at(1), payload: { type: 'task_started', turn_id: 'turn' } },
    ...['first', 'second'].map((id) => ({ type: 'response_item', timestamp: at(2), payload: { id, type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'same answer' }] } })),
    { type: 'event_msg', timestamp: at(3), payload: { type: 'task_complete', turn_id: 'turn' } },
  ];
  fs.writeFileSync(path.join(home, 'sessions/rollout-child.jsonl'), rows.map(JSON.stringify).join('\n'));
  const events = readCodexSessionHistory('root', home).events;
  assert.deepEqual(events.map((row) => row.payload.seq), [0, 1, 2, 3, 4]);
  assert.equal(events.at(-1).payload.event.method, 'turn/completed');
  assert.equal(events.filter((row) => row.payload.event.params.item?.text === 'same answer').length, 2);
});
