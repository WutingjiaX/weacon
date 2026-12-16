import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as accepted from '../app/lib/acceptedUserMessages.mjs';
import * as history from '../app/lib/appServerHistory.mjs';
import * as roles from '../app/lib/appServerMessageRole.mjs';
import * as groups from '../app/lib/appServerUserMessages.mjs';
import * as claudeActivity from '../app/lib/claudeActivity.mjs';
import * as claudeProtocol from '../app/lib/claudeProtocolMessage.mjs';
import * as pending from '../app/lib/pendingUserMessages.mjs';

function load(path, dependencies = {}, exportName) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const code = ts.transpileModule(exportName ? `${source}\nexport { ${exportName} };` : source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, (name) => dependencies[name] ?? {});
  return exports;
}

const turnNotice = load('../app/lib/chatTurnNotice.ts', { './appServerHistory.mjs': history });
const dependencies = {
  antd: { Typography: {} },
  './lib/acceptedUserMessages.mjs': accepted,
  './lib/appServerHistory.mjs': history,
  './lib/appServerMessageRole.mjs': roles,
  './lib/appServerUserMessages.mjs': groups,
  './lib/chatTurnNotice': turnNotice,
  './lib/claudeActivity.mjs': claudeActivity,
  './lib/claudeProtocolMessage.mjs': claudeProtocol,
  './lib/pendingUserMessages.mjs': pending,
  './chat-compaction-state': load('../app/chat-compaction-state.ts'),
  './components/ChatInlineImages': { extractChatInlineImages: () => [] },
};
const { reduceEvents: reduceClaude } = load('../app/tasks-claude-chat-panel.tsx', dependencies, 'reduceEvents');
const { reduceAppServerEvents } = load('../app/tasks-app-server-chat-panel.tsx', dependencies, 'reduceAppServerEvents');
const reduceAppServer = (events) => reduceAppServerEvents(events, 'Codex');

function row(receivedOrder, actionId, stage, payload) {
  return { receivedOrder, actionId, stage, payload: { seq: receivedOrder, ...payload } };
}

test('Pi shows each failed attempt once per prompt across live updates and native history', () => {
  const error = '403 Access denied for model';
  const native = [], callbacks = [];
  for (let i = 0; i < 3; i++) {
    const action_id = 'pi-' + i;
    native.push(
      { type: 'started', action_id: 'native-pi:session', payload: { seq: i * 2, text: 'hello', native: true } },
      { type: 'chat-failed', action_id, payload: { seq: i * 2 + 1, error, native: true } },
    );
    callbacks.push({ type: 'chat-failed', action_id, payload: { error, protocol: 'pi-rpc-v1' } });
  }
  const reduce = () => reduceAppServerEvents(history.mergeNativeHistoryFailures(native, callbacks)
    .map((event, i) => row(i, event.action_id, event.type, event.payload)), 'Pi');
  const timeline = reduce();
  assert.deepEqual(timeline.map(item => item.kind), ['user', 'error', 'user', 'error', 'user', 'error']);
  assert.equal(new Set(timeline.map(item => item.key)).size, 6);
  assert.equal(timeline[1].text, error);
  callbacks[2].payload.interrupted = true;
  assert.equal(reduce().at(-1).kind, 'interrupted');
  const live = reduceAppServerEvents([row(0, 'pi-0', 'chat-failed', { error })], 'Pi');
  assert.equal(live[0].text, timeline[1].text);
  assert.equal(live[0].key, timeline[1].key);
});

test('Pi HTTP errors surface readable text and retain the original details', () => {
  const denied = '403 Access denied for model';
  const wrapped = '403 {"error":{"message":"Access denied for model","type":"api_error"},"type":"error"}';
  const notice = turnNotice.piModelErrorNotice(wrapped);
  assert.equal(notice.summary, denied);
  assert.match(notice.hint, /账号/);
  assert.equal(turnNotice.chatNoticeDetail(notice.summary, wrapped), wrapped);
  assert.equal(turnNotice.piModelErrorNotice(denied).summary, denied);
  assert.equal(turnNotice.piModelErrorNotice('403: {"message":"Access denied for model"}').summary, denied);
  assert.equal(turnNotice.piModelErrorNotice('429 Too Many Requests').title, '模型请求受限');
  assert.equal(turnNotice.piModelErrorNotice('HTTP 500 Internal Server Error').title, '模型服务异常');
  assert.equal(turnNotice.piModelErrorNotice('403: {"message":').summary, '403: {"message":');
  assert.equal(turnNotice.piModelErrorNotice('pi exited with code 1'), undefined);
});

for (const [name, reduce] of [['Claude', reduceClaude], ['App Server', reduceAppServer]]) {
  test(`${name} shows a stopped turn in context and keeps other failures distinct`, () => {
    const messages = reduce([
      row(0, 'first', 'started', { text: '先处理第一项' }),
      row(1, 'first', 'chat-failed', { interrupted: true, error: '当前对话已终止' }),
      row(2, 'second', 'started', { text: '再处理第二项' }),
      row(3, 'second', 'chat-failed', { interrupted: true, orphaned: true, error: 'Agent 已重启' }),
      row(4, 'third', 'chat-failed', { error: '本次对话被内容安全策略终止。' }),
      row(5, 'fourth', 'chat-failed', { error: '用户已终止' }),
    ]);
    assert.deepEqual(messages.map(({ kind, text }) => [kind, text]), [
      ['user', '先处理第一项'], ['interrupted', '本轮已停止'], ['user', '再处理第二项'],
      ['error', 'Agent 已重启'], ['error', '本次对话被内容安全策略终止。'], ['interrupted', '本轮已停止'],
    ]);
  });

  test(`${name} keeps stderr visible as a diagnostic`, () => {
    const [message] = reduce([row(0, 'request', 'progress', { stream: 'stderr', text: 'diagnostic output' })]);
    assert.equal(message.kind, 'diagnostic');
    assert.equal(message.text, 'diagnostic output');
  });
}

test('App Server warnings remain separate from assistant messages', () => {
  const messages = reduceAppServer([
    row(0, 'request', 'progress', { event: { method: 'configWarning', params: { summary: '配置已过时' } } }),
    row(1, 'request', 'progress', { event: { type: 'raw', text: '原生输出' } }),
  ]);
  assert.deepEqual(messages.map(({ kind, text }) => [kind, text]), [['warning', '配置已过时'], ['assistant', '原生输出']]);
});

for (const [name, reduce, failure] of [
  ['Claude', reduceClaude, { type: 'result', is_error: true, result: '原生失败' }],
  ['App Server', reduceAppServer, { type: 'turn.failed', error: '原生失败' }],
]) {
  test(`${name} preserves distinct provider error detail without duplicating the terminal row`, () => {
    const messages = reduce([
      row(0, 'unrelated-request', 'progress', { event: failure }),
      row(1, 'matching-request', 'progress', { event: failure }),
      row(2, 'matching-request', 'chat-failed', { error: '回调保留的失败原因' }),
      row(3, 'same-text', 'progress', { event: failure }),
      row(4, 'same-text', 'chat-failed', { error: '原生失败' }),
    ]);
    assert.deepEqual(messages.filter(({ kind }) => kind === 'error').map(({ text, detail }) => [text, detail]), [
      ['原生失败', undefined], ['回调保留的失败原因', '原生失败'], ['原生失败', undefined],
    ]);
  });
}

function partialClaudeReply(id, text) {
  return { events: [
    { type: 'stream_event', event: { type: 'message_start', message: { id } } },
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } },
  ] };
}

test('Claude places a stopped turn’s partial reply before its terminal marker', () => {
  const messages = reduceClaude([
    row(0, 'first', 'started', { text: '第一轮输入' }),
    row(1, 'first', 'progress', partialClaudeReply('reply-1', '第一轮部分回复')),
    row(2, 'first', 'chat-failed', { interrupted: true }),
    row(3, 'second', 'started', { text: '第二轮输入' }),
    row(4, 'second', 'progress', partialClaudeReply('reply-2', '第二轮部分回复')),
  ]);
  assert.deepEqual(messages.map(({ kind, text }) => [kind, text]), [
    ['user', '第一轮输入'], ['assistant', '第一轮部分回复'], ['interrupted', '本轮已停止'],
    ['user', '第二轮输入'], ['assistant', '第二轮部分回复'],
  ]);
});

test('a late Claude failure leaves the next turn’s partial reply in progress', () => {
  const messages = reduceClaude([
    row(0, 'first', 'progress', partialClaudeReply('reply-1', '第一轮部分回复')),
    row(1, 'second', 'progress', partialClaudeReply('reply-2', '第二轮部分回复')),
    row(2, 'first', 'chat-failed', { error: '执行出错' }),
  ]);
  assert.deepEqual(messages.map(({ text }) => text), ['第一轮部分回复', '执行出错', '第二轮部分回复']);
});

test('App Server removes queues settled by a terminal callback before a turn starts', () => {
  const queued = { event: { method: 'queue/status', params: { state: 'waiting', elapsedSeconds: 60 } } };
  const messages = reduceAppServer([
    row(0, 'finished', 'progress', queued),
    row(1, 'finished', 'chat-failed', { interrupted: true }),
    row(2, 'finished', 'progress', queued),
    row(3, 'waiting', 'progress', queued),
  ]);
  const visibleQueues = messages.filter(({ kind, elapsedSeconds }) => kind === 'queue-status' && elapsedSeconds >= 0);
  assert.equal(visibleQueues.length, 1);
  assert.equal(visibleQueues[0].key, 'queue:waiting');
});
