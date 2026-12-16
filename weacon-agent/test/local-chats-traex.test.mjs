import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { hookSource } from '../dist/local-chats/hook-resource.js';
import { configureHome, fingerprint, homeKey, homeRegistrations, localChatsRoot, readLocator, atomicJson } from '../dist/local-chats/store.js';
import { nativeFirstQuery, nativeRuntimeState, registerLocator, validateNativeFile } from '../dist/local-chats/locator.js';
import { localSessionContext } from '../dist/local-chats/context.js';
import { wakeLocalChats } from '../dist/local-chats/runtime.js';
import { localPluginStatus } from '../dist/local-chats/broker.js';
import { chatSearch } from '../dist/actions/chat-search.js';
import { chatSessionTransfer } from '../dist/actions/chat-session-transfer.js';
import { readNativeSessionHistory } from '../dist/actions/session-history-reader.js';
import { runAction } from '../dist/actions/index.js';
import { traexProcessEnv } from '../dist/traex-app-server.js';

const line = row => JSON.stringify(row) + '\n';
const message = (text, role = 'user') => ({ type: 'message', role, content: [{ type: 'input_text', text }] });
const mutation = (...items) => ({ type: 'history_mutation', payload: { operation: 'append', items } });

test('TraeX native titles use actual user turns across rollout formats and retain identity checks', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-traex-first-query-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const [index, rows] of [
    [{ type: 'event_msg', payload: { type: 'user_message', message: 'TraeX 首问' } }],
    [mutation(message('# AGENTS.md instructions for /repo\n<INSTRUCTIONS>bootstrap</INSTRUCTIONS>'), message('助手正文', 'assistant'),
      { type: 'function_call_output', output: '工具结果' }, message('  '), message('TraeX 首问'))],
    [{ type: 'response_item', payload: message('TraeX 首问') }],
  ].entries()) {
    const id = randomUUID();
    const file = path.join(home, 'cli', 'sessions', `rollout-${index}-${id}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, line({ type: 'session_meta', payload: { id, cwd: home, source: 'cli' } }) + rows.map(line).join(''));
    const stat = fs.statSync(file);
    const locator = { provider: 'traex', sessionId: id, nativeFile: file, nativeDevice: stat.dev, nativeInode: stat.ino };
    assert.equal(nativeFirstQuery(locator), 'TraeX 首问');
    const history = await readNativeSessionHistory({ provider: 'traex', sessionId: id, home, chatId: `chat-${index}` });
    assert.ok(history.events.some(event => event.payload.text === 'TraeX 首问' || event.payload.event?.params?.item?.text === 'TraeX 首问'));
    assert.throws(() => nativeFirstQuery({ ...locator, sessionId: randomUUID() }), /ID mismatch/);
    fs.writeFileSync(file, line({ type: 'session_meta', payload: { id, source: { subagent: 'parent' } } }));
    assert.throws(() => nativeFirstQuery(locator), /subagent/);
  }
});

test('TraeX hooks register, tail, expose context and reuse history/search/export without creating managed homes', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-local-traex-'));
  const previous = Object.fromEntries(['HOME', 'WEACON_URL', 'WEACON_AUTH'].map(key => [key, process.env[key]]));
  process.env.HOME = home; process.env.WEACON_AUTH = 'traex-test-binding';
  let supported = ['claude-code', 'codex', 'traex'];
  const requests = [];
  const server = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer traex-test-binding');
    if (req.url.startsWith('/api/agents/local-chats/status')) {
      res.end(JSON.stringify({ ok: true, protocolVersion: 1, ...(supported ? { supportedProviders: supported } : {}) })); return;
    }
    let body = ''; for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.end(JSON.stringify({ ok: true, folderId: 'folder-traex', taskId: 'task-traex', chatId: 'chat-traex' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(home, { recursive: true, force: true });
  });
  process.env.WEACON_URL = `http://127.0.0.1:${server.address().port}`;
  const providerHome = path.join(home, 'custom trae');
  const cwd = path.join(home, 'work'); fs.mkdirSync(cwd);
  const sessionId = randomUUID();
  const nativeFile = path.join(providerHome, 'cli', 'sessions', '2026', `rollout-${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(nativeFile), { recursive: true });
  fs.writeFileSync(nativeFile, [
    { type: 'session_meta', payload: { id: sessionId, cwd, source: 'cli', git: { branch: 'initial-traex' } } },
    mutation(message('<system-reminder>\n# gitStatus\n# currentDate\n</system-reminder>'),
      message('<environment_context>\n<filesystem/>\n</environment_context>')),
    { type: 'history_mutation', payload: { operation: 'append', items: [message('native TraeX request')],
      item_metadata: [{ item_index: 0, user_input_order: 0 }] } },
    { type: 'event_msg', payload: { type: 'task_started' } },
  ].map(line).join(''));
  configureHome('traex', providerHome, true);
  assert.ok((await localPluginStatus()).supportedProviders.includes('traex'));
  supported = undefined;
  assert.deepEqual((await localPluginStatus()).supportedProviders, ['claude-code', 'codex']);
  supported = ['claude-code', 'codex', 'traex'];
  const hook = path.join(home, 'hook.cjs'); fs.writeFileSync(hook, hookSource);
  const invoke = (event, extraEnv = {}, body = {}) => spawnSync(process.execPath,
    [hook, '--provider', 'traex', '--event', event, '--provider-home', providerHome], {
      env: { ...process.env, WEACON_TASK_CONTEXT_TOKEN: '', WEACON_TASK_ID: '', WEACON_CHAT_ID: '', WEACON_MANAGED_SESSION: '', ...extraEnv },
      input: JSON.stringify({ session_id: sessionId, cwd, transcript_path: nativeFile, prompt: 'forged prompt', ...body }), encoding: 'utf8',
    });
  assert.equal(invoke('SessionStart').status, 0);
  await wakeLocalChats();
  const first = requests[0];
  assert.equal(first.provider, 'traex'); assert.equal(first.firstQuery, 'native TraeX request');
  assert.equal(first.branchName, 'initial-traex'); assert.equal(first.runtimeState, 'running');
  assert.ok(!JSON.stringify(first).includes('forged prompt'));
  const locator = readLocator(first.locatorId);
  const input = { taskId: locator.taskId, chatId: locator.chatId, sessionId };
  const history = await runAction({ type: 'task-chat-send-traex', payload: { ...input, operation: 'history' } });
  assert.equal(history.ok, true);
  assert.ok(history.result.events.some(event => event.payload.text === 'native TraeX request'));
  const search = await chatSearch({ query: 'native TraeX request', sessions: [{ ...input, provider: 'traex' }] });
  assert.equal(search.ok, true); assert.ok(search.result.matches.length > 0);
  const snapshot = await chatSessionTransfer({ ...input, provider: 'traex', operation: 'export-init' });
  assert.equal(snapshot.ok, true);
  const exportId = randomUUID();
  const download = async (operation, extra = {}) => runAction({ type: 'chat-session-transfer',
    payload: { ...input, provider: 'traex', exportId, operation, ...extra } });
  assert.equal((await download('download-init')).ok, true);
  let state;
  for (let attempt = 0; attempt < 100; attempt++) {
    const status = await download('download-status');
    assert.equal(status.ok, true, status.error);
    state = status.result;
    if (state.status !== 'preparing') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(state.status, 'ready');
  const data = await download('download-read', { offset: 0, length: state.byteSize });
  assert.equal(data.ok, true, data.error);
  assert.deepEqual(Buffer.from(data.result.dataBase64, 'base64'), fs.readFileSync(nativeFile));
  assert.equal((await download('download-cleanup')).ok, true);
  assert.equal(fs.existsSync(path.join(home, '.weacon', 'tasks', locator.taskId)), false);
  for (const operation of ['turn', 'steer', 'approve', 'command', 'stop']) {
    assert.match((await runAction({ type: 'task-chat-send-traex', payload: { ...input, operation } })).error, /LOCAL_CHAT_READ_ONLY/);
  }
  for (const operation of ['fork-native', 'delete-native']) {
    assert.match((await chatSessionTransfer({ ...input, provider: 'traex', operation })).error, /LOCAL_CHAT_READ_ONLY/);
  }
  assert.equal((await runAction({ type: 'task-chat-send-codex', payload: { ...input, operation: 'history' } })).ok, false);
  fs.appendFileSync(nativeFile, line({ type: 'event_msg', payload: { type: 'task_complete' } }));
  await wakeLocalChats();
  assert.equal(requests.at(-1).eventType, 'native-update'); assert.equal(requests.at(-1).runtimeState, 'idle');
  assert.equal(nativeRuntimeState(locator, 'SessionEnd'), 'ended');
  atomicJson(path.join(home, '.weacon', 'agent-local-control.json'), { url: 'http://127.0.0.1:1', token: 'test-control', pid: process.pid, bindingFingerprint: fingerprint() });
  assert.deepEqual(localSessionContext('traex', sessionId, providerHome), { provider: 'traex', chatId: locator.chatId, taskId: locator.taskId });
  const context = JSON.parse(invoke('UserPromptSubmit').stdout).hookSpecificOutput.additionalContext;
  assert.ok(context.includes('<provider>traex</provider>')); assert.ok(context.includes('<chat-id>chat-traex</chat-id>'));
  await wakeLocalChats();
  const count = requests.length;
  invoke('SessionStart', traexProcessEnv(providerHome));
  invoke('SessionStart', {}, { parent_session_id: 'subagent' });
  await wakeLocalChats();
  assert.equal(requests.length, count);
  assert.equal(traexProcessEnv(providerHome).WEACON_MANAGED_SESSION, '1');
  assert.equal(traexProcessEnv(providerHome).WEACON_AUTH, undefined);
  const record = { eventId: randomUUID(), provider: 'traex', providerHome, providerHomeKey: homeKey('traex', providerHome),
    bindingFingerprint: fingerprint(), sessionId, cwd, event: 'SessionStart', observedAt: new Date().toISOString(), transcriptPath: nativeFile };
  assert.equal(registerLocator(record).locatorId, locator.locatorId);
  const outside = path.join(home, 'outside.jsonl'); fs.copyFileSync(nativeFile, outside);
  assert.throws(() => registerLocator({ ...record, transcriptPath: outside }), /unsafe native/);
  const manifest = path.join(home, '.weacon', 'plugins', `traex-${createHash('sha256').update(providerHome).digest('hex').slice(0, 16)}.json`);
  atomicJson(manifest, { managedBy: 'weacon-cli-plugin', version: 1, provider: 'traex', providerHome, bindingFingerprint: fingerprint(), disabled: true });
  assert.equal(homeRegistrations().length, 0);
  fs.appendFileSync(nativeFile, line({ type: 'event_msg', payload: { type: 'task_started' } }));
  invoke('SessionStart'); await wakeLocalChats();
  assert.equal(requests.length, count, 'offline uninstall must fence TraeX raw backlog and native tail');
  fs.unlinkSync(manifest);
  const replacement = nativeFile + '.new'; fs.copyFileSync(nativeFile, replacement); fs.renameSync(replacement, nativeFile);
  assert.throws(() => validateNativeFile(locator), /file changed/);
  assert.ok(fs.existsSync(localChatsRoot()));
});
