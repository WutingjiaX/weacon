import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { taskChatSendAntigravity as action, listActiveAntigravityChatIds, probeAntigravity } from '../../dist/actions/antigravity-chat.js';
import { chatResource } from '../../dist/actions/chat-resources.js';

const taskId = 'task', chatId = ['resources', 'auth-failure'].includes(process.argv[2]) ? 'chat-images' : 'chat';
const base = path.join(process.env.HOME, '.weacon/tasks/task');
fs.mkdirSync(path.join(base, 'worktree'), { recursive: true });
const projection = () => fs.readFileSync(path.join(base, 'sessions', 'antigravity', chatId, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
async function idle() { const until = Date.now() + 10000; while (listActiveAntigravityChatIds().length) { if (Date.now() > until) throw new Error('turn did not settle'); await new Promise(resolve => setTimeout(resolve, 10)); } }
const invoke = payload => action({ taskId, chatId, ...payload });
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6J1AAAAAASUVORK5CYII=', 'base64');
async function uploadResources() {
  for (const [resourceId, fileName, mimeType, data] of [['image-agy', 'image.png', 'image/png', image], ['file-agy', 'note #.txt', 'text/plain', Buffer.from('attached context')]]) {
    const metadata = { chatId, resourceId };
    assert.equal(chatResource({ ...metadata, operation: 'upload-init', fileName, mimeType, byteSize: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') }).ok, true);
    assert.equal(chatResource({ ...metadata, operation: 'upload-chunk', offset: 0, dataBase64: data.toString('base64') }).ok, true);
    assert.equal(chatResource({ ...metadata, operation: 'upload-complete' }).ok, true);
  }
  return [{ resourceId: 'image-agy', kind: 'image' }, { resourceId: 'file-agy', kind: 'file' }];
}
const invocations = () => fs.readFileSync(path.join(process.env.HOME, 'native', 'acp-invocations.log'), 'utf8');
const scenario = process.argv[2];
assert.equal((await probeAntigravity()).available, true);
if (scenario === 'skills') {
  const { codexAppServerForHome } = await import('../../dist/codex-app-server.js');
  const cwd = fs.realpathSync(path.join(base, 'worktree'));
  const home = path.join(process.env.HOME, '.codex');
  function install(root, name) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'SKILL.md');
    fs.writeFileSync(file, '---\nname: ' + name + '\ndescription: Test skill\n---\n');
    return file;
  }
  install(path.join(process.env.HOME, '.agents/skills'), 'shared');
  const local = install(path.join(cwd, '.agents/skills'), 'review');
  const list = async () => (await invoke({ operation: 'options' })).result.skills;
  assert.deepEqual((await list()).map(s => s.name), ['shared', 'review']);
  const plugin = install(path.join(home, 'plugins/cache/market/docs/1/skills'), 'read');
  let calls = 0;
  const server = codexAppServerForHome(home);
  let listener;
  server.subscribe = fn => { listener = fn; return () => { listener = undefined; }; };
  Object.defineProperty(server, 'isRunning', { get: () => calls > 0 });
  server.request = async (method, params) => {
    calls++;
    assert.equal(method, 'skills/list');
    assert.deepEqual(params.cwds, [cwd]);
    if (calls === 1) {
      setImmediate(() => listener({ method: 'skills/changed' }));
      return { data: [{ skills: [] }] };
    }
    return { data: [{ skills: [
      { name: 'docs:read', path: plugin, interface: { displayName: 'Read', shortDescription: 'Read docs' } },
      { name: 'review', path: plugin },
      { name: 'disabled', path: plugin, enabled: false },
      { name: 'missing', path: path.join(home, 'missing/SKILL.md') },
    ] }] };
  };
  const available = await list();
  assert.deepEqual(available.map(s => s.name), ['shared', 'review', 'docs:read']);
  assert.equal(available[2].path, undefined);
  assert.equal(available[2].origin.pluginName, 'docs');
  assert.equal(available[2].description, 'Read docs');
  const mentions = ['docs:read', 'review'].map(name => ({ kind: 'skill', name, path: '/forged' }));
  await invoke({ text: 'read', mentions }); await idle();
  assert.equal(calls, 3);
  assert.equal(listener, undefined);
  const sessionId = projection().find(event => event.type === 'started').payload.sessionId;
  const native = JSON.parse(fs.readFileSync(path.join(process.env.HOME, 'native', sessionId + '.json')));
  assert.equal(native.lastPrompt[0].text, 'Use the docs:read skill: ' + plugin + '\nUse the review skill: ' + local + '\nread');
  assert.ok(!native.systemPrompt.includes(plugin));
  fs.unlinkSync(plugin);
  await invoke({ text: 'gone', mentions, sessionId }); await idle();
  assert.equal(projection().at(-1).type, 'chat-failed');
  assert.equal(projection().at(-1).payload.inputNotDelivered, true);
  server.request = async () => { throw new Error('Codex offline'); };
  assert.deepEqual((await list()).map(s => s.name), ['shared', 'review']);
} else if (scenario === 'turns' || scenario === 'auth') {
  const initial = (await invoke({ operation: 'options' })).result;
  assert.deepEqual(initial.models, scenario === 'auth' ? [] : [
    { id: 'gemini-second', model: 'gemini-second', displayName: 'Gemini Second', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] },
    { id: 'orchestrator-neon', model: 'orchestrator-neon', displayName: 'Orchestrator (Neon)', supportedReasoningEfforts: [] },
  ]);
  const settings = scenario === 'auth' ? {} : { model: initial.models[0].id, effort: 'low' };
  assert.equal(fs.existsSync(path.join(process.env.HOME, 'native')), false, 'options must not create a native session');
  assert.equal((await invoke({ text: 'first', settings, requirementSystemPrompt: 'Trusted Weacon context' })).ok, true);
  assert.equal((await invoke({ text: 'overlap' })).ok, false);
  await idle();
  let events = projection(); assert.equal(events.at(-1).type, 'chat-done'); assert.match(events.at(-1).payload.answer, /回答✓/);
  assert.match(events.at(-1).payload.answer, scenario === 'auth' ? /gemini-test/ : /gemini-second/);
  const sessionId = events.find(event => event.type === 'started').payload.sessionId;
  const native = () => JSON.parse(fs.readFileSync(path.join(process.env.HOME, 'native', sessionId + '.json')));
  assert.equal(native().systemPrompt, 'Trusted Weacon context');
  const options = (await invoke({ operation: 'options' })).result; assert.equal(options.models.length, 2); assert.equal(options.currentEffort, scenario === 'auth' ? 'high' : 'low');
  assert.equal((await invoke({ text: 'second', sessionId, resume: true, settings: { model: 'gemini-second', effort: 'low' } })).ok, true);
  await idle(); events = projection();
  assert.equal(events.filter(event => event.type === 'chat-done').length, 2);
  assert.equal(events.at(-1).payload.sessionId, sessionId);
  assert.match(events.at(-1).payload.answer, /gemini-second/);
  assert.equal(native().systemPrompt, 'Trusted Weacon context');
  assert.equal(native().configOptions[1].currentValue, 'low');
  assert.equal((await invoke({ text: 'restore high', sessionId, settings: { model: 'gemini-second', effort: 'high' } })).ok, true);
  await idle();
  assert.equal(native().configOptions[1].currentValue, 'high', 'an explicit native choice must replace the prior effort');
  const history = await invoke({ operation: 'history', sessionId }); assert.equal(history.ok, true);
  assert.equal(history.result.source, 'antigravity-projection');
  assert.equal(history.result.events.filter(event => event.type === 'started').length, 3);
  const file = path.join(base, 'sessions', 'antigravity', chatId, 'events.jsonl');
  const saved = fs.readFileSync(file); fs.unlinkSync(file);
  const nativeHistory = await invoke({ operation: 'history', sessionId }); assert.equal(nativeHistory.ok, true);
  assert.equal(nativeHistory.result.source, 'antigravity-native');
  const users = nativeHistory.result.events.filter(event => event.payload.event?.params?.item?.type === 'userMessage'); assert.equal(users.length, 3);
  assert.ok(nativeHistory.result.events.every(event => event.created_at === undefined), 'native replay must not invent timestamps');
  fs.writeFileSync(file, saved);
  assert.equal((await action({ taskId, chatId: 'other', sessionId, operation: 'history' })).ok, false);
  fs.rmSync(path.join(base, 'worktree'), { recursive: true });
  const archivedHistory = await invoke({ operation: 'history', sessionId });
  assert.equal(archivedHistory.ok, true); assert.equal(archivedHistory.result.source, 'antigravity-projection');
  assert.equal(archivedHistory.result.events.filter(event => event.type === 'chat-done').length, 3);
} else if (scenario === 'agent-mention') {
  const { runAction } = await import('../../dist/actions/index.js');
  const send = (actionId, payload) => runAction({ type: 'task-chat-send-antigravity', actionId,
    payload: { taskId, chatId, agentMentionTurn: true, ...payload } });
  assert.equal((await invoke({ text: 'old Subchat operation', subagentInjectionId: 'not-explicit' })).ok, false);
  const firstId = 'agent-mention-first';
  const runtime = { chatScoped: true, agentConfigId: 7, revision: 'a'.repeat(64), agentsMd: 'Review the request.',
    files: [{ path: 'skills/review/SKILL.md', content: '# Review skill' }] };
  await send(firstId, { text: 'explicit dispatch', subagentInjectionId: firstId, taskAgentRuntime: runtime });
  await idle();
  const sessionId = projection().at(-1).payload.sessionId;
  assert.equal(projection().at(-1).type, 'chat-done');
  const native = JSON.parse(fs.readFileSync(path.join(process.env.HOME, 'native', sessionId + '.json')));
  assert.match(native.systemPrompt, /agent-runtime\/chats\/chat\/a{64}\/skills\/review\/SKILL.md/);
  await send(firstId, { text: 'explicit dispatch', subagentInjectionId: firstId, taskAgentRuntime: runtime });
  await idle();
  assert.equal(projection().filter(event => event.type === 'chat-done').length, 1);
  const result= { text: 'review result', sessionId, resume: true, subagentInjectionId: 'feedback' };
  await send('subagent-result-feedback__attempt_aabbccddeeff0011', result);
  await idle();
  await send('subagent-result-feedback__attempt_aabbccddeeff0022', result);
  await idle();
  assert.equal(projection().filter(event => event.type === 'chat-done').length, 2);
} else if (scenario === 'auth-failure') {
  const resources = await uploadResources();
  const text = 'Original input\nretain its newline';
  await action({ taskId, chatId, text, resources }, 'retry-action'); await idle();
  const terminal = projection().at(-1);
  assert.equal(terminal.type, 'chat-failed'); assert.equal(terminal.payload.inputNotDelivered, true);
  assert.equal(terminal.payload.sessionExists, false);
  assert.equal(projection().some(event => event.type === 'started'), false, 'auth failure never announces model execution');
  const before = invocations();
  const history = await invoke({ operation: 'history' });
  assert.equal(history.ok, true); assert.equal(invocations(), before, 'pre-session history must not spawn ACP');
  const inputs = history.result.events.filter(event => event.type === 'started');
  assert.equal(inputs.length, 1); assert.equal(inputs[0].payload.text, text);
  assert.deepEqual(inputs[0].payload.resources.map(resource => resource.resourceId), ['image-agy', 'file-agy']);
  assert.equal((await action({ taskId, chatId: 'other', operation: 'history' })).result.events.length, 0);
  delete process.env.AGY_TEST_AUTH;
  await action({ taskId, chatId, text, resources }, 'retry-action'); await idle();
  assert.equal(projection().at(-1).type, 'chat-done');
  const resumed = await invoke({ operation: 'history', sessionId: projection().at(-1).payload.sessionId });
  assert.equal(resumed.result.events.filter(event => event.type === 'started').length, 2, 'a later started retry must not erase input from the earlier failed attempt');
} else if (scenario === 'history-order') {
  await invoke({ text: 'first' }); await idle();
  const sessionId = projection().at(-1).payload.sessionId;
  await invoke({ text: 'crash', sessionId }); await idle();
  const failure = projection().at(-1);
  assert.equal(failure.payload.inputNotDelivered, false, 'post-submission failure cannot restore a potentially consumed input');
  await invoke({ text: 'third', sessionId }); await idle();
  const before = invocations();
  const first = await invoke({ operation: 'history', sessionId });
  const second = await invoke({ operation: 'history', sessionId });
  assert.equal(first.result.source, 'antigravity-projection');
  assert.deepEqual(first.result.events, second.result.events, 'repeated reads preserve the original timestamps and action IDs');
  assert.equal(invocations(), before, 'managed history does not replay ACP');
  const events = first.result.events;
  assert.deepEqual(events.filter(event => event.type === 'started').map(event => event.payload.text), ['first', 'crash', 'third']);
  assert.ok(events.findIndex(event => event.type === 'chat-done') < events.findIndex(event => event.type === 'chat-failed'));
  assert.ok(events.findIndex(event => event.type === 'chat-failed') < events.findIndex(event => event.type === 'started' && event.payload.text === 'third'));
  assert.equal((await invoke({ operation: 'history', sessionId: 'wrong-session' })).ok, false);
} else if (scenario === 'attribution') {
  const { configureWsCallbackTransport } = await import('../../dist/callback.js');
  const callbacks = [];
  configureWsCallbackTransport(async (event) => { callbacks.push(event); return true; });
  process.env.WEACON_URL = 'http://callback.fixture';
  const send = (actionId, payload) => action({ taskId, chatId, text: 'same message', ...payload }, actionId);
  const receive = async (actionId, type) => {
    const until = Date.now() + 3000;
    while (Date.now() < until) {
      const event = callbacks.find(event => event.actionId === actionId && event.type === type);
      if (event) return event.payload;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail(`Missing ${type} callback for ${actionId}`);
  };

  assert.equal((await probeAntigravity()).messageAttribution, 1);
  const eventsFile = path.join(base, 'sessions', 'antigravity', chatId, 'events.jsonl');
  fs.mkdirSync(eventsFile, { recursive: true });
  assert.equal((await send('unrecorded-action', { messageId: 'unrecorded-id' })).ok, false);
  assert.deepEqual(listActiveAntigravityChatIds(), []);
  assert.equal(fs.existsSync(path.join(process.env.HOME, 'native')), false, 'no ACP launch before persisting attribution');
  fs.rmdirSync(eventsFile);
  assert.match((await send('invalid-action', { messageId: 'invalid id' })).error, /INVALID_MESSAGE_ID/);

  assert.equal((await send('direct-action', { messageId: 'direct-id', actor: 'untrusted' })).ok, true);
  const direct = await receive('direct-action', 'started');
  await receive('direct-action', 'chat-done');
  assert.equal(direct.messageId, 'direct-id');
  assert.equal(direct.actor, undefined);
  const { sessionId } = direct;

  assert.equal((await send('queue-attempt', { sessionId, clientUserMessageId: 'queue-id' })).ok, true);
  assert.equal((await receive('queue-attempt', 'started')).messageId, 'queue-id');
  await receive('queue-attempt', 'chat-done');
  const history = await invoke({ operation: 'history', sessionId });
  assert.deepEqual(history.result.events.filter(event => event.type === 'started').map(event => [event.action_id, event.payload.messageId]),
    [['direct-action', 'direct-id'], ['queue-attempt', 'queue-id']]);

  const saved = `${eventsFile}.saved`;
  fs.renameSync(eventsFile, saved);
  const replay = await invoke({ operation: 'history', sessionId });
  assert.equal(replay.result.source, 'antigravity-native');
  const replayedUsers = replay.result.events.filter(event => event.payload.event?.params?.item?.type === 'userMessage');
  assert.equal(replayedUsers.length, 2);
  for (const event of replayedUsers) {
    const item = event.payload.event.params.item;
    assert.equal(item.text, 'same message');
    assert.equal(item.clientUserMessageId, undefined);
    assert.ok(!['direct-id', 'queue-id'].includes(item.id));
  }
  fs.renameSync(saved, eventsFile);

  assert.equal((await send('interrupted-projection', { sessionId, messageId: 'third-id' })).ok, true);
  fs.renameSync(eventsFile, saved);
  fs.mkdirSync(eventsFile);
  assert.equal((await receive('interrupted-projection', 'chat-failed')).inputNotDelivered, true);
  assert.equal(callbacks.some(event => event.actionId === 'interrupted-projection' && event.type === 'started'), false);
  fs.rmdirSync(eventsFile);
  fs.renameSync(saved, eventsFile);
  const recovered = await invoke({ operation: 'history', sessionId });
  assert.equal(recovered.result.events.find(event => event.action_id === 'interrupted-projection' && event.type === 'started')?.payload.messageId, 'third-id');
} else if (scenario === 'resources') {
  await invoke({ text: 'inspect attachments', resources: await uploadResources() });
  await idle(); const events = projection(); assert.equal(events.at(-1).type, 'chat-done');
  const sessionId = events.at(-1).payload.sessionId;
  const native = JSON.parse(fs.readFileSync(path.join(process.env.HOME, 'native', sessionId + '.json')));
  assert.equal(native.lastPrompt.find(part => part.type === 'image').data, image.toString('base64'));
  const link = native.lastPrompt.find(part => part.type === 'resource_link');
  assert.equal(link.name, 'note #.txt'); assert.equal(fs.readFileSync(new URL(link.uri), 'utf8'), 'attached context');
  await invoke({ text: 'inspect attachments', sessionId, resources: [{ resourceId: 'file-agy', kind: 'file' }] });
  await idle();
  await invoke({ text: '', sessionId, resources: [{ resourceId: 'image-agy', kind: 'image' }] });
  await idle();
  const history = await invoke({ operation: 'history', sessionId });
  assert.equal(history.ok, true); assert.equal(history.result.source, 'antigravity-projection');
  const submissions = history.result.events.filter(event => event.type === 'started');
  assert.deepEqual(submissions.map(event => event.payload.resources.map(resource => resource.resourceId)), [['image-agy', 'file-agy'], ['file-agy'], ['image-agy']]);
  assert.deepEqual(submissions.map(event => event.payload.text), ['inspect attachments', 'inspect attachments', '']);
  assert.equal(history.result.events.filter(event => event.type === 'chat-done').length, 3);
} else if (scenario === 'question') {
  const { runAction } = await import('../../dist/actions/index.js');
  const submit = (requestId, answers, scope = {}) => runAction({
    type: 'task-chat-send-antigravity', payload: { taskId, chatId, ...scope, operation: 'answer-interaction', requestId, answers },
  });
  const ask = async (text, sessionId) => {
    assert.equal((await invoke({ text, sessionId })).ok, true);
    for (let attempt = 0; attempt < 300; attempt++) {
      const pending = (await invoke({ operation: 'interaction-state' })).result.pending;
      if (pending) return pending;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('Antigravity did not publish the question');
  };
  const nativeAnswer = (sessionId) => JSON.parse(fs.readFileSync(path.join(process.env.HOME, 'native', sessionId + '.json'))).questionAnswer;

  const first = await ask('question');
  const requestId = first.requestId;
  assert.deepEqual(first.questions.map(({ answerKey, required }) => [answerKey, required]), [['choice', true], ['comment', false]]);
  assert.deepEqual(projection().find(event => event.type === 'interaction-request').payload.interaction, first);
  for (const invalid of [{}, { choice: ' ' }, { choice: 'invalid' }, { choice: 'B', unknown: 'answer' }]) {
    const rejected = await submit(requestId, invalid);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, undefined, 'invalid input leaves the live question open');
  }
  const wrongTask = await submit(requestId, { choice: 'B' }, { taskId: 'other-task' });
  assert.equal(wrongTask.ok, false);
  assert.equal(wrongTask.code, undefined);
  assert.equal((await submit(requestId, { choice: 'B' }, { sessionId: 'old-session' })).code, 'INTERACTION_EXPIRED');
  assert.equal((await submit(requestId, { choice: 'B', comment: ' ' })).ok, true);
  assert.equal((await submit(requestId, { choice: 'A' })).code, 'INTERACTION_EXPIRED');
  await idle();
  const terminal = projection().at(-1);
  assert.equal(terminal.type, 'chat-done');
  const sessionId = terminal.payload.sessionId;
  assert.deepEqual(nativeAnswer(sessionId), { action: 'accept', content: { choice: 'B' } });

  const second = await ask('optional-only-question', sessionId);
  assert.deepEqual(second.questions.map(({ answerKey, required }) => [answerKey, required]), [['comment', false]]);
  assert.equal((await submit(second.requestId, {}, { sessionId })).ok, true);
  await idle();
  assert.deepEqual(nativeAnswer(sessionId), { action: 'accept', content: {} });

  const third = await ask('optional-only-question', sessionId);
  assert.equal((await submit(third.requestId, { comment: 'additional detail' }, { sessionId })).ok, true);
  await idle();
  assert.deepEqual(nativeAnswer(sessionId), { action: 'accept', content: { comment: 'additional detail' } });
} else if (scenario === 'stop') {
  await invoke({ text: 'hang' });
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal((await invoke({ operation: 'command', command: 'stop' })).result.interrupted, true);
  await idle(); const terminal = projection().at(-1); assert.equal(terminal.type, 'chat-failed'); assert.equal(terminal.payload.interrupted, true);
} else if (scenario === 'crash' || scenario === 'crash-orphan' || scenario === 'limit') {
  const before = Date.now();
  await invoke({ text: scenario }); await idle();
  assert.equal(projection().at(-1).type, 'chat-failed');
  assert.equal(projection().filter(event => event.type === 'chat-done').length, 0);
  if (scenario === 'crash-orphan') {
    assert.ok(Date.now() - before < 2500, 'descendant pipes must not delay failure and Chat release');
    const pid = Number(fs.readFileSync(path.join(process.env.HOME, 'native', 'orphan.pid'), 'utf8'));
    let live = true;
    for (let i = 0; live && i < 100; i++) {
      try { process.kill(pid, 0); live = process.platform !== 'linux' || !/^State:\s+Z/m.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8')); }
      catch (error) { if (!['ESRCH', 'ENOENT'].includes(error.code)) throw error; live = false; }
      if (live) await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(live, false, 'the owned descendant must be terminated');
    const sessionId = projection().at(-1).payload.sessionId;
    await invoke({ text: 'after crash', sessionId }); await idle();
    assert.equal(projection().at(-1).type, 'chat-done', 'the next queued turn can acquire the same Chat');
  }
} else throw new Error('unknown scenario');
console.log('ok');
