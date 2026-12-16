import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'smol-toml';
import { preparePersonalApiHome, personalApiHome, writePersonalApiConfig, requestPersonalApiConfig } from '../dist/codex-personal-api.js';
import { taskCodexHome } from '../dist/actions/provider-homes.js';
import { CodexAppServerManager } from '../dist/codex-app-server.js';

const binding = { providerId: 'provider-one', version: 'v1', modelId: 'gpt-5.6-sol' };
const runtime = { apiKey: 'fixture-only-selected-secret', baseUrl: 'https://litellm.example/v1', model: binding.modelId, sessionId: 'chat-one',
  models: [{ id: binding.modelId, name: 'Custom Sol', images: true, efforts: ['high', 'medium'] }, { id: 'second-model', name: 'Second', images: false, efforts: [] }] };
function isolated(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-personal-api-'));
  const previous = Object.fromEntries(['HOME', 'CODEX_HOME', 'WEACON_URL', 'WEACON_AUTH'].map((key) => [key, process.env[key]]));
  process.env.HOME = root;
  delete process.env.CODEX_HOME;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test('workspace config selects LiteLLM directly and retains independent native/global configuration', (t) => {
  const root = isolated(t);
  const global = path.join(root, '.codex');
  fs.mkdirSync(path.join(global, 'skills'), { recursive: true });
  const original = `model="native-model"\nmodel_provider="old"\nprofile="old-profile"\nmodel_reasoning_effort="ultra"\nservice_tier="priority"\n[mcp_servers.fixture]\ncommand="node"\nargs=["test.js"]\n[model_providers.litellm]\nbase_url="https://old.example/v1"\nexperimental_bearer_token="old-token"\n[profiles.old-profile]\nmodel="native-model"\n`;
  fs.writeFileSync(path.join(global, 'config.toml'), original);
  fs.writeFileSync(path.join(global, 'auth.json'), '{"subscription":"secret"}');
  const native = taskCodexHome('task-one');
  assert.equal(personalApiHome('task-one', 'chat-one', native), native);
  const home = preparePersonalApiHome('task-one', 'chat-one', binding);
  writePersonalApiConfig(home, runtime);
  const config = JSON.parse(JSON.stringify(parse(fs.readFileSync(path.join(home, 'config.toml'), 'utf8'))));
  assert.equal(config.model, 'gpt-5.6-sol');
  assert.equal(config.model_provider, 'litellm');
  assert.equal(config.review_model, 'gpt-5.6-sol');
  assert.equal(config.profile, undefined);
  assert.equal(config.model_reasoning_effort, undefined);
  assert.equal(config.service_tier, undefined);
  assert.deepEqual(config.mcp_servers.fixture, { command: 'node', args: ['test.js'] });
  assert.deepEqual(config.model_providers.litellm, {
    name: 'LiteLLM Proxy', base_url: runtime.baseUrl, env_key: 'LITELLM_API_KEY', wire_api: 'responses', requires_openai_auth: false, supports_websockets: false,
    http_headers: { 'x-pass-extra': '{"session_id":"chat-one"}', 'x-model-max-output-tokens': '32000' },
  });
  const catalog = JSON.parse(fs.readFileSync(config.model_catalog_json, 'utf8'));
  assert.deepEqual(catalog.models.map((model) => model.slug), [binding.modelId, 'second-model']);
  assert.deepEqual(catalog.models[0].input_modalities, ['text', 'image']);
  assert.deepEqual(catalog.models[1].supported_reasoning_levels, []);
  assert.equal(catalog.models[1].default_reasoning_level, null);
  assert.equal(fs.readFileSync(path.join(global, 'config.toml'), 'utf8'), original);
  assert.equal(fs.existsSync(path.join(home, 'auth.json')), false);
  assert.equal(fs.lstatSync(path.join(home, 'config.toml')).isSymbolicLink(), false);
  for (const name of ['config.toml', 'model_catalog.json', 'weacon-personal-api.json']) {
    assert.ok(!fs.readFileSync(path.join(home, name), 'utf8').includes(runtime.apiKey));
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(home, name)).mode & 0o777, 0o600);
  }
  fs.writeFileSync(path.join(home, 'sessions', 'rollout-example.jsonl'), 'native history');
  assert.equal(fs.readFileSync(path.join(native, 'sessions', 'rollout-example.jsonl'), 'utf8'), 'native history');
  assert.equal(personalApiHome('task-one', 'chat-one', native), home);
  assert.throws(() => preparePersonalApiHome('task-one', 'chat-one', { ...binding, version: 'v2' }), /摘要/);
  assert.throws(() => preparePersonalApiHome('task-one', '../../escape', binding), /chatId/);
});

test('updating one Chat model/effort does not change another Chat or the global provider', (t) => {
  isolated(t);
  const first = preparePersonalApiHome('task-one', 'chat-one', binding);
  const second = preparePersonalApiHome('task-one', 'chat-two', { ...binding, providerId: 'provider-two' });
  writePersonalApiConfig(first, { ...runtime, effort: 'high' });
  writePersonalApiConfig(second, { ...runtime, model: 'second-model', sessionId: 'chat-two' });
  assert.equal(parse(fs.readFileSync(path.join(first, 'config.toml'), 'utf8')).model_reasoning_effort, 'high');
  assert.equal(parse(fs.readFileSync(path.join(second, 'config.toml'), 'utf8')).model, 'second-model');
  assert.throws(() => writePersonalApiConfig(first, { ...runtime, effort: 'ultra' }), /档位/);
});

test('upstream errors cannot echo the selected Key into callbacks or RPC failures', async () => {
  const manager = new CodexAppServerManager('/unused-personal-home');
  manager.personalApi = { ...runtime, apiKey: 'fixture"escaped\\selected-key' };
  const events = [];
  manager.subscribe((event) => events.push(event));
  manager.consumeStdout(JSON.stringify({ method: 'error', params: { message: `Rejected ${manager.personalApi.apiKey}` } }) + '\n');
  assert.equal(events[0].params.message, 'Rejected [redacted]');
  const failed = new Promise((_resolve, reject) => {
    manager.pending.set(1, { resolve: () => assert.fail('unexpected success'), reject, timer: setTimeout(() => {}, 1000) });
  });
  manager.consumeStdout(JSON.stringify({ id: 1, error: { code: 400, message: `Invalid ${manager.personalApi.apiKey}` } }) + '\n');
  await assert.rejects(failed, (error) => error.message === 'Invalid [redacted]');
});

test('short Keys preserve RPC results, turn lifecycle and native control identifiers', async () => {
  for (const apiKey of ['turn', 'thread', 'model', 'completed', 'a']) {
    const manager = new CodexAppServerManager('/unused-personal-home');
    manager.personalApi = { ...runtime, apiKey };
    const events = [];
    const writes = [];
    manager.subscribe((event) => events.push(event));
    manager.child = { stdin: { writable: true, write: (line) => writes.push(JSON.parse(line)) } };
    const threadId = `thread-${apiKey}`, turnId = `turn-${apiKey}`;
    const receive = (frame) => manager.consumeStdout(JSON.stringify(frame) + '\n');
    const result = new Promise((resolve, reject) => {
      manager.pending.set(1, { resolve, reject, timer: setTimeout(() => {}, 1000) });
    });
    receive({ id: 1, result: { thread: { id: threadId }, model: apiKey, modelProvider: apiKey,
      reasoningEffort: apiKey, description: `Rejected ${apiKey}` } });
    assert.deepEqual(await result, { thread: { id: threadId }, model: apiKey, modelProvider: apiKey,
      reasoningEffort: apiKey, description: 'Rejected [redacted]' });
    receive({ method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress' } } });
    assert.equal(manager.activeTurnId(threadId), turnId);
    assert.equal(events.at(-1).method, 'turn/started');
    receive({ method: 'item/started', params: { threadId, item: { id: `item-${apiKey}`, type: apiKey, name: apiKey, text: `Output ${apiKey}` } } });
    assert.deepEqual(events.at(-1).params.item, { id: `item-${apiKey}`, type: apiKey, name: apiKey, text: 'Output [redacted]' });
    manager.setThreadFullAccess(threadId, false);
    receive({ id: `approval-${apiKey}`, method: 'item/commandExecution/requestApproval', params: { threadId } });
    assert.deepEqual(writes.at(-1), { id: `approval-${apiKey}`, result: { decision: 'decline' } });
    const itemId = `item-${apiKey}`, questionId = `question-${apiKey}`, answer = `answer-${apiKey}`;
    receive({ id: `request-${apiKey}`, method: 'item/tool/requestUserInput', params: {
      threadId, itemId, questions: [{ id: questionId, question: `Choose ${apiKey}`, options: [{ label: answer, description: `Option ${apiKey}` }] }],
    } });
    const interaction = manager.pendingUserInput(threadId);
    assert.equal(interaction.requestId, `${threadId}:${itemId}`);
    assert.equal(interaction.questions[0].id, questionId);
    assert.equal(interaction.questions[0].question, 'Choose [redacted]');
    assert.equal(interaction.questions[0].options[0].label, answer);
    manager.answerUserInput(interaction.requestId, { [questionId]: answer });
    assert.deepEqual(writes.at(-1), { id: `request-${apiKey}`, result: { answers: { [questionId]: { answers: [answer] } } } });
    receive({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', error: { message: `Error ${apiKey}` } } } });
    assert.equal(manager.activeTurnId(threadId), undefined);
    assert.equal(events.at(-1).method, 'turn/completed');
    assert.equal(events.at(-1).params.turn.status, 'completed');
    assert.equal(events.at(-1).params.turn.error.message, 'Error [redacted]');
    manager.child = null;
  }
});

test('configuration acquisition uses bound Agent credentials, validates scope and refuses redirects', async (t) => {
  isolated(t);
  const requests = [];
  let status = 200;
  let result = { ok: true, ...runtime };
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(raw) });
    res.writeHead(status, { 'content-type': 'application/json', ...(status === 302 ? { location: 'http://127.0.0.1:1/steal' } : {}) });
    res.end(JSON.stringify(result));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  process.env.WEACON_URL = `http://127.0.0.1:${server.address().port}/weacon`;
  process.env.WEACON_AUTH = 'bound-agent-credential';
  assert.deepEqual(await requestPersonalApiConfig('task-one', 'chat-one', { actionId: 'action-one', binding }), runtime);
  assert.equal(requests[0].path, '/weacon/api/agents/codex-api-config');
  assert.equal(requests[0].auth, 'Bearer bound-agent-credential');
  assert.deepEqual(requests[0].body, { agentId: requests[0].body.agentId, taskId: 'task-one', chatId: 'chat-one', actionId: 'action-one', binding });
  assert.ok(!JSON.stringify(requests).includes(runtime.apiKey));
  result = { ...result, model: 'wrong-model' };
  await assert.rejects(requestPersonalApiConfig('task-one', 'chat-one', { actionId: 'action-one', binding }));
  status = 302;
  await assert.rejects(requestPersonalApiConfig('task-one', 'chat-one', { actionId: 'action-one', binding }));
});
