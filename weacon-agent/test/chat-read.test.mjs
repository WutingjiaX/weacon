import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { resolveChatReadContext, writeChatReadSnapshot } from '../dist/chat-read-context.js';
import { validateChatOperationInput } from '../dist/chat-operations.js';
import { startServer } from '../dist/server.js';
import { clearTaskContexts, taskContextEnv } from '../dist/task-context.js';

const mainId = 'main-chat-123', childId = 'child-chat-123';
const session = (chatId = mainId, extra = {}) => ({ kind: 'chat', chatId, taskId: 'source-task-123',
  sessionId: 'native-session-123', provider: 'codex', source: 'downloaded', label: '目标',
  parentChatId: chatId === mainId ? null : mainId, ...extra });
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-chat-read-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'native.jsonl');
  const bytes = Buffer.from('{"role":"user","text":"历史内容 $不执行"}\n{"unfinished":');
  fs.writeFileSync(source, bytes);
  return { root, source, bytes, body: { ok: true, chatId: mainId, sessions: [session(mainId, { absolutePath: source,
    sourceByteSize: bytes.length, sourceSha256: crypto.createHash('sha256').update(bytes).digest('hex') })] } };
}

test('native bytes, unfinished last lines, hashes and parent/no-session gaps survive private repeated snapshots', async (t) => {
  const f = fixture(t);
  f.body.sessions.push(session(childId, { sessionId: null, provider: 'pi', absolutePath: null }));
  const first = await writeChatReadSnapshot(f.body, path.join(f.root, 'workspace with spaces'));
  const second = await writeChatReadSnapshot(f.body, path.join(f.root, 'workspace with spaces'));
  assert.notEqual(first.directory, second.directory);
  assert.equal(first.ok, true); assert.equal(first.ready, 1); assert.equal(first.noSession, 1);
  assert.deepEqual(fs.readFileSync(first.sessions[0].path), f.bytes);
  assert.equal(first.sessions[0].sha256, crypto.createHash('sha256').update(f.bytes).digest('hex'));
  assert.equal(first.sessions[0].byteSize, f.bytes.length);
  assert.equal(first.sessions[1].parentChatId, mainId);
  assert.equal(first.sessions[1].path, null);
  assert.deepEqual(JSON.parse(fs.readFileSync(first.indexPath, 'utf8')), first);
  assert.equal(fs.statSync(first.indexPath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(first.directory).mode & 0o777, 0o700);
  assert.deepEqual(fs.readFileSync(f.source), f.bytes);
});

test('failed copies report an explicit gap and cannot leave a completed file or partial snapshot', async (t) => {
  const f = fixture(t);
  f.body.sessions.push(session(childId, { absolutePath: path.join(f.root, 'missing.jsonl') }));
  const result = await writeChatReadSnapshot(f.body, path.join(f.root, 'output'));
  assert.equal(result.ok, false); assert.equal(result.failed, 1); assert.equal(result.ready, 1);
  assert.equal(result.sessions[1].status, 'failed'); assert.equal(result.sessions[1].path, null);
  assert.deepEqual(fs.readdirSync(path.join(result.directory, childId)), []);
  const cancelled = new AbortController(); cancelled.abort(new Error('cancelled'));
  await assert.rejects(writeChatReadSnapshot(f.body, path.join(f.root, 'cancelled'), cancelled.signal), /cancelled/);
  assert.equal(fs.existsSync(path.join(f.root, 'cancelled')), false);
});

test('malformed identities and relationships fail before writing; native file symlink replacement fails closed', async (t) => {
  const f = fixture(t), output = path.join(f.root, 'invalid');
  for (const sessions of [[session('../escape')], [session(mainId, { sessionId: null })],
    [session(mainId), session(childId, { parentChatId: 'another-chat' })], [session(mainId), session(mainId)]]) {
    await assert.rejects(writeChatReadSnapshot({ ...f.body, sessions }, output));
  }
  assert.equal(fs.existsSync(output), false);
  const link = path.join(f.root, 'symlink.jsonl'); fs.symlinkSync(f.source, link);
  const result = await writeChatReadSnapshot({ ...f.body, sessions: [session(mainId, { absolutePath: link })] }, output);
  assert.equal(result.failed, 1);
  assert.throws(() => validateChatOperationInput({ operation: 'read', chat: mainId, requestId: crypto.randomUUID() }), /requestId/);
  await assert.rejects(resolveChatReadContext(f.body, 'another-chat'), /different target/);
});

test('resident Agent ignores Platform file paths and resolves only its existing ready transfer cache', async (t) => {
  const f = fixture(t), previousHome = process.env.HOME; process.env.HOME = f.root;
  t.after(() => { if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome; });
  const directory = path.join(f.root, '.weacon/tmp/chat-session', mainId, 'files');
  fs.mkdirSync(directory, { recursive: true }); fs.writeFileSync(path.join(directory, 'session.jsonl'), f.bytes);
  fs.writeFileSync(path.join(path.dirname(directory), 'transfer.json'), JSON.stringify({ chatId: mainId, provider: 'codex', status: 'ready',
    byteSize: f.bytes.length, sha256: crypto.createHash('sha256').update(f.bytes).digest('hex') }));
  const result = await resolveChatReadContext({ ...f.body,
    sessions: [session(mainId, { absolutePath: '/etc/passwd' })] }, mainId);
  assert.equal(result.sessions[0].absolutePath, path.join(directory, 'session.jsonl'));
  const withGap = await resolveChatReadContext({ ...f.body,
    sessions: [session(mainId), session(childId)] }, mainId);
  assert.match(withGap.sessions[1].error, /not found/);
  const partial = await writeChatReadSnapshot(withGap, path.join(f.root, 'partial'));
  assert.equal(partial.ready, 1); assert.equal(partial.failed, 1);
  assert.equal(fs.existsSync(partial.indexPath), true);
  const blocked = await resolveChatReadContext({ ...f.body,
    sessions: [session(mainId, { error: 'latest download failed' })] }, mainId);
  assert.equal(blocked.sessions[0].absolutePath, null, 'failed preparation cannot resolve a previous ready cache');
  fs.writeFileSync(path.join(directory, 'session.jsonl'), 'a concurrent new snapshot');
  const changed = await writeChatReadSnapshot(result, path.join(f.root, 'changed'));
  assert.equal(changed.failed, 1); assert.match(changed.sessions[0].error, /snapshot changed/);
  assert.equal(fs.existsSync(path.join(changed.directory, mainId, 'session.jsonl')), false);
});

function cli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['dist/cli.js', 'chat', 'read', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; }); child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject); child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('CLI → authenticated resident broker → Platform metadata → native files works without a target message', async (t) => {
  const f = fixture(t), names = ['HOME', 'WEACON_URL', 'WEACON_AUTH', 'WEACON_AGENT_LOCAL_URL'];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  process.env.HOME = f.root; process.env.WEACON_AUTH = 'bound-test-secret';
  const directory = path.join(f.root, '.weacon/tmp/chat-session', mainId, 'files');
  fs.mkdirSync(directory, { recursive: true }); fs.writeFileSync(path.join(directory, 'session.jsonl'), f.bytes);
  fs.writeFileSync(path.join(path.dirname(directory), 'transfer.json'), JSON.stringify({ chatId: mainId, provider: 'codex', status: 'ready',
    byteSize: f.bytes.length, sha256: crypto.createHash('sha256').update(f.bytes).digest('hex') }));
  const requests = [];
  let replySessions = [session(mainId, { absolutePath: '/forged' })];
  const platform = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, chatId: mainId, sessions: replySessions }));
  });
  await new Promise((resolve) => platform.listen(0, '127.0.0.1', resolve));
  process.env.WEACON_URL = `http://127.0.0.1:${platform.address().port}/weacon`;
  const agent = await startServer(0); process.env.WEACON_AGENT_LOCAL_URL = `http://127.0.0.1:${agent.port}`;
  const env = { ...process.env, WEACON_AUTH: '', ...taskContextEnv('current-task-123', 'codex', 'current-chat-123') };
  t.after(async () => {
    await agent.close(); await new Promise((resolve) => platform.close(resolve)); clearTaskContexts();
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  });
  const output = path.join(f.root, 'workspace output');
  const result = await cli(['--chat', mainId, '--output', output, '--json'], env);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const manifest = JSON.parse(result.stdout);
  assert.equal(manifest.ok, true); assert.deepEqual(fs.readFileSync(manifest.sessions[0].path), f.bytes);
  assert.equal(result.stdout.includes('历史内容'), false); assert.equal(result.stdout.includes('bound-test-secret'), false);
  assert.deepEqual(requests[0].body.sourceContext, { taskId: 'current-task-123', provider: 'codex', chatId: 'current-chat-123' });
  assert.equal(requests[0].body.operation, 'read'); assert.equal(requests[0].body.output, undefined);
  assert.equal(requests[0].body.requestId, undefined);
  const native = await cli(['--chat', 'native-session-123', '--output', output, '--json'], env);
  assert.equal(native.code, 0, native.stdout + native.stderr);
  assert.equal(requests.at(-1).body.sessionId, 'native-session-123');
  assert.equal(requests.at(-1).body.chatId, undefined);
  assert.equal(JSON.parse(native.stdout).chatId, mainId);
  assert.deepEqual(fs.readFileSync(JSON.parse(native.stdout).sessions[0].path), f.bytes);
  replySessions = [session(mainId, { sessionId: 'different-native-session' })];
  const mismatched = await cli(['--chat', 'native-session-123', '--output', path.join(f.root, 'wrong-target'), '--json'], env);
  assert.equal(mismatched.code, 1);
  assert.match(mismatched.stdout, /different native session/);
  assert.equal(fs.existsSync(path.join(f.root, 'wrong-target')), false);
  replySessions = [session(mainId), session(childId)];
  const missingChild = await cli(['--chat', mainId, '--output', output, '--json'], env);
  assert.equal(missingChild.code, 1);
  const partial = JSON.parse(missingChild.stdout);
  assert.equal(partial.ready, 1); assert.equal(partial.failed, 1);
  assert.equal(fs.existsSync(partial.indexPath), true);
  assert.deepEqual(fs.readFileSync(partial.sessions[0].path), f.bytes);
  assert.equal(partial.sessions[1].path, null);
  const before = requests.length;
  for (const [args, override] of [
    [['--chat', mainId], {}], [['--chat', mainId, '--output', output], { WEACON_TASK_CONTEXT_TOKEN: 'expired' }],
    [['--chat', 'https://evil.example/weacon/tasks?chat=' + mainId, '--output', output], {}],
  ]) {
    const denied = await cli(args, { ...env, ...override });
    assert.notEqual(denied.code, 0);
  }
  assert.equal(requests.length, before, 'invalid local context or missing output never reaches Platform');
});
