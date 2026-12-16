import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import ts from 'typescript';
import { chatSearch } from '../../weacon-agent/dist/actions/chat-search.js';
import { sessionDownloadExport } from '../../weacon-agent/dist/actions/session-download-export.js';
import { createSessionExportService } from '../module/tasks/session-export-service.mjs';
const require = createRequire(import.meta.url);
function load(file, modules = {}) {
  const exports = {};
  const code = ts.transpileModule(fs.readFileSync(new URL(`../module/${file}.ts`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function('exports', 'require', code)(exports, name => name.startsWith('node:') ? require(name) : modules[name] ?? {});
  return exports;
}
const accessModule = load('bot-context/access'), { BotContextError } = accessModule;
const grepModule = load('bot-context/grep', { './access': accessModule });
const inputModule = load('bot-context/grep-input', { './access': accessModule });
const source = { agentId: 'agent-source', taskId: 'task-source', chatId: 'chat-source', provider: 'codex', turnId: 'turn-source' };
const query = { patterns: ['压缩'], match: 'any', role: 'visible', ignoreCase: false, order: 'desc', limit: 20 };
const msg = text => ({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text }] } });

function fixture(t, data = [{ id: 'native-a', texts: ['压缩一', '压缩二', '压缩三', '压缩四', '压缩五'] }, { id: 'native-b', texts: ['压缩另外群'] }]) {
  const oldHome = process.env.HOME, home = fs.mkdtempSync(path.join(os.tmpdir(), 'platform-bot-grep-'));
  process.env.HOME = home;
  let allowed = true, denied = new Set(), scannedHook = null;
  const calls = [], ids = [], snapshots = new Map();
  const targets = new Map(data.map(item => {
    const target = { taskId: `task-${item.id}`, chatId: `chat-${item.id}`, sessionId: `session-${item.id}`, provider: 'pi', agentId: `agent-${item.id}`,
      requirementName: `需求 ${item.id}`, groupId: `oc_${item.id}`, chatName: `对话 ${item.id}` };
    const file = path.join(home, `${item.id}.jsonl`);
    fs.writeFileSync(file, item.texts.map(text => JSON.stringify(msg(text))).join('\n'));
    return [target.chatId, { ...target, file, behavior: item.behavior }];
  }));
  const authorize = async value => { assert.deepEqual(value, source); if (!allowed) throw new BotContextError('source revoked', 403); return { source }; };
  const target = async (_access, id) => {
    if (!targets.has(id) || denied.has(id)) throw new BotContextError('target revoked', 404);
    const { file, behavior, ...identity } = targets.get(id); return identity;
  };
  const dispatch = async (agentId, action) => {
    const p = action.payload; calls.push({ type: action.type, p });
    const entry = [...targets.values()].find(t => t.agentId === agentId); assert.ok(entry);
    if (entry.behavior === 'offline') return { ok: false, status: 503, body: { ok: false, error: 'Agent offline' } };
    if (entry.behavior === 'old') return { ok: true, status: 200, body: { ok: true, result: { searchVersion: 1 } } };
    let body;
    if (action.type === 'chat-session-transfer') {
      if (p.operation === 'download-init') snapshots.set(p.exportId, p.chatId);
      if (p.operation === 'download-cleanup') snapshots.delete(p.exportId);
      body = await sessionDownloadExport(p, () => entry.file);
    } else {
      body = await chatSearch(p);
      if (!p.probe && scannedHook) await scannedHook();
    }
    return { ok: true, status: 200, body };
  };
  const deps = { authorize, load: target, dispatch, list: async (_access, options) => {
    assert.equal(options.order, 'desc');
    const entries = [...targets.values()].filter(t => !denied.has(t.chatId));
    return { ok: true, items: entries.map(t => ({ chatId: t.chatId, groupName: t.requirementName })), hasMore: false, nextCursor: null };
  } };
  const service = grepModule.createBotContextGrepService(deps);
  const init = async (q = query) => { const result = await service.init(source, q); ids.push(result.searchId); return result; };
  const finish = async id => {
    for (let i = 0; i < 400; i++) {
      const state = await service.read(source, id, false);
      if (state.status !== 'running') return service.read(source, id, true);
      await delay(5);
    }
    assert.fail('search did not finish');
  };
  t.after(async () => {
    allowed = true; denied.clear();
    await Promise.all(ids.map(id => service.cleanup(source, id).catch(() => {})));
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { service, deps, init, finish, targets, calls, snapshots, deny: id => denied.add(id), allow: value => { allowed = value; }, hook: fn => { scannedHook = fn; } };
}

test('source-side literal grep returns multiple groups, preserves per-session caps and resumes the exact snapshots', async t => {
  const f = fixture(t), started = await f.init();
  assert.equal(started.status, 'running');
  const first = await f.finish(started.searchId);
  assert.equal(first.status, 'partial');
  assert.equal(first.coverage.failedSessions, 0);
  assert.deepEqual(first.hits.map(h => h.snippet), ['压缩一', '压缩二', '压缩三', '压缩另外群']);
  assert.ok(first.hasMore); assert.ok(first.partialReasons.includes('per-session-limit'));
  for (const hit of first.hits) {
    const target = f.targets.get(hit.chatId), snapshot = await f.service.snapshot(source, hit.snapshotId, target);
    assert.equal(snapshot.exportId, hit.snapshotId);
    assert.equal(snapshot.snapshotAt, hit.snapshotAt);
    assert.ok(hit.sessionId); assert.ok(hit.provider); assert.ok(hit.location.record); assert.ok(hit.hitId);
  }
  fs.appendFileSync(f.targets.get('chat-native-a').file, `\n${JSON.stringify(msg('压缩新增内容'))}`);
  const next = await f.init({ ...query, cursor: first.nextCursor });
  const retry = await f.init({ ...query, cursor: first.nextCursor });
  assert.equal(retry.searchId, next.searchId, 'continuation retry is idempotent');
  await f.service.cleanup(source, started.searchId); // shared snapshot remains alive for next page
  const second = await f.finish(next.searchId);
  assert.deepEqual(second.hits.map(h => h.snippet), ['压缩四', '压缩五']);
  assert.equal(second.hasMore, false);
  assert.ok(second.hits.every(h => h.snapshotId === first.hits[0].snapshotId));
  assert.equal(f.calls.filter(c => c.p.operation === 'download-init' && c.p.chatId === 'chat-native-a').length, 1);
});

test('page limit continuation retains unvisited sessions and refuses changes to patterns/scope', async t => {
  const f = fixture(t), q = { ...query, limit: 1 }, first = await f.finish((await f.init(q)).searchId);
  assert.equal(first.hits.length, 1); assert.ok(first.nextCursor);
  await assert.rejects(f.init({ ...q, cursor: first.nextCursor, patterns: ['other'] }), /cursor/);
  await assert.rejects(f.service.read({ ...source, turnId: 'another-turn' }, first.searchId, true), { status: 410 });
  const all = [...first.hits]; let page = first;
  for (let i = 0; i < 10 && page.hasMore; i++) {
    page = await f.finish((await f.init({ ...q, cursor: page.nextCursor })).searchId); all.push(...page.hits);
  }
  assert.deepEqual(all.map(h => h.snippet), ['压缩一', '压缩二', '压缩三', '压缩四', '压缩五', '压缩另外群']);
  assert.equal(new Set(all.map(h => h.hitId)).size, 6);
});

test('offline and old Agents are explicit failures; good sources still produce hits and probes never contain user patterns', async t => {
  const f = fixture(t, [{ id: 'good-source', texts: ['压缩成功'] }, { id: 'offline-source', texts: ['x'], behavior: 'offline' }, { id: 'old-source', texts: ['x'], behavior: 'old' }]);
  const result = await f.finish((await f.init()).searchId);
  assert.equal(result.status, 'partial'); assert.equal(result.hits.length, 1); assert.equal(result.coverage.failedSessions, 2);
  assert.deepEqual(new Set(result.failures.map(f => f.reason)), new Set(['agent-offline', 'unsupported-agent']));
  assert.ok(f.calls.filter(c => c.p.probe).every(c => c.p.patterns[0] === 'weacon-grep-probe'));
  assert.ok(!f.calls.some(c => c.p.chatId === 'chat-old-source' && c.p.patterns?.includes('压缩')));
});

test('cached results and snapshot lookup recheck current target/source authorization and reject identity mismatch', async t => {
  const f = fixture(t), result = await f.finish((await f.init()).searchId), hit = result.hits[0];
  await assert.rejects(f.service.snapshot(source, hit.snapshotId, { ...f.targets.get(hit.chatId), sessionId: 'other-native' }), { status: 409 });
  f.deny(hit.chatId);
  await assert.rejects(f.service.read(source, result.searchId, true), { status: 404 });
  await assert.rejects(f.service.snapshot(source, hit.snapshotId, f.targets.get(hit.chatId)), { status: 404 });
  f.allow(false);
  await assert.rejects(f.service.read(source, result.searchId, false), { status: 403 });
});

test('revocation during a source scan never publishes its snippets', async t => {
  const f = fixture(t); f.hook(() => f.allow(false));
  const start = await f.init();
  await delay(300);
  await assert.rejects(f.service.read(source, start.searchId, true), { status: 403 });
  f.allow(true);
  const result = await f.finish(start.searchId);
  assert.equal(result.status, 'failed'); assert.deepEqual(result.hits, []);
});

test('expired jobs report 410, never silently create fresh snapshots', async t => {
  const f = fixture(t), result = await f.finish((await f.init()).searchId), now = Date.now;
  try {
    Date.now = () => now() + 16 * 60_000;
    await assert.rejects(f.service.read(source, result.searchId, true), { status: 410 });
    await assert.rejects(f.service.snapshot(source, result.hits[0].snapshotId, f.targets.get(result.hits[0].chatId)), { status: 410 });
  } finally { Date.now = now; }
  await delay(20);
});

test('Bot API selects the same grep export for native session download without preparing another snapshot', async t => {
  const f = fixture(t), result = await f.finish((await f.init()).searchId), hit = result.hits[0];
  const api = load('bot-context/api', {
    '../agents/registry': { getAgent: async () => ({ owner_sso_id: 'owner', device_type: 'devbox' }), dispatchAction: f.deps.dispatch },
    '../devbox/keys': { authenticateBoundAgent: async () => ({ ok: true, ownerSsoId: 'owner' }) },
    '../tasks/providers': { isChatProvider: p => ['codex', 'pi'].includes(p) },
    '../tasks/session-export-service.mjs': { createSessionExportService },
    './access': { ...accessModule, authorizeBotContextSource: f.deps.authorize, loadBotContextSession: f.deps.load,
      resolveBotContextSession: async (a, sessionId, provider, chatId) => {
        assert.equal(sessionId, hit.sessionId); assert.equal(provider, hit.provider); assert.equal(chatId, hit.chatId);
        return f.deps.load(a, chatId);
      } },
    './grep': { botContextGrep: f.service }, './grep-input': inputModule,
  });
  const { agentId, ...sourceContext } = source;
  const response = await api.handleBotContextRequest(new Request('http://weacon/bot-context', { method: 'POST', headers: { authorization: 'Bearer binding' },
    body: JSON.stringify({ operation: 'export-init', agentId, sourceContext, chatId: hit.chatId, sessionId: hit.sessionId, provider: hit.provider, snapshotId: hit.snapshotId }) }));
  assert.equal(response.status, 200);
  const descriptor = await response.json();
  assert.equal(descriptor.exportId, hit.snapshotId); assert.equal(descriptor.sessionId, hit.sessionId);
  assert.equal(f.calls.filter(c => c.p.operation === 'download-init' && c.p.chatId === hit.chatId).length, 1);
});

test('active snapshot downloads renew retention beyond the original search expiry', async t => {
  const f = fixture(t), result = await f.finish((await f.init()).searchId), hit = result.hits[0], now = Date.now;
  try {
    Date.now = () => now() + 14 * 60_000;
    f.service.retainSnapshot({ ...source, provider: 'codex' }, hit.snapshotId);
    Date.now = () => now() + 16 * 60_000;
    assert.equal((await f.service.snapshot(source, hit.snapshotId, f.targets.get(hit.chatId))).exportId, hit.snapshotId);
    Date.now = () => now() + 30 * 60_000;
    await assert.rejects(f.service.snapshot(source, hit.snapshotId, f.targets.get(hit.chatId)), { status: 410 });
  } finally { Date.now = now; }
  await delay(20);
});

test('cleanup fences a download-init that reaches the source after cancellation', async t => {
  const f = fixture(t, [{ id: 'late-source', texts: ['压缩迟到任务'] }]);
  const dispatch = f.deps.dispatch;
  let entered, release, finished;
  const enqueued = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const settled = new Promise(resolve => { finished = resolve; });
  let exportId;
  f.deps.dispatch = async (agentId, action, options) => {
    if (action.type === 'chat-session-transfer' && action.payload.operation === 'download-init') {
      exportId = action.payload.exportId; entered(); await blocked;
      const result = await dispatch(agentId, action, options); finished(result); return result;
    }
    return dispatch(agentId, action, options);
  };
  const job = await f.init(); await enqueued;
  assert.equal((await f.service.cleanup(source, job.searchId)).status, 'cancelled');
  release();
  const late = await settled;
  assert.equal(late.body.ok, false); assert.match(late.body.error, /cancelled/);
  const target = [...f.targets.values()][0];
  const state = await sessionDownloadExport({ ...target, exportId, operation: 'download-status' }, () => target.file);
  assert.equal(state.ok, false); assert.match(state.error, /cancelled/);
  const dir = path.join(process.env.HOME, '.weacon/tmp/session-downloads', exportId);
  assert.deepEqual(fs.readdirSync(dir), ['state.json']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'state.json'))).status, 'cancelled');
  assert.ok(f.calls.some(c => c.p.operation === 'download-cleanup' && c.p.revoke === true));
});
