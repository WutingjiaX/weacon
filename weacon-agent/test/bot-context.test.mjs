import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { activateBotContext, botContextRuntime, botContextSkillPrompt, botContextDownloadRoot, cleanupBotContextDownloads, forgetBotContext } from '../dist/bot-context-runtime.js';
import { botContextConnection, BotContextClient, runBotContextDownloads } from '../dist/bot-context-client.js';
import { chatTurnSystemPrompt, injectTurnContext } from '../dist/actions/chat-turn-context.js';
import { reconcileManagedSkills } from '../dist/managed-skills.js';
import { taskContextEnv, clearTaskContexts } from '../dist/task-context.js';
import { startServer } from '../dist/server.js';

function fixture(t) {
  const keys = ['HOME', 'WEACON_URL', 'WEACON_AUTH', 'WEACON_AGENT_LOCAL_URL'];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-bot-context-'));
  process.env.HOME = home;
  const workspace = path.join(home, '.weacon/tasks/task-source/worktree');
  fs.mkdirSync(workspace, { recursive: true });
  t.after(() => {
    cleanupBotContextDownloads('task-source', 'chat-source'); clearTaskContexts();
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const scope = { taskId: 'task-source', chatId: 'chat-source', provider: 'codex' };
  const activate = (provider = 'codex', turnId = 'turn-source', value = { version: 1, botId: '7', appId: 'cli_seven', turnId }) =>
    activateBotContext(scope.taskId, scope.chatId, provider, value, turnId, workspace);
  return { home, workspace, scope, activate };
}

test('Bot catalog is Chat-scoped for all four Providers and never globally reconciled', async (t) => {
  const f = fixture(t);
  for (const provider of ['claude-code', 'codex', 'traex', 'pi']) {
    f.activate(provider);
    const prompt = await chatTurnSystemPrompt({ ...f.scope, provider, resume: false, requirementSystemPrompt: 'existing instructions' });
    assert.match(prompt, /existing instructions/);
    assert.match(prompt, /weacon-bot-context/);
    assert.match(prompt, /SKILL\.md/);
    assert.doesNotMatch(prompt, /--chat-file|--concurrency/, 'only the catalog, not the body, is injected');
    assert.equal(await chatTurnSystemPrompt({ ...f.scope, provider, chatId: 'chat-platform', resume: false, requirementSystemPrompt: 'ordinary' }), 'ordinary');
    const resumed = await chatTurnSystemPrompt({ ...f.scope, provider, resume: true });
    assert.match(resumed, /weacon-bot-context/);
    assert.match(resumed, /existing instructions/, 'web resume retains original static Bot rules without a turnContext');
  }
  const roots = path.join(f.home, 'package-skills'), skill = path.join(roots, 'bot-only');
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '# Bot only');
  fs.writeFileSync(path.join(skill, 'manifest.json'), JSON.stringify({ name: 'bot-only', version: '1.0.0', scope: 'bot' }));
  assert.deepEqual(reconcileManagedSkills(roots), []);
  for (const home of ['.claude', '.codex', '.trae', '.pi/agent']) assert.equal(fs.existsSync(path.join(f.home, home, 'skills/bot-only')), false);
  const requests = [];
  await injectTurnContext({ request: async (...args) => { requests.push(args); } }, 'existing-thread', undefined, botContextSkillPrompt(f.scope.taskId, f.scope.chatId));
  assert.equal(requests[0][0], 'thread/inject_items');
  assert.equal(requests[0][1].items[0].role, 'developer');
});

test('ordinary turns clear stale Bot scope; IDs, Provider and symlink output boundaries are enforced', (t) => {
  const f = fixture(t); f.activate();
  assert.equal(botContextRuntime(f.scope).botId, '7');
  assert.equal(botContextRuntime({ ...f.scope, provider: 'pi' }), null);
  assert.equal(botContextRuntime({ ...f.scope, chatId: 'other-chat' }), null);
  f.activate('codex', 'new-turn', undefined);
  // Explicitly simulate a regular Platform turn, which has no Bot field.
  activateBotContext(f.scope.taskId, f.scope.chatId, 'codex', undefined, 'web-turn', f.workspace);
  assert.equal(botContextRuntime(f.scope), null);
  assert.equal(botContextSkillPrompt(f.scope.taskId, f.scope.chatId), '');
  f.activate('codex', 'turn-source', { version: 1, botId: '7', appId: 'cli_seven', turnId: 'forged' });
  assert.equal(botContextRuntime(f.scope), null);
  const elsewhere = path.join(f.home, 'elsewhere'); fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, path.join(f.workspace, '.weacon-context'));
  assert.throws(() => botContextDownloadRoot(f.workspace, f.scope.chatId), /unsafe/);
  cleanupBotContextDownloads(f.scope.taskId, f.scope.chatId);
  assert.equal(fs.existsSync(elsewhere), true);
  assert.throws(() => botContextConnection({ WEACON_AUTH: 'host-wide' }), /Bot/);
  for (const url of ['https://evil.example', 'http://127.0.0.1/elsewhere', 'http://user@127.0.0.1', 'http://localhost:1']) {
    assert.throws(() => botContextConnection({ WEACON_AGENT_LOCAL_URL: url, WEACON_TASK_CONTEXT_TOKEN: 'token' }), /HTTP/);
  }
});

async function broker(t) {
  const f = fixture(t), calls = [], exports = new Map(), rangeRequests = [];
  const bytes = Buffer.from('{"role":"assistant","text":"历史资料"}\n'.repeat(4096));
  const hash = createHash('sha256').update(bytes).digest('hex');
  let interrupt = false;
  const platform = http.createServer(async (req, res) => {
    try {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      calls.push({ body, authorization: req.headers.authorization, url: req.url });
      const json = (value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
      if (body.operation === 'list') return json({ ok: true, items: [{ chatId: 'chat-target', groupName: '需求名称' }], hasMore: false });
      if (body.chatId === 'chat-denied') return json({ ok: false, error: 'target not authorized' }, 404);
      if (body.operation === 'export-init') {
        const exportId = randomUUID(); exports.set(exportId, body.chatId);
        return json({ ok: true, exportId, chatId: body.chatId, taskId: 'task-other-machine', provider: 'pi', sessionId: 'native-session',
          requirementName: '历史需求', groupId: 'oc_history', chatName: '历史讨论', status: 'preparing' }, 202);
      }
      assert.equal(exports.get(body.exportId), body.chatId);
      const sha256 = body.chatId === 'chat-bad-hash' ? '0'.repeat(64) : hash;
      if (body.operation === 'export-status') return json({ ok: true, exportId: body.exportId, status: 'ready', byteSize: bytes.length, sha256,
        provider: 'pi', sessionId: 'native-session', snapshotAt: '2026-10-01T00:00:00Z' });
      if (body.operation === 'export-cleanup') { exports.delete(body.exportId); return json({ ok: true }); }
      if (body.operation === 'export-file') {
        const offset = Number(/^bytes=(\d+)-$/.exec(req.headers.range ?? '')?.[1] ?? 0);
        if (offset) { rangeRequests.push(offset); assert.equal(req.headers['if-range'], `"${sha256}"`); }
        res.writeHead(offset ? 206 : 200, { 'content-type': 'application/x-ndjson', 'content-length': bytes.length - offset,
          'x-weacon-session-sha256': sha256, 'x-weacon-session-bytes': String(bytes.length),
          ...(offset ? { 'content-range': `bytes ${offset}-${bytes.length - 1}/${bytes.length}` } : {}) });
        if (interrupt && !offset) { interrupt = false; res.write(bytes.subarray(0, 2048)); setTimeout(() => res.destroy(), 25); }
        else res.end(bytes.subarray(offset));
        return;
      }
      assert.fail('unexpected broker operation');
    } catch (error) { res.destroy(error); }
  });
  await new Promise((resolve) => platform.listen(0, '127.0.0.1', resolve));
  process.env.WEACON_URL = `http://127.0.0.1:${platform.address().port}/prefix`;
  process.env.WEACON_AUTH = 'binding-stays-in-agent';
  const agent = await startServer(0);
  process.env.WEACON_AGENT_LOCAL_URL = `http://127.0.0.1:${agent.port}`;
  f.activate();
  const env = taskContextEnv(f.scope.taskId, f.scope.provider, f.scope.chatId);
  const connection = botContextConnection(env);
  const client = new BotContextClient(connection);
  t.after(async () => { await agent.close(); await new Promise((resolve) => platform.close(resolve)); });
  return { ...f, calls, exports, rangeRequests, client, env, bytes, connection, interrupt: () => { interrupt = true; } };
}

test('real broker requires an exact Chat token and forwards trusted source without exposing binding credentials', async (t) => {
  const f = await broker(t);
  const post = (body, token = f.connection.token) => fetch(f.connection.url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  assert.equal((await post({ operation: 'list' }, 'host-control')).status, 401);
  const other = taskContextEnv(f.scope.taskId, 'codex', 'chat-platform');
  assert.equal((await post({ operation: 'list' }, other.WEACON_TASK_CONTEXT_TOKEN)).status, 403);
  assert.equal((await post({ operation: 'list', sourceContext: { chatId: 'forged' } })).status, 400);
  const listed = await f.client.json({ operation: 'list', query: '历史' });
  assert.equal(listed.items[0].groupName, '需求名称');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, '/prefix/api/agents/bot-context');
  assert.deepEqual(f.calls[0].body.sourceContext, { taskId: f.scope.taskId, chatId: f.scope.chatId, provider: 'codex', turnId: 'turn-source' });
  assert.equal(f.calls[0].authorization, 'Bearer binding-stays-in-agent');
  assert.doesNotMatch(JSON.stringify(listed), /binding-stays-in-agent/);
});

test('old turn and unscoped tokens cannot inherit a later Owner turn on any Provider', async (t) => {
  const f = await broker(t);
  for (const provider of ['claude-code', 'codex', 'traex', 'pi']) {
    forgetBotContext(f.scope.taskId, f.scope.chatId);
    const unscoped = new BotContextClient(botContextConnection(taskContextEnv(f.scope.taskId, provider, f.scope.chatId)));
    f.activate(provider, 'turn-member');
    const memberEnv = taskContextEnv(f.scope.taskId, provider, f.scope.chatId);
    const member = new BotContextClient(botContextConnection(memberEnv));
    await member.json({ operation: 'list' });
    f.activate(provider, 'turn-owner');
    const ownerEnv = taskContextEnv(f.scope.taskId, provider, f.scope.chatId);
    assert.notEqual(memberEnv.WEACON_TASK_CONTEXT_TOKEN, ownerEnv.WEACON_TASK_CONTEXT_TOKEN);
    const before = f.calls.length;
    await assert.rejects(member.json({ operation: 'list' }), { status: 403 });
    await assert.rejects(member.json({ operation: 'export-init', chatId: 'chat-target' }), { status: 403 });
    await assert.rejects(unscoped.json({ operation: 'scope' }), { status: 403 });
    assert.equal(f.calls.length, before, 'expired tokens never reach Platform authorization');
    await new BotContextClient(botContextConnection(ownerEnv)).json({ operation: 'list' });
    assert.equal(f.calls.at(-1).body.sourceContext.turnId, 'turn-owner');
  }
});

test('batch download resumes interrupted streams, checks hashes and publishes per-item manifest with no session stdout', async (t) => {
  const f = await broker(t); f.interrupt();
  const result = await runBotContextDownloads(f.client, ['chat-target', 'chat-denied', 'chat-bad-hash', 'chat-target'], 1);
  assert.equal(result.succeeded, 1); assert.equal(result.failed, 2); assert.equal(result.items.length, 3);
  assert.deepEqual(fs.readFileSync(result.items[0].path), f.bytes);
  assert.equal(result.items[0].taskId, 'task-other-machine');
  assert.equal(result.items[0].snapshotAt, '2026-10-01T00:00:00Z');
  assert.match(result.items[1].error, /authorized/); assert.match(result.items[2].error, /SHA-256/);
  assert.equal(fs.existsSync(path.join(result.directory, 'chat-bad-hash/session.jsonl')), false);
  assert.equal(fs.existsSync(path.join(result.directory, 'chat-bad-hash/session.jsonl.part')), false);
  assert.ok(f.rangeRequests.some((offset) => offset > 0));
  assert.equal(fs.statSync(result.items[0].path).mode & 0o777, 0o600);
  assert.equal(fs.statSync(result.directory).mode & 0o777, 0o700);
  assert.deepEqual(JSON.parse(fs.readFileSync(result.manifestPath)), result);
  assert.doesNotMatch(JSON.stringify(result), /历史资料/);
  assert.equal(f.exports.size, 0);
  cleanupBotContextDownloads(f.scope.taskId, f.scope.chatId);
  assert.equal(fs.existsSync(result.directory), false);
});

test('real CLI exposes list/download and cannot fall back to host credentials', async (t) => {
  const f = await broker(t);
  const cli = (args, env = f.env) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['dist/cli.js', 'bot-context', ...args], {
      cwd: path.resolve(import.meta.dirname, '..'), env: { ...process.env, WEACON_TASK_CONTEXT_TOKEN: '', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; }); child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject); child.on('exit', (code) => resolve({ code, stdout, stderr }));
  });
  const list = await cli(['list', '--json']);
  assert.equal(list.code, 0, list.stderr); assert.equal(JSON.parse(list.stdout).items.length, 1);
  const download = await cli(['download', '--chat', 'chat-target', '--json']);
  assert.equal(download.code, 0, download.stderr); assert.equal(JSON.parse(download.stdout).succeeded, 1);
  assert.doesNotMatch(download.stdout, /历史资料/);
  const outside = await cli(['list', '--json'], {});
  assert.equal(outside.code, 1); assert.equal(JSON.parse(outside.stdout).ok, false);
});

test('nested workspace downloads stay under cwd, remain Git-ignored and clean up using persisted scope after restart', async (t) => {
  const f = await broker(t);
  const repository = path.join(f.workspace, 'repository'), cwd = path.join(repository, 'section');
  fs.mkdirSync(cwd, { recursive: true });
  execFileSync('git', ['init', repository], { stdio: 'ignore' });
  activateBotContext(f.scope.taskId, f.scope.chatId, 'codex', { version: 1, botId: '7', appId: 'cli_seven', turnId: 'turn-source' }, 'turn-source', cwd);
  const result = await runBotContextDownloads(f.client, ['chat-target']);
  assert.ok(result.directory.startsWith(path.join(cwd, '.weacon-context')));
  assert.equal(execFileSync('git', ['-C', repository, 'check-ignore', result.items[0].path], { encoding: 'utf8' }).trim(), result.items[0].path);
  const other = path.join(cwd, '.weacon-context/bot-history/other-chat'); fs.mkdirSync(other);
  forgetBotContext(f.scope.taskId, f.scope.chatId);
  cleanupBotContextDownloads(f.scope.taskId, f.scope.chatId);
  assert.equal(fs.existsSync(result.directory), false);
  assert.equal(fs.existsSync(other), true);
});
