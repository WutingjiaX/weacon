import { redirectPluginWorker } from './plugin-worker-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startReverseChannel } from '../dist/reverse-channel.js';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const unixOnly = { skip: process.platform === 'win32' };
async function waitFor(condition, description, timeout = 6_000) {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
    await pause(10);
  }
}

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-reverse-search-'));
  const previousFetch = globalThis.fetch;
  const keys = ['HOME', 'PATH', 'CODEX_HOME', 'WEACON_CLAUDE_CONFIG_DIR', 'CLAUDE_CONFIG_DIR', 'TRAE_HOME'];
  const previousEnv = keys.map((key) => [key, process.env[key]]);
  process.env.HOME = home;
  for (const key of keys.slice(2)) delete process.env[key];
  const bin = path.join(home, 'bin');
  const rgCalls = path.join(home, 'rg-calls');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'rg'), `#!/bin/sh\nprintf 'call\\n' >> '${rgCalls}'\n/bin/sleep 0.8\nexit 1\n`, { mode: 0o700 });
  const pluginCalls = path.join(home, 'plugin-calls');
  fs.writeFileSync(path.join(bin, 'weacon-cli'), `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(pluginCalls)}, 'call\\n');
setTimeout(() => console.log(JSON.stringify(['claude-code','codex','traex','pi'].map(provider => ({provider,providerHome:'/tmp/fixture',status:'ready'})))), 800);
`, { mode: 0o700 });
  redirectPluginWorker(t, path.join(bin, 'weacon-cli'));
  process.env.PATH = bin;
  const row = { chatId: 'chat-search-fixture', taskId: 'task-search-fixture', sessionId: 'session-search-fixture', provider: 'pi' };
  const session = path.join(home, '.weacon', 'tasks', row.taskId, 'sessions', 'pi', 'sessions', `${row.sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(session), { recursive: true });
  fs.writeFileSync(session, '{"tool_result":"fixture content"}\n');
  const events = [];
  const streams = [];
  const handles = [];
  const submitted = new Set();
  const failedResults = new Set();
  const inbox = (actionId) => path.join(home, '.weacon', 'action-inbox', `${actionId}.json`);
  let sequence = 0;
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://weacon-search.test', 'fixture must never contact another service');
    if (url.pathname === '/api/agents/action-events') {
      const event = JSON.parse(options.body);
      events.push(event);
      if (event.type === 'result' && failedResults.delete(event.actionId)) throw new Error('simulated result transport failure');
      return Response.json({ ok: true });
    }
    assert.equal(url.pathname, '/api/agents/channel');
    const stream = new ReadableStream({
      start(controller) {
        streams.push(controller);
        options.signal.addEventListener('abort', () => controller.error(new Error('fixture channel stopped')), { once: true });
      },
    });
    return new Response(stream);
  };
  function start() {
    const handle = startReverseChannel('https://weacon-search.test', 'fixture-binding');
    handles.push(handle);
    return handle;
  }
  async function connected(count = 1) {
    await waitFor(() => streams.length >= count, 'isolated SSE connection');
  }
  function action(type, payload, actionId = `action-fixture-${++sequence}`) {
    return { actionId, deliverySeq: sequence, type, payload, expiresAt: new Date(Date.now() + 60_000).toISOString() };
  }
  function send(actions) {
    for (const item of actions) submitted.add(item.actionId);
    streams.at(-1).enqueue(new TextEncoder().encode(actions.map((item) => `event: action\ndata: ${JSON.stringify(item)}\n\n`).join('')));
  }
  const results = () => events.filter((event) => event.type === 'result');
  const calls = () => fs.existsSync(rgCalls) ? fs.readFileSync(rgCalls, 'utf8').trim().split('\n').length : 0;
  t.after(async () => {
    // Let every already delivered action settle before restoring global state.
    try {
      await waitFor(() => [...submitted].every((id) => results().some((event) => event.actionId === id)), 'fixture action cleanup');
      await waitFor(() => !fs.readdirSync(path.dirname(inbox('unused'))).some((name) => {
        if (!name.endsWith('.json')) return false;
        return JSON.parse(fs.readFileSync(path.join(path.dirname(inbox('unused')), name), 'utf8')).state === 'running';
      }), 'background search cleanup');
    } finally {
      for (const handle of handles) handle.stop();
      await pause(20);
      globalThis.fetch = previousFetch;
      for (const [key, value] of previousEnv) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
  return { home, row, events, results, calls, inbox, failedResults, start, connected, action, send,
    pluginCalls: () => fs.existsSync(pluginCalls) ? fs.readFileSync(pluginCalls, 'utf8').trim().split('\n').length : 0 };
}

test('reverse SSE keeps controls responsive, bounds active searches, and deduplicates running searches', unixOnly, async (t) => {
  const f = fixture(t);
  f.start();
  await f.connected();
  const first = f.action('chat-search', { query: 'first', sessions: [f.row] });
  const second = f.action('chat-search', { query: 'second', sessions: [f.row] });
  const third = f.action('chat-search', { query: 'third', sessions: [f.row] });
  const control = f.action('echo', { control: true });
  f.send([first, first, second, third, control]);
  await waitFor(() => f.results().length >= 4, 'search and control results');
  const results = f.results();
  const busy = results.find((event) => event.actionId === third.actionId);
  assert.equal(busy.body.result.partialReason, 'busy');
  assert.equal(busy.body.result.scannedSessions, 0);
  assert.deepEqual(results.find((event) => event.actionId === control.actionId).body.result, { control: true });
  const controlIndex = results.findIndex((event) => event.actionId === control.actionId);
  for (const search of [first, second]) {
    assert.ok(controlIndex < results.findIndex((event) => event.actionId === search.actionId), 'control must complete before either active search');
    assert.equal(results.filter((event) => event.actionId === search.actionId).length, 1, 'running redelivery must not rerun the search');
    assert.equal(fs.existsSync(f.inbox(search.actionId)), false);
  }
  assert.equal(f.calls(), 2, 'only the two admitted unique searches may launch rg');
});

test('background search results survive failed delivery and are flushed after channel restart', unixOnly, async (t) => {
  const f = fixture(t);
  const firstChannel = f.start();
  await f.connected();
  const search = f.action('chat-search', { query: 'missing', sessions: [f.row] });
  f.failedResults.add(search.actionId);
  f.send([search]);
  await waitFor(() => f.results().some((event) => event.actionId === search.actionId), 'failed result attempt');
  await waitFor(() => fs.existsSync(f.inbox(search.actionId)) && JSON.parse(fs.readFileSync(f.inbox(search.actionId), 'utf8')).state === 'completed', 'durable completed search');
  assert.equal(f.calls(), 1);
  firstChannel.stop();
  await pause(20);
  const interrupted = f.action('chat-search', { query: 'interrupted', sessions: [f.row] });
  fs.writeFileSync(f.inbox(interrupted.actionId), JSON.stringify({ action: interrupted, state: 'running', receivedAt: new Date().toISOString() }));
  f.start();
  await f.connected(2);
  await waitFor(() => f.results().filter((event) => event.actionId === search.actionId).length === 2, 'completed result replay');
  const replay = f.results().filter((event) => event.actionId === search.actionId);
  assert.deepEqual(replay[1].body, replay[0].body, 'restart must replay the original result');
  assert.equal(fs.existsSync(f.inbox(search.actionId)), false);
  const recovered = f.results().find((event) => event.actionId === interrupted.actionId);
  assert.equal(recovered.body.ok, false);
  assert.match(recovered.body.error, /interrupted.*restart/);
  assert.equal(fs.existsSync(f.inbox(interrupted.actionId)), false);
  assert.equal(f.calls(), 1, 'recovery must not rerun either native search');
});

test('ordinary reverse SSE actions retain serial execution', unixOnly, async (t) => {
  const f = fixture(t);
  f.start();
  await f.connected();
  const slow = f.action('exec', { cmd: '/bin/sleep 0.1' });
  const next = f.action('echo', { ordinary: true });
  f.send([slow, next]);
  await waitFor(() => f.results().length === 2, 'ordinary action results');
  const finishedSlow = f.events.findIndex((event) => event.actionId === slow.actionId && event.type === 'result');
  const acceptedNext = f.events.findIndex((event) => event.actionId === next.actionId && event.type === 'accepted');
  assert.ok(acceptedNext > finishedSlow, 'ordinary actions must still await the preceding result');
  assert.equal(f.calls(), 0);
});

test('slow plugin checks share a probe without blocking SSE controls or rerunning redelivery', unixOnly, async t => {
  const f = fixture(t);
  f.start();
  await f.connected();
  const first = f.action('plugin-status');
  const second = f.action('plugin-status');
  const control = f.action('echo', { control: 'during-plugin-probe' });
  f.send([first, first, second, control]);
  await waitFor(() => f.results().some(event => event.actionId === control.actionId), 'control during plugin check');
  assert.equal(f.results().some(event => event.actionId === first.actionId), false);
  assert.equal(f.results().some(event => event.actionId === second.actionId), false);
  await waitFor(() => f.results().length === 3, 'shared plugin checks');
  for (const action of [first, second]) {
    const results = f.results().filter(event => event.actionId === action.actionId);
    assert.equal(results.length, 1);
    assert.equal(results[0].body.ok, true);
    assert.equal(results[0].body.result.results.length, 4);
    assert.equal(fs.existsSync(f.inbox(action.actionId)), false);
  }
  assert.equal(f.pluginCalls(), 1, 'concurrent requests share a single native CLI inspection');
});
