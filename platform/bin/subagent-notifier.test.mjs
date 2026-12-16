import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import crypto from 'node:crypto';

function harness(recordPush) {
  const state = { turn: { main_chat_id: 'main', status: 'dispatched' }, child: {
    chat_id: 'child', parent_chat_id: 'main', owner_sso_id: 'owner', task_id: 'task', provider: 'codex', title: '检查代码',
  }, sends: [], records: [] };
  const modules = {
    'node:crypto': crypto,
    '../analytics/bot-links': {
      createTrackedBotLink: (input) => ({ ...input, url: 'https://weacon.test/tracked' }),
      recordBotPushSent: async (input) => { state.records.push(input); await recordPush?.(input); },
    },
    '../auth/users': { getUserBySsoId: async () => ({ email: 'owner@example.com' }) },
    '../lark/users': { resolveOpenIdByEmail: async () => 'owner-open-id' },
    '../lark/messages': { sendCardMessage: async (...args) => { state.sends.push(args); return 'message'; } },
    '../tasks/registry': { getChatById: async () => state.child },
    '../tasks/subagent-turns': { getSubagentTurnByAction: async () => state.turn },
  };
  const source = fs.readFileSync(new URL('../module/bot/subagent-notifier.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, (name) => modules[name] ?? {});
  return { state, notify: exports.notifySubagentResumed };
}

test('confirmed resume targets the child owner with a distinct stable notification key', async () => {
  const { state, notify } = harness();
  await notify('child', 'subagent-resume-round');
  await notify('child', 'subagent-resume-round');
  assert.equal(state.sends[0][0], 'owner-open-id');
  assert.match(state.sends[0][2], /^[0-9a-f]{40}$/);
  assert.equal(state.sends[1][2], state.sends[0][2]);
  assert.match(JSON.stringify(state.sends[0][1]), /子会话已续接/);
  assert.equal(state.records[0].link.chatId, 'child');
  assert.equal(state.records[0].link.cardType, 'subagent_resumed');
});

test('unknown, rejected and unrelated resume rounds do not send', async () => {
  for (const turn of [null, { main_chat_id: 'main', status: 'rejected' }, { main_chat_id: 'other', status: 'dispatched' }]) {
    const { state, notify } = harness();
    state.turn = turn;
    await notify('child', 'action');
    assert.equal(state.sends.length, 0);
  }
});

test('resume delivery errors propagate for durable worker retry', async () => {
  const { state, notify } = harness();
  state.sends.push = () => { throw new Error('temporary delivery failure'); };
  await assert.rejects(notify('child', 'action'), /temporary delivery failure/);
  assert.equal(state.records.length, 0);
});

test('completion includes child turns and resume is tied to started, not result injection', () => {
  const route = fs.readFileSync(new URL('../app/api/callback/route.ts', import.meta.url), 'utf8');
  assert.match(route, /if \(!isTemporaryChat && body.type === 'chat-done' && body.actionId && isChatTurn\)/);
  assert.doesNotMatch(route, /if \(!subagentRun && body.type === 'chat-done'/);
  assert.match(route, /body.type === 'started' && body.actionId\?\.startsWith\('subagent-resume-'\)[\s\S]*?await enqueueSubagentResumeNotification\(chatId, body.actionId\)/);
  assert.doesNotMatch(route, /await notifySubagentResumed/);
  const injection = fs.readFileSync(new URL('../module/tasks/subagent-inject.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(injection, /notifySubagentResumed|sendCardMessage/);
});


test('real message serialization keeps resume and completion UUIDs distinct for production action IDs', async () => {
  const source = fs.readFileSync(new URL('../module/lark/message-request.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const exports = {};
  new Function('exports', code)(exports);
  const { state, notify } = harness();
  const actionId = 'subagent-resume-01234567-0123-0123-0123-0123456789ab';
  await notify('child', actionId);
  const resumed = exports.buildCardMessageRequest('owner', 'open_id', {}, state.sends[0][2]).body.uuid;
  const completed = exports.buildCardMessageRequest('owner', 'open_id', {}, actionId).body.uuid;
  assert.notEqual(resumed, completed);
  assert.equal(resumed.length, 40);
});


test('resume cards emit reply_enabled=false while existing callers retain their default', async () => {
  const events = [];
  const source = fs.readFileSync(new URL('../module/analytics/bot-links.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  const modules = {
    'node:crypto': crypto,
    './events': { recordAnalyticsBestEffort: async (event) => events.push(event) },
  };
  new Function('exports', 'require', code)(exports, (name) => modules[name] ?? {});
  const { state, notify } = harness(exports.recordBotPushSent);
  await notify('child', 'subagent-resume-round');
  assert.equal(events[0].properties.reply_enabled, false);
  assert.equal(events[0].properties.card_type, 'subagent_resumed');
  assert.deepEqual(state.sends[0][1].body.elements.map((element) => element.tag), ['div', 'markdown']);
  const input = { link: { pushId: 'completion', cardType: 'chat_completed', chatId: 'child', taskId: 'task', buttonKey: 'open_chat' }, actorSsoId: 'owner' };
  await exports.recordBotPushSent(input);
  await exports.recordBotPushSent({ ...input, replyEnabled: true });
  assert.equal(events[1].properties.reply_enabled, true);
  assert.equal(events[2].properties.reply_enabled, true);
});
