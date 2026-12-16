import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { configureHome, fingerprint, homeRegistrations, readLocator, saveLocator } from '../dist/local-chats/store.js';
import { publishLocalControl } from '../dist/local-control.js';
import { verifyLocalSessionProof } from '../dist/local-chats/session-proof.js';
import { readActivationAsset } from '../dist/local-chats/activation-assets.js';
import { registerLocator, nativeRuntimeState } from '../dist/local-chats/locator.js';
import { hasNativeUserQuery } from '../dist/local-chats/admission.js';
import { nativeCompletion, scanNativeCompletion } from '../dist/local-chats/completion.js';
import { readNativeSessionHistory } from '../dist/actions/session-history-reader.js';

test('Pi admission, history and completion use genuine user records and native settled fences', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-pi-history-')); const original = process.env.HOME; process.env.HOME = root;
  try {
    const home = path.join(root, 'pi'); const sessionId = randomUUID(); const storage = path.join(home, 'sessions', 'project'); fs.mkdirSync(storage, { recursive: true });
    configureHome('pi', home, true); const registration = homeRegistrations()[0];
    const file = path.join(storage, 'timestamp_' + sessionId + '.jsonl');
    const now = new Date().toISOString(); const rows = [{ type: 'session', id: sessionId, cwd: root, timestamp: now }];
    const append = row => { rows.push({ ...row, timestamp: now }); fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n'); };
    fs.writeFileSync(file, JSON.stringify(rows[0]) + '\n');
    const hook = { ...registration, eventId: randomUUID(), event: 'Stop', sessionId, cwd: root, observedAt: now, transcriptPath: file };
    const locator = registerLocator(hook); locator.notificationsSince = new Date(Date.now() - 60000).toISOString();
    assert.equal(await hasNativeUserQuery(locator), false);
    append({ type: 'message', id: 'user-1', message: { role: 'user', content: [{ type: 'text', text: 'pi native prompt' }] } });
    assert.equal(await hasNativeUserQuery(locator), true); assert.equal(nativeRuntimeState(locator, 'NativeUpdate'), 'running');
    append({ type: 'message', id: 'answer-1', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'pi final answer' }] } });
    assert.equal(await nativeCompletion(locator, hook), undefined, 'assistant end is not agent settled');
    append({ type: 'custom', customType: 'weacon-local-settled', id: 'settled-1', data: {} });
    assert.equal(nativeRuntimeState(locator, 'NativeUpdate'), 'idle');
    assert.equal((await nativeCompletion(locator, hook)).answer, 'pi final answer');
    const history = await readNativeSessionHistory({ provider: 'pi', home, sessionId, chatId: 'test-chat' });
    assert.equal(history.events.find(e => e.type === 'started').payload.text, 'pi native prompt');
    assert.equal(history.events.find(e => e.type === 'progress').payload.event.params.item.text, 'pi final answer');
  } finally { process.env.HOME = original; fs.rmSync(root, { recursive: true, force: true }); }
});

test('Pi observer reports lifecycle metadata, waits for persisted input, and stops after revocation', async () => {
  const previous = { ...process.env };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-pi-observer-')); process.env.HOME = root;
  for (const key of ['WEACON_MANAGED_SESSION', 'WEACON_TASK_CONTEXT_TOKEN', 'WEACON_TASK_ID', 'WEACON_CHAT_ID']) delete process.env[key];
  process.env.PI_CODING_AGENT_DIR = path.join(root, 'pi');
  let server;
  try {
    const { piExtensionSource } = await import('../dist/local-chats/pi-extension-source.js');
    const home = process.env.PI_CODING_AGENT_DIR; fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
    configureHome('pi', home, true);
    const sessionId = randomUUID(); const file = path.join(home, 'sessions', sessionId + '.jsonl');
    const events = new Map(); const tools = new Map(); let metadataWrites = 0;
    const pi = { on(name, handler) { events.set(name, handler); }, registerTool(tool) { tools.set(tool.name, tool); }, appendEntry(customType, data) {
      assert.equal(data.sessionId, sessionId);
      metadataWrites++; fs.appendFileSync(file, JSON.stringify({ type: 'custom', customType, id: randomUUID(), data, timestamp: new Date().toISOString() }) + '\n');
    } };
    const extension = await import(`data:text/javascript;base64,${Buffer.from(piExtensionSource).toString('base64')}`);
    extension.default(pi);
    const context = { cwd: root, sessionManager: { getSessionId: () => sessionId, getSessionFile: () => file } };
    events.get('session_start')({}, context);
    const requests = [];
    const largeAsset = Buffer.from('a'.repeat(64 * 1024 - 1) + '界尾');
    const assets = new Map([['AGENTS.md', largeAsset], ['note.md', Buffer.from('文本')]]);
    server = http.createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      if (req.url === '/internal/local-chats/observe') { res.statusCode = 404; res.end('{}'); return; }
      const body = JSON.parse(raw);
      requests.push({ body, authorization: req.headers.authorization });
      const result = body.operation === 'read' ? readActivationAsset(assets, body.resource)
        : { ok: true, state: 'pending_native', activationId: 'activation-fixture' };
      res.end(JSON.stringify(result));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const control = publishLocalControl(server.address().port, undefined, fingerprint());
    const start = tools.get('weacon_agent_start');
    const agentRef = { scope: 'team', teamId: 9, agentId: 4 };
    const invoke = async (ctx, params = agentRef) => JSON.parse((await start.execute('call-1', params, undefined, undefined, ctx)).content[0].text);
    assert.equal(events.has('before_agent_start'), false, 'agent proofs are never injected into the model prompt');
    assert.deepEqual([...tools.keys()], ['weacon_agent_list', 'weacon_agent_start', 'weacon_agent_status', 'weacon_agent_read']);
    const firstTurn = await invoke(context, { ...agentRef, sessionId: 'forged-other-session' });
    const firstProof = requests[0].body.sessionProof;
    assert.equal(firstTurn.activationId, 'activation-fixture');
    assert.equal(JSON.stringify(firstTurn).includes(firstProof), false);
    assert.equal(requests[0].authorization, `Bearer ${control.token}`);
    assert.deepEqual(requests[0].body.agentRef, agentRef);
    assert.equal(verifyLocalSessionProof(firstProof).provider, 'pi');
    const claims = JSON.parse(Buffer.from(firstProof.split('.')[0], 'base64url').toString());
    assert.equal(claims.sessionId, sessionId);
    assert.equal(claims.cwd, fs.realpathSync(root));
    assert.equal(claims.transcriptPath, path.join(fs.realpathSync(path.dirname(file)), path.basename(file)));
    const invokeWithFile = getSessionFile => invoke({ ...context, sessionManager: { ...context.sessionManager, getSessionFile } });
    assert.equal((await invokeWithFile(() => undefined)).code, 'PERSISTED_SESSION_REQUIRED');
    assert.equal((await invokeWithFile(() => path.join(root, 'custom.jsonl'))).code, 'PERSISTED_SESSION_REQUIRED');
    const secondId = randomUUID();
    await invoke({ ...context, sessionManager: { getSessionId: () => secondId, getSessionFile: () => path.join(home, 'sessions', `${secondId}.jsonl`) } });
    const secondClaims = JSON.parse(Buffer.from(requests[1].body.sessionProof.split('.')[0], 'base64url').toString());
    assert.equal(secondClaims.sessionId, secondId, 'current native tool context beats the observer session and workspace');

    const read = tools.get('weacon_agent_read');
    assert.equal(read.parameters.properties.offset.type, 'integer');
    assert.equal(read.parameters.properties.offset.minimum, 0);
    assert.deepEqual(read.parameters.required, ['path']);
    const invokeRead = async (params) => JSON.parse((await read.execute('read-call', params, undefined, undefined, context)).content[0].text);
    const firstChunk = await invokeRead({ path: 'AGENTS.md' });
    const lastChunk = await invokeRead({ path: 'AGENTS.md', offset: firstChunk.nextOffset });
    assert.equal(firstChunk.nextOffset, 64 * 1024);
    assert.equal(lastChunk.nextOffset, undefined);
    assert.equal(firstChunk.encoding, 'base64');
    assert.equal(lastChunk.encoding, 'base64');
    assert.deepEqual(Buffer.concat([Buffer.from(firstChunk.content, 'base64'), Buffer.from(lastChunk.content, 'base64')]), largeAsset);
    assert.deepEqual(requests[2].body.resource, { path: 'AGENTS.md' });
    assert.deepEqual(requests[3].body.resource, { path: 'AGENTS.md', offset: firstChunk.nextOffset });
    assert.equal(verifyLocalSessionProof(requests[3].body.sessionProof).sessionId, sessionId);
    assert.deepEqual(await invokeRead({ path: 'note.md' }), { ok: true, path: 'note.md', content: '文本', size: 6 });

    await new Promise(r => setTimeout(r, 10));
    const queue = path.join(root, '.weacon', 'local-chats', 'queue');
    assert.equal(fs.existsSync(queue), false, 'empty or unwritten sessions must not be registered');
    events.get('message_end')({ message: { role: 'user', content: 'native prompt' } });
    const rows = [{ type: 'session', id: sessionId, cwd: root, timestamp: new Date().toISOString() },
      { type: 'message', id: 'user-native', message: { role: 'user', content: [{ type: 'text', text: 'native prompt' }] } }];
    fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const records = () => fs.readdirSync(queue).map(name => JSON.parse(fs.readFileSync(path.join(queue, name))));
    const waitFor = async predicate => {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (fs.existsSync(queue) && predicate(records())) return;
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      assert.fail('Pi observation did not reach the legacy durable inbox');
    };
    await waitFor(rows => rows.some(row => row.event === 'UserPromptSubmit'));
    assert.equal(records()[0].event, 'UserPromptSubmit'); assert.equal(records()[0].sessionId, sessionId);
    assert.equal(JSON.stringify(records()).includes('native prompt'), false, 'hook queue must not contain prompt content');
    events.get('agent_settled')(); assert.equal(metadataWrites, 1);
    await waitFor(rows => rows.some(row => row.event === 'Stop'));
    assert.equal(fs.existsSync(path.join(root, '.weacon', 'local-chats', 'runtimes')), false);
    assert.equal(events.has('input'), false, 'observer must not intercept native input');
    const before = records().length;
    configureHome('pi', home, false);
    assert.equal((await invoke(context)).code, 'PLUGIN_DISABLED');
    assert.throws(() => verifyLocalSessionProof(firstProof), /无效或过期/);
    events.get('agent_settled')(); events.get('message_end')({ message: { role: 'user' } });
    await new Promise(r => setTimeout(r, 10));
    assert.equal(metadataWrites, 1); assert.equal(records().length, before);
    events.get('session_shutdown')();
    process.env.WEACON_MANAGED_SESSION = '1'; const managedEvents = [];
    extension.default({ on: name => managedEvents.push(name) }); assert.deepEqual(managedEvents, []);
  } finally {
    server?.closeAllConnections();
    if (server) await new Promise(resolve => server.close(resolve));
    process.env = previous; fs.rmSync(root, { recursive: true, force: true });
  }
});


test('Pi fork notifications ignore inherited scoped and legacy completions across restart, preserving history', async () => {
  const previous = process.env.HOME; const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-pi-fork-notifications-')); process.env.HOME = root;
  try {
    const home = path.join(root, 'pi'); const storage = path.join(home, 'sessions'); fs.mkdirSync(storage, { recursive: true });
    configureHome('pi', home, true); const registration = homeRegistrations()[0];
    const parentId = randomUUID(); const sessionId = randomUUID(); const file = path.join(storage, sessionId + '.jsonl');
    const timestamp = new Date().toISOString();
    const inherited = [
      { type: 'message', id: 'u-old', message: { role: 'user', content: [{ type: 'text', text: 'inherited question' }] } },
      { type: 'message', id: 'a-old', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'inherited answer' }] } },
      { type: 'custom', id: 'old-scoped-marker', customType: 'weacon-local-settled', data: { sessionId: parentId } },
      { type: 'message', id: 'a-legacy', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'legacy inherited answer' }] } },
      { type: 'custom', id: 'old-legacy-marker', customType: 'weacon-local-settled', data: {} },
    ];
    const rows = [{ type: 'session', id: sessionId, cwd: root, parentSession: path.join(storage, parentId + '.jsonl') }, ...inherited];
    const append = row => fs.appendFileSync(file, JSON.stringify({ ...row, timestamp: new Date().toISOString() }) + '\n');
    fs.writeFileSync(file, rows.map(row => JSON.stringify({ ...row, timestamp })).join('\n') + '\n');
    const hook = () => ({ ...registration, eventId: randomUUID(), event: 'NativeUpdate', sessionId, cwd: root, observedAt: new Date().toISOString(), transcriptPath: file });
    const locator = registerLocator(hook()); locator.notificationsSince = new Date(Date.now() - 60000).toISOString();
    const initial = await scanNativeCompletion(locator, hook()); assert.equal(initial.completion, undefined);
    locator.completionCursor = initial.cursor; saveLocator(locator);
    assert.equal(await nativeCompletion(readLocator(locator.locatorId), hook()), undefined, 'restart must not resend inherited rounds');
    const history = await readNativeSessionHistory({ provider: 'pi', home, sessionId, chatId: 'fork-chat' });
    assert.ok(JSON.stringify(history).includes('inherited answer'), 'notification filtering must not remove readable history');
    append({ type: 'message', id: 'u-new', message: { role: 'user', content: [{ type: 'text', text: 'new fork question' }] } });
    append({ type: 'message', id: 'a-new', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'new fork answer' }] } });
    assert.equal(await nativeCompletion(readLocator(locator.locatorId), hook()), undefined, 'new answer still waits for its own settled event');
    append({ type: 'custom', id: 'new-scoped-marker', customType: 'weacon-local-settled', data: { sessionId } });
    const completed = await scanNativeCompletion(readLocator(locator.locatorId), hook());
    assert.equal(completed.completion.answer, 'new fork answer');
    const confirmed = readLocator(locator.locatorId); confirmed.completionCursor = completed.cursor;
    confirmed.notifiedCompletionOffset = completed.completion.offset; confirmed.lastNotifiedCompletionId = completed.completion.id; saveLocator(confirmed);
    assert.equal(await nativeCompletion(readLocator(locator.locatorId), hook()), undefined, 'confirmed completion must stay deduplicated after restart');
  } finally { process.env.HOME = previous; fs.rmSync(root, { recursive: true, force: true }); }
});
