import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { HistoryWorkerQueue } from '../dist/actions/session-history-jobs.js';
import { readNativeSessionHistory } from '../dist/actions/session-history-reader.js';
import { appendCodexSubagentHistoryEvent, readTraexSessionHistory } from '../dist/actions/session-history.js';
import { startServer } from '../dist/server.js';

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-history-worker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function pad(file, mib = 65) {
  fs.appendFileSync(file, '\n{"type":"response_item","payload":{"type":"function_call_output","output":"');
  const chunk = 'x'.repeat(1024 * 1024);
  for (let i = 0; i < mib; i++) fs.appendFileSync(file, chunk);
  fs.appendFileSync(file, '"}}\n');
}

test('large history action leaves health and stop responsive during parsing', async (t) => {
  const root = temp(t);
  t.mock.method(os, 'homedir', () => root);
  const task = path.join(root, '.weacon/tasks/worker-test');
  const home = path.join(task, 'sessions/traex');
  const dir = path.join(home, 'cli/sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(task, 'worktree'), { recursive: true });
  const file = path.join(dir, 'rollout-root.jsonl');
  fs.writeFileSync(file, '');
  pad(file, 80);
  fs.appendFileSync(file, JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'done' } }));
  const handle = await startServer(0, { auth: 'unit-test-binding' });
  t.after(() => handle.close());
  const url = `http://127.0.0.1:${handle.port}`;
  await fetch(`${url}/health`).then((r) => r.json());
  let parsing = false;
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (...args) => {
    if (args[0] === file) parsing = true;
    return open(...args);
  });
  const action = (payload) => fetch(`${url}/action`, {
    method: 'POST', headers: { authorization: 'Bearer unit-test-binding', 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'task-chat-send-traex', payload: { taskId: 'worker-test', chatId: 'chat-test', sessionId: 'root', ...payload } }),
  }).then((r) => r.json());
  let completed = false;
  const history = action({ operation: 'history' }).then((result) => { completed = true; return result; });
  try {
    for (let i = 0; i < 200 && !parsing; i++) await delay(5);
    assert.ok(parsing, 'history action reached the reader');
    const [health, stop] = await Promise.all([
      fetch(`${url}/health`).then((r) => r.json()),
      action({ operation: 'command', command: 'stop' }),
    ]);
    assert.equal(health.ok, true);
    assert.equal(stop.ok, true);
    assert.equal(stop.result.command, 'stop');
    assert.equal(completed, false, 'other requests finish before the large parse');
  } finally {
    const result = await history;
    assert.equal(result.ok, true);
    assert.equal(result.result.events.at(-1).payload.event.params.item.text, 'done');
  }
});

test('buffered and worker histories preserve deduplication, malformed lines and images', async (t) => {
  const home = temp(t);
  const dir = path.join(home, 'cli/sessions');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'rollout-root.jsonl');
  const at = '2026-09-18T00:00:00Z';
  const content = [{ type: 'output_text', text: '你好' }, { type: 'input_image', image_url: 'data:image/png;base64,YQ==' }];
  fs.writeFileSync(file, [
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content } }),
    '{broken',
    JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: '你好' } }),
    JSON.stringify({ timestamp: at, type: 'history_mutation', payload: { operation: 'append', items: [{ type: 'message', role: 'assistant', content }] } }),
    JSON.stringify({ timestamp: at, type: 'event_msg', payload: { type: 'agent_message', message: '你好' } }),
  ].join('\n'));
  const expected = readTraexSessionHistory('root', home);
  pad(file);
  const input = { provider: 'traex', sessionId: 'root', home, chatId: 'chat-test' };
  const first = readNativeSessionHistory(input);
  assert.equal(readNativeSessionHistory(input), first, 'same-chat requests share one promise');
  assert.deepEqual(await first, expected);
});

for (const provider of ['claude-code', 'codex']) {
  test(`${provider}: large child history is offloaded even with a small parent`, async (t) => {
    const home = temp(t);
    let child;
    if (provider === 'claude-code') {
      const project = path.join(home, 'projects/p');
      fs.mkdirSync(path.join(project, 'root/subagents'), { recursive: true });
      fs.writeFileSync(path.join(project, 'root.jsonl'), '{}');
      child = path.join(project, 'root/subagents/agent-child.jsonl');
      fs.writeFileSync(child, JSON.stringify({ type: 'assistant', parent_tool_use_id: 'tool-child', message: { content: [{ type: 'text', text: 'child' }] } }));
    } else {
      fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
      fs.mkdirSync(path.join(home, 'weacon-subagents'));
      fs.writeFileSync(path.join(home, 'sessions/rollout-root.jsonl'), '{}');
      fs.writeFileSync(path.join(home, 'weacon-subagents/root.jsonl'), JSON.stringify({ createdAt: '2026-09-18T00:00:00Z', event: {
        method: 'item/completed', params: { threadId: 'root', item: { id: 'spawn', type: 'collabAgentToolCall', tool: 'spawnAgent', receiverThreadIds: ['child'] } },
      } }));
      child = path.join(home, 'sessions/rollout-child.jsonl');
      fs.writeFileSync(child, JSON.stringify({ timestamp: '2026-09-18T00:00:01Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'child' }] } }));
    }
    // Cross the former per-file and cumulative child byte caps.
    pad(child, 201);
    let reads = 0;
    const read = fs.readSync;
    t.mock.method(fs, 'readSync', (...args) => { reads++; return read(...args); });
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    try {
      const result = await readNativeSessionHistory({ provider, sessionId: 'root', home, chatId: 'chat-test' });
      assert.ok(JSON.stringify(result.events).includes('child'));
      assert.ok(ticks > 0);
      assert.ok(reads < 10, 'main thread reads only the small parent/sidecar');
    } finally { clearInterval(timer); }
  });
}

const workerUrl = (source) => new URL(`data:text/javascript,${encodeURIComponent(source)}`);
const input = { provider: 'traex', sessionId: 'root', home: '/unused', chatId: 'chat-test' };

test('worker queue coalesces duplicates and bounds concurrent admission', async () => {
  const queue = new HistoryWorkerQueue(workerUrl(`
    import { parentPort } from 'node:worker_threads';
    setTimeout(() => parentPort.postMessage({result:{events:[]}}), 100);
  `), 2000, 0);
  const first = queue.run('same', input);
  assert.equal(queue.run('same', input), first);
  await assert.rejects(queue.run('other', input), /busy/);
  await first;
  assert.deepEqual(await queue.run('next', input), { events: [] });
});

test('timeout terminates workers and releases the slot for the next request', async () => {
  const queue = new HistoryWorkerQueue(workerUrl(`
    import { parentPort, workerData } from 'node:worker_threads';
    if (workerData.sessionId === 'hang') { while (true) {} }
    else parentPort.postMessage({result:{events:[]}});
  `), 1000);
  await assert.rejects(queue.run('hang', { ...input, sessionId: 'hang' }), /timed out/);
  assert.deepEqual(await queue.run('ok', input), { events: [] });
});

test('worker failures and exits without results reject instead of hanging', async () => {
  for (const code of ['throw new Error("parse failed")', 'process.exit(0)']) {
    const queue = new HistoryWorkerQueue(workerUrl(code), 2000);
    await assert.rejects(queue.run('fail', input), /parse failed|exited without a result/);
  }
});

for (const provider of ['codex', 'traex', 'claude-code']) {
  test(`${provider}: history over 200 MiB returns both first and last messages`, async (t) => {
    const home = temp(t);
    const dir = path.join(home, provider === 'traex' ? 'cli/sessions' : provider === 'codex' ? 'sessions' : 'projects/p');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, provider === 'claude-code' ? 'root.jsonl' : 'rollout-root.jsonl');
    const message = (text) => provider === 'claude-code'
      ? { type: 'assistant', message: { content: [{ type: 'text', text }] } }
      : { type: 'event_msg', payload: { type: 'agent_message', message: text } };
    fs.writeFileSync(file, JSON.stringify(message('first-message')) + '\n');
    // Many bounded lines exercise the whole file without an artificial giant string.
    const padding = JSON.stringify({ type: 'ignored', padding: 'x'.repeat(1024 * 1024) }) + '\n';
    for (let i = 0; i < 201; i++) fs.appendFileSync(file, padding);
    fs.appendFileSync(file, JSON.stringify(message('last-message')) + '\n');
    const result = await readNativeSessionHistory({ provider, sessionId: 'root', home, chatId: 'chat-test' });
    assert.equal(result.events.length, 2);
    assert.match(JSON.stringify(result.events[0]), /first-message/);
    assert.match(JSON.stringify(result.events[1]), /last-message/);
  });
}

test('Codex sidecars above 200 MiB keep accepting and replaying events', async (t) => {
  const home = temp(t);
  fs.mkdirSync(path.join(home, 'sessions'));
  fs.mkdirSync(path.join(home, 'weacon-subagents'));
  fs.writeFileSync(path.join(home, 'sessions/rollout-root.jsonl'), '{}');
  const sidecar = path.join(home, 'weacon-subagents/root.jsonl');
  const padding = JSON.stringify({ padding: 'x'.repeat(1024 * 1024) }) + '\n';
  for (let i = 0; i < 201; i++) fs.appendFileSync(sidecar, padding);
  appendCodexSubagentHistoryEvent('root', home, {
    method: 'item/completed', params: { threadId: 'child', item: { id: 'last', type: 'agentMessage', text: 'sidecar-tail' } },
  });
  const result = await readNativeSessionHistory({ provider: 'codex', sessionId: 'root', home, chatId: 'chat-test' });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].payload.event.params.item.text, 'sidecar-tail');
});
