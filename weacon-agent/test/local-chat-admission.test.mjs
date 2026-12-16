import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { hasNativeUserQuery } from '../dist/local-chats/admission.js';
import { registerLocator } from '../dist/local-chats/locator.js';
import { atomicJson, configureHome, fingerprint, homeKey, localChatsRoot, readLocator, saveLocator } from '../dist/local-chats/store.js';
import { wakeLocalChats } from '../dist/local-chats/runtime.js';

const line = (row) => JSON.stringify(row) + '\n';
const user = (provider, text = '首条真实提问') => provider === 'claude-code'
  ? { type: 'user', message: { content: text } }
  : provider === 'traex' ? { type: 'history_mutation', payload: { operation: 'append',
    items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }],
    item_metadata: [{ item_index: 0, user_input_order: 0 }] } }
    : { type: 'event_msg', payload: { type: 'item_completed', item: {
      type: 'UserMessage', id: randomUUID(), content: [{ type: 'text', text }],
    } } };

async function fixture(t, provider = 'codex') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-admission-'));
  const previous = { HOME: process.env.HOME, WEACON_URL: process.env.WEACON_URL, WEACON_AUTH: process.env.WEACON_AUTH };
  process.env.HOME = home; process.env.WEACON_AUTH = 'admission-test-binding';
  const requests = [];
  const server = http.createServer(async (req, res) => {
    if (req.url.includes('/status?')) { res.end(JSON.stringify({ ok: true })); return; }
    let raw = ''; for await (const bytes of req) raw += bytes;
    requests.push(JSON.parse(raw));
    res.end(JSON.stringify({ ok: true, chatId: 'chat', taskId: 'task', folderId: 'folder' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.WEACON_URL = `http://127.0.0.1:${server.address().port}`;
  const providerHome = path.join(home, provider);
  const sessionId = randomUUID();
  const file = provider === 'claude-code' ? path.join(providerHome, 'projects', 'project', `${sessionId}.jsonl`)
    : path.join(providerHome, ...(provider === 'traex' ? ['cli'] : []), 'sessions', `rollout-${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, line(provider === 'claude-code'
    ? { type: 'system', sessionId, cwd: home }
    : { type: 'session_meta', payload: { id: sessionId, cwd: home, source: 'cli' } }));
  configureHome(provider, providerHome, true);
  const record = { eventId: randomUUID(), provider, providerHome, providerHomeKey: homeKey(provider, providerHome),
    bindingFingerprint: fingerprint(), sessionId, cwd: home, event: 'SessionStart', observedAt: new Date().toISOString() };
  const enqueue = (event = 'SessionStart') => {
    const next = { ...record, event, eventId: randomUUID() };
    atomicJson(path.join(localChatsRoot(), 'queue', `${Date.now()}-${next.eventId}.json`), next);
  };
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { home, file, record, requests, enqueue, locator: () => registerLocator(record) };
}

for (const provider of ['claude-code', 'codex', 'traex']) {
  test(`${provider}: empty startup and early prompt Hooks stay local until a complete query is written`, async (t) => {
    const f = await fixture(t, provider);
    f.enqueue(); await wakeLocalChats(); await wakeLocalChats();
    assert.equal(f.requests.length, 0, 'startup must never call the DB registration API');
    assert.equal(f.locator().chatId, undefined);
    assert.equal(fs.readdirSync(path.join(localChatsRoot(), 'queue')).length, 0, 'empty sessions do not clog retries');
    const noise = provider === 'claude-code' ? [
      { type: 'user', isMeta: true, message: { content: 'bootstrap' } },
      { type: 'user', message: { content: [{ type: 'tool_result', content: 'tool output' }] } },
      { type: 'user', message: { content: '<system-reminder>context</system-reminder>' } },
    ] : provider === 'codex' ? [
      user(provider, '# AGENTS.md instructions for /repo\n<INSTRUCTIONS>bootstrap</INSTRUCTIONS>'),
      { type: 'event_msg', payload: { type: 'task_started' } },
      { type: 'event_msg', payload: { type: 'agent_message', message: 'assistant only' } },
    ] : [user(provider, ''), { type: 'response_item', payload: { type: 'message', role: 'assistant', content: 'assistant only' } }];
    fs.appendFileSync(f.file, noise.map(line).join(''));
    f.enqueue('UserPromptSubmit'); await wakeLocalChats();
    assert.equal(f.requests.length, 0, 'a Hook without a persisted user query is not admission');
    const query = line(user(provider));
    fs.appendFileSync(f.file, query.slice(0, -2)); await wakeLocalChats();
    assert.equal(f.requests.length, 0, 'partially written user records are not admitted');
    fs.appendFileSync(f.file, query.slice(-2));
    const restarted = await import(`../dist/local-chats/runtime.js?admission=${randomUUID()}`);
    await restarted.wakeLocalChats();
    assert.equal(f.requests.length, 1, 'a late native write is recovered after restart without another Hook');
    assert.equal(f.requests[0].firstQuery, '首条真实提问');
    assert.equal(f.requests[0].sequence, 1);
    assert.equal(readLocator(f.requests[0].locatorId).chatId, 'chat');
    f.enqueue('Stop'); await restarted.wakeLocalChats();
    assert.equal(f.requests.at(-1).sequence, 2);
  });
}

test('pre-upgrade prepared empty sessions cannot bypass admission, even with a claimed first query', async (t) => {
  const f = await fixture(t);
  const locator = f.locator();
  atomicJson(path.join(localChatsRoot(), 'queue', `${Date.now()}-${f.record.eventId}.json`), {
    record: f.record, locatorId: locator.locatorId, payload: { eventId: f.record.eventId, firstQuery: 'not native evidence' },
  });
  await wakeLocalChats();
  assert.equal(f.requests.length, 0);
  fs.appendFileSync(f.file, line(user('codex'))); await wakeLocalChats();
  assert.equal(f.requests.length, 1);
  assert.notEqual(f.requests[0].eventId, f.record.eventId);
});

test('existing registered sessions retain lifecycle updates without requiring their first query again', async (t) => {
  const f = await fixture(t);
  const locator = f.locator(); Object.assign(locator, { chatId: 'chat', taskId: 'task', folderId: 'folder' }); saveLocator(locator);
  f.enqueue('Stop'); await wakeLocalChats();
  assert.ok(f.requests.some((request) => request.eventType === 'stop'));
});

test('query admission streams beyond the title prefix limit', async (t) => {
  const f = await fixture(t);
  fs.appendFileSync(f.file, line({ type: 'turn_context', payload: { context: 'x'.repeat(3 * 1024 * 1024) } }));
  f.enqueue(); await wakeLocalChats();
  assert.equal(f.requests.length, 0);
  fs.appendFileSync(f.file, line(user('codex'))); await wakeLocalChats();
  assert.equal(f.requests.length, 1);
});

for (const provider of ['claude-code', 'codex', 'traex']) test(`${provider}: image-only input is a conversation`, async (t) => {
  const f = await fixture(t, provider);
  const row = user(provider, '');
  const content = [{ type: provider === 'claude-code' ? 'image' : 'input_image', source: { type: 'base64', data: 'AA==' } }];
  if (provider === 'claude-code') row.message.content = content;
  else if (provider === 'codex') row.payload.item.content = content;
  else row.payload.items[0].content = content;
  fs.appendFileSync(f.file, line(row));
  assert.equal(await hasNativeUserQuery(f.locator()), true);
  f.enqueue(); await wakeLocalChats();
  assert.equal(f.requests.length, 1);
});
