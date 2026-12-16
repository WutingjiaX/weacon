import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { ChatMentionValidationError } from '../app/lib/chatMentions.mjs';
import { resolveLinkedChatMention } from '../module/tasks/chat-mention-resolution.mjs';

const main = { chat_id: 'main-chat', task_id: 'other-task', owner_sso_id: 'other-user',
  provider: 'codex', session_id: 'main-session', parent_chat_id: null, title: '主会话' };
const child = (id, provider = 'claude-code') => ({ ...main, chat_id: id, provider, session_id: `${id}-session`, parent_chat_id: main.chat_id });
function fixture({ children = [child('subchat-1'), child('subchat-2', 'pi')], local = false, capability = 1, failure } = {}) {
  const reads = [], downloads = [], probes = [];
  const modules = {
    'node:crypto': { randomUUID },
    'server-only': {}, '../../app/lib/chatMentions.mjs': { ChatMentionValidationError },
    './chat-mention-resolution.mjs': { resolveLinkedChatMention },
    './registry': {
      getChatForViewer: async (_viewer, id) => [main, ...children].find((row) => row.chat_id === id),
      getTaskForChatOwner: async () => ({ task_id: main.task_id, agent_id: local ? 'consumer-agent' : 'remote-agent' }),
    },
    '../rds': { queryWeaconRows: async (sql, args) => { reads.push({ sql, args }); return children; } },
    '../agents/registry': { dispatchAction: async (...args) => { probes.push(args); return { ok: true, body: { ok: true, result: { chatSessionGroups: capability } } }; } },
    './chat-session-transfer': { downloadChatSession: async (input) => {
      downloads.push(input);
      if (failure && input.chatId === failure) throw new Error('transport unavailable');
      return { snapshotAt: '2026-10-28T00:00:00Z' };
    } },
  };
  const source = fs.readFileSync(new URL('../module/tasks/linked-chat-sessions.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const api = {};
  new Function('exports', 'require', code)(api, (name) => { assert.ok(name in modules, name); return modules[name]; });
  const prepare = (extra = {}) => api.prepareLinkedChatMentions({ viewerSsoId: 'unrelated-viewer', sourceChatId: 'consumer-chat',
    sourceTask: { agent_id: 'consumer-agent' }, targetChatIds: [main.chat_id], ...extra });
  return { api, reads, downloads, probes, prepare };
}

test('cross-user linked main includes every child, preserving mixed Providers and parent identities', async () => {
  const f = fixture();
  const [result] = await f.prepare();
  assert.deepEqual(f.downloads.map((row) => [row.chatId, row.provider]), [['main-chat', 'codex'], ['subchat-1', 'claude-code'], ['subchat-2', 'pi']]);
  assert.deepEqual(result.subchats.map((row) => [row.chatId, row.parentChatId, row.snapshotAt]),
    [['subchat-1', main.chat_id, '2026-10-28T00:00:00Z'], ['subchat-2', main.chat_id, '2026-10-28T00:00:00Z']]);
  assert.equal(f.probes.length, 1);
  assert.deepEqual(f.reads[0].args, [main.chat_id, main.task_id, main.owner_sso_id]);
  assert.match(f.reads[0].sql, /parent_chat_id = \? AND task_id = \? AND owner_sso_id = \?/);
});

test('same-DevBox references include local children and need no transfer', async () => {
  const f = fixture({ local: true });
  const [result] = await f.prepare();
  assert.equal(result.source, 'local');
  assert.ok(result.subchats.every((row) => row.source === 'local'));
  assert.deepEqual(f.downloads, []);
});

test('historical children remain available with no dependency on the present Subchat switch', async () => {
  const children = Array.from({ length: 25 }, (_, i) => child(`subchat-${i}`, 'traex'));
  const f = fixture({ children });
  const [result] = await f.prepare();
  assert.equal(result.subchats.length, 25);
  assert.equal(f.downloads.length, 26);
});

test('a child without a session is an explicit index gap, never silently dropped', async () => {
  const f = fixture({ children: [{ ...child('subchat-1'), session_id: null }] });
  const [result] = await f.prepare();
  assert.equal(result.subchats[0].sessionId, null);
  assert.equal(f.downloads.length, 1);
});

test('individual subchat references do not expose their parent or siblings', async () => {
  const f = fixture();
  const [result] = await f.prepare({ targetChatIds: ['subchat-1'] });
  assert.equal(result.subchats, undefined);
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.probes, []);
  assert.deepEqual(f.downloads.map((row) => row.chatId), ['subchat-1']);
});

test('old consumer Agents fail before transfers only when the selected main has children', async () => {
  // Explicitly simulate an old capability result without the new marker.
  const unavailable = fixture({ capability: 0 });
  await assert.rejects(unavailable.prepare(), /升级 weacon-agent/);
  assert.deepEqual(unavailable.downloads, []);
  const plain = fixture({ capability: 0, children: [] });
  assert.equal((await plain.prepare())[0].subchats, undefined);
  assert.deepEqual(plain.probes, []);
});

test('an indirect self-reference fails before all transport work', async () => {
  const f = fixture({ children: [child('consumer-chat')] });
  await assert.rejects(f.prepare(), { code: 'CHAT_SELF_REFERENCE' });
  assert.deepEqual(f.probes, []);
  assert.deepEqual(f.downloads, []);
});

test('duplicates and explicitly selected children share downloads without flattening the groups', async () => {
  const f = fixture();
  const result = await f.prepare({ targetChatIds: [main.chat_id, main.chat_id, 'subchat-1'] });
  assert.equal(result.length, 2);
  assert.deepEqual(f.downloads.map((row) => row.chatId), ['main-chat', 'subchat-1', 'subchat-2']);
});

test('a failed subchat transfer blocks analysis rather than publishing an incomplete group', async () => {
  const f = fixture({ failure: 'subchat-1' });
  await assert.rejects(f.prepare(), /transport unavailable/);
  assert.deepEqual(f.downloads.map((row) => row.chatId), ['main-chat', 'subchat-1']);
});
