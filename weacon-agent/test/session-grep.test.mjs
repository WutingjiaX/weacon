import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { chatSearch } from '../dist/actions/chat-search.js';
import { sessionDownloadExport } from '../dist/actions/session-download-export.js';
import { sessionGrepTexts } from '../dist/actions/session-grep-text.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const textMessage = (provider, role, text) => provider === 'traex'
  ? { type: 'history_mutation', payload: { operation: 'append', items: [{ type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] }] } }
  : provider === 'codex'
  ? { type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } }
  : provider === 'dsh' ? { type: 'native-event', sessionId: 'session-grep-fixture', event: { type: `${role}/message`, data: role === 'user'
    ? { source: { kind: 'user' }, content: [{ type: 'text', text }] } : { message: { content: [{ type: 'text', text }] } } } }
    : { type: provider === 'pi' ? 'message' : role, message: { role, content: [{ type: 'text', text }] } };

async function snapshot(t, provider, records) {
  const before = process.env.HOME, home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-grep-'));
  process.env.HOME = home;
  const source = path.join(home, 'native.jsonl');
  const contents = records.map(r => typeof r === 'string' ? r : JSON.stringify(r)).join('\n');
  fs.writeFileSync(source, contents);
  const scope = { chatId: 'chat-grep-fixture', taskId: 'task-grep-fixture', sessionId: 'session-grep-fixture', provider, exportId: randomUUID() };
  const call = (operation, extra = {}) => sessionDownloadExport({ ...scope, operation, ...extra }, () => source);
  assert.equal((await call('download-init')).ok, true);
  let state;
  for (let i = 0; i < 100; i++) {
    state = await call('download-status');
    if (state.result.status === 'ready') break;
    await delay(5);
  }
  assert.equal(state.result.status, 'ready');
  t.after(async () => { await call('download-cleanup'); if (before === undefined) delete process.env.HOME; else process.env.HOME = before; fs.rmSync(home, { recursive: true, force: true }); });
  const grep = (extra = {}) => chatSearch({ ...scope, mode: 'bot-context-grep', patterns: ['压缩'], ...extra });
  return { call, grep, source, state: state.result, contents, scope, home };
}

test('all five providers search decoded human/assistant bodies, exclude protocol and injected history', async t => {
  for (const provider of ['claude-code', 'codex', 'traex', 'pi', 'dsh']) await t.test(provider, async t => {
    const f = await snapshot(t, provider, [
      { type: 'system', secret: '压缩 metadata' },
      textMessage(provider, 'system', '压缩 metadata'),
      textMessage(provider, 'user', '<weacon-chat-session>压缩注入</weacon-chat-session>新问题'),
      textMessage(provider, 'user', '<feishu-quoted-message>压缩旧话</feishu-quoted-message><feishu-current-request>真实问题</feishu-current-request>'),
      { ...textMessage(provider, 'assistant', '只有正文'), metadata: '压缩 metadata' },
      textMessage(provider, 'assistant', '中文\n压缩 "GPT-5.5" 字面 $(echo x) [a.*]'),
    ]);
    const result = await f.grep({ patterns: ['压缩', 'GPT-5.5'], match: 'all' });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.result.hits.length, 1);
    assert.equal(result.result.hits[0].location.record, 6);
    assert.match(result.result.hits[0].snippet, /压缩 "GPT-5.5"/);
    assert.deepEqual(result.result.hits[0].matchedPatterns, ['压缩', 'GPT-5.5']);
    assert.equal(result.result.snapshotId, f.scope.exportId);
    assert.equal(result.result.sha256, f.state.sha256);
    assert.equal((await f.grep({ patterns: ['$(echo x)', '[a.*]'], match: 'all' })).result.hits.length, 1);
    assert.equal((await f.grep({ patterns: ['gpt-5.5'] })).result.hits.length, 0);
    assert.equal((await f.grep({ patterns: ['gpt-5.5'], ignoreCase: true })).result.hits.length, 1);
  });
});

test('tool arguments/output require explicit role, reasoning and duplicate Codex events never match', async t => {
  const f = await snapshot(t, 'codex', [
    { type: 'event_msg', payload: { type: 'agent_message', message: '压缩 duplicate' } },
    { type: 'response_item', payload: { type: 'reasoning', text: '压缩 private' } },
    { type: 'response_item', payload: { type: 'function_call', arguments: '{"query":"压缩"}' } },
    { type: 'response_item', payload: { type: 'function_call_output', output: '压缩 output' } },
    textMessage('codex', 'user', '压缩 human'),
  ]);
  assert.equal((await f.grep()).result.hits.length, 1);
  const tools = await f.grep({ role: 'tool' });
  assert.deepEqual(tools.result.hits.map(h => h.location.record), [3, 4]);
  assert.equal((await f.grep({ role: 'all' })).result.hits.length, 3);
  assert.equal(sessionGrepTexts('pi', { type: 'message', message: { role: 'toolResult', content: [{ type: 'text', text: '工具正文' }] } })[0].role, 'tool');
  assert.equal(sessionGrepTexts('claude-code', { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: [{ type: 'text', text: '工具结果' }] }] } })[0].role, 'tool');
});

test('message-scoped all, bounded snippets and resumable record cursors use one immutable snapshot', async t => {
  const f = await snapshot(t, 'pi', [textMessage('pi', 'user', '甲'), textMessage('pi', 'assistant', '乙'),
    ...Array.from({ length: 7 }, (_, i) => textMessage('pi', 'assistant', `压缩 ${i} ${'文'.repeat(1000)}`))]);
  assert.equal((await f.grep({ patterns: ['甲', '乙'], match: 'all' })).result.hits.length, 0);
  fs.appendFileSync(f.source, `\n${JSON.stringify(textMessage('pi', 'assistant', '压缩 appended'))}`);
  let offset = 0, record = 1;
  const hits = [];
  do {
    const result = await f.grep({ limit: 2, offset, record });
    assert.equal(result.ok, true, result.error);
    hits.push(...result.result.hits);
    if (!result.result.hasMore) break;
    assert.ok(result.result.nextOffset > offset);
    offset = result.result.nextOffset; record = result.result.nextRecord;
  } while (hits.length < 20);
  assert.deepEqual(hits.map(h => h.location.record), [3, 4, 5, 6, 7, 8, 9]);
  assert.equal(new Set(hits.map(h => h.hitId)).size, 7);
  assert.ok(hits.every(h => h.snippet.length <= 602));
  const raw = await f.call('download-read', { offset: 0, length: Buffer.byteLength(f.contents) });
  assert.equal(Buffer.from(raw.result.dataBase64, 'base64').toString(), f.contents);
  assert.equal((await f.grep({ chatId: 'chat-another-scope' })).ok, false);
  await f.call('download-cleanup');
  assert.match((await f.grep()).error, /expired|not found/);
});

test('malformed, unfinished and oversized records report gaps and do not hide later matches', async t => {
  const f = await snapshot(t, 'pi', ['bad JSON', JSON.stringify(textMessage('pi', 'user', 'x'.repeat(3 * 1024 * 1024))),
    textMessage('pi', 'assistant', '压缩后续'), '{"type":"message"']);
  const result = await f.grep();
  assert.equal(result.result.hits.length, 1);
  assert.equal(result.result.hits[0].location.record, 3);
  assert.deepEqual(new Set(result.result.partialReasons), new Set(['invalid-or-incomplete-record', 'oversized-record']));
});

test('bad patterns/ranges are rejected; capability probe works without reading a session', async () => {
  for (const extra of [{ patterns: [] }, { patterns: ['x\n'] }, { patterns: Array(9).fill('x') }, { patterns: ['x'], role: 'system' },
    { patterns: ['x'], match: 'regexp' }, { patterns: ['x'], ignoreCase: 'true' }]) {
    const result = await chatSearch({ mode: 'bot-context-grep', probe: true, ...extra });
    assert.equal(result.ok, false);
  }
  assert.equal((await chatSearch({ mode: 'bot-context-grep', probe: true, patterns: ['safe'] })).result.grepVersion, 1);
});

test('a giant raw record advances across byte-budget pages and retains the next valid native message', async t => {
  const f = await snapshot(t, 'pi', ['x'.repeat(34 * 1024 * 1024), textMessage('pi', 'assistant', '压缩超大记录之后')]);
  const first = await f.grep();
  assert.ok(first.result.hasMore); assert.ok(first.result.nextSkipRecord); assert.ok(first.result.nextOffset > 0);
  const next = await f.grep({ offset: first.result.nextOffset, record: first.result.nextRecord, skipRecord: first.result.nextSkipRecord });
  assert.equal(next.ok, true, next.error);
  assert.equal(next.result.hasMore, false);
  assert.equal(next.result.hits[0].snippet, '压缩超大记录之后');
  assert.equal(next.result.hits[0].location.record, 2);
  assert.ok(next.result.partialReasons.includes('oversized-record'));
});

test('grep snapshots locate managed sources without initializing provider configuration or missing Task homes', async t => {
  const { chatSessionTransfer } = await import('../dist/actions/chat-session-transfer.js');
  const f = await snapshot(t, 'pi', [textMessage('pi', 'assistant', '压缩只读来源')]);
  const nativeRoot = path.join(f.home, '.weacon/tasks', f.scope.taskId, 'sessions/pi/sessions');
  fs.mkdirSync(nativeRoot, { recursive: true });
  fs.copyFileSync(f.source, path.join(nativeRoot, `${f.scope.sessionId}.jsonl`));
  const id = randomUUID();
  const call = (operation, extra = {}) => chatSessionTransfer({ ...f.scope, exportId: id, operation, readOnlySource: true, ...extra });
  assert.equal((await call('download-init')).ok, true);
  let state;
  for (let i = 0; i < 100; i++) {
    state = await call('download-status');
    if (state.result?.status !== 'preparing') break;
    await delay(5);
  }
  assert.equal(state.result.status, 'ready', JSON.stringify(state));
  assert.deepEqual(fs.readdirSync(path.dirname(nativeRoot)), ['sessions']);
  for (const home of ['.pi', '.codex', '.claude', '.trae']) assert.equal(fs.existsSync(path.join(f.home, home)), false);
  await call('download-cleanup');
  const missingId = randomUUID(), missingTask = 'task-missing-native';
  await call('download-init', { exportId: missingId, taskId: missingTask });
  for (let i = 0; i < 100; i++) {
    state = await call('download-status', { exportId: missingId, taskId: missingTask });
    if (state.result?.status !== 'preparing') break;
    await delay(5);
  }
  assert.equal(state.result.status, 'failed');
  assert.equal(fs.existsSync(path.join(f.home, '.weacon/tasks', missingTask)), false);
  await call('download-cleanup', { exportId: missingId, taskId: missingTask });
});

test('TraeX native mutations include message/tool bodies with exact item locations and message-scoped all', async t => {
  const mutation = items => ({ type: 'history_mutation', payload: { operation: 'append', items } });
  const message = (role, text) => ({ type: 'message', role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] });
  const f = await snapshot(t, 'traex', [
    mutation([message('developer', '压缩规则'), message('user', '# AGENTS.md instructions for /repo\n压缩初始化')]),
    mutation([message('user', '压缩失败'), message('assistant', '切换模型')]),
    mutation([message('assistant', '压缩后切换模型')]),
    mutation([{ type: 'function_call', arguments: '{"query":"压缩"}' }]),
    mutation([{ type: 'function_call_output', output: '压缩工具结果' }]),
    { type: 'event_msg', payload: { type: 'agent_message', message: '压缩后切换模型' } },
    { type: 'history_mutation', payload: { operation: 'replace', items: [message('assistant', '压缩重复事件')] } },
    { type: 'response_item', payload: message('assistant', '压缩旧版正文') },
  ]);
  const result = await f.grep({ role: 'assistant' });
  assert.deepEqual(result.result.hits.map(h => h.location.record), [3, 8]);
  assert.equal(result.result.hits[0].location.textField, 'payload.items[0].content');
  assert.equal((await f.grep({ patterns: ['压缩', '切换模型'], match: 'all' })).result.hits.length, 1);
  const tools = await f.grep({ role: 'tool' });
  assert.deepEqual(tools.result.hits.map(h => h.location.textField), ['payload.items[0].arguments', 'payload.items[0].output']);
});

test('malformed and nested prompt tags are processed within the scan budget', async () => {
  const module = new URL('../dist/actions/session-grep-text.js', import.meta.url).href;
  const script = `import { sessionGrepTexts } from ${JSON.stringify(module)};
    const entry = text => ({type:'message',message:{role:'user',content:text}});
    const start = performance.now();
    for (const part of ['<weacon-x ', '<feishu-current-request ', '<weacon-x name="']) {
      const body = part.repeat(100000);
      sessionGrepTexts('pi', entry(body));
    }
    console.log(performance.now()-start);`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], { timeout: 5000 });
  assert.ok(Number(stdout.trim()) < 2000, `tag extraction took ${stdout.trim()} ms`);
  const body = '<feishu-quoted-message><feishu-current-request>旧问题</feishu-current-request></feishu-quoted-message>'
    + '<feishu-current-request priority="core">当前问题</feishu-current-request>';
  assert.equal(sessionGrepTexts('pi', { type: 'message', message: { role: 'user', content: body } })[0].text, '当前问题');
});
