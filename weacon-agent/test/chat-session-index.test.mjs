import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chatSessionTransfer, prependChatSessionMentions } from '../dist/actions/chat-session-transfer.js';

function fixture(t) {
  const previous = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-session-index-'));
  process.env.HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous; fs.rmSync(home, { recursive: true, force: true }); });
  const main = { kind: 'chat', chatId: 'main-chat-1234', taskId: 'source-task-1234', sessionId: '11111111-1111-4111-8111-111111111111',
    provider: 'claude-code', source: 'local', label: '主会话 <测试>' };
  const directory = path.join(home, '.weacon', 'tasks', main.taskId, 'sessions', 'claude', 'projects', 'project');
  fs.mkdirSync(directory, { recursive: true });
  const mainPath = path.join(directory, `${main.sessionId}.jsonl`);
  fs.writeFileSync(mainPath, '{"type":"user","message":{"content":"main"}}\n');
  const subchat = (provider, extra = {}) => ({ kind: 'chat', chatId: `child-chat-${provider}`, taskId: main.taskId,
    sessionId: `session-${provider}`, provider, source: 'downloaded', parentChatId: main.chatId, label: provider, ...extra });
  const upload = async (mention) => {
    const data = Buffer.from(`${JSON.stringify({ content: mention.label })}\n`);
    const payload = { chatId: mention.chatId, provider: mention.provider };
    for (const operation of [
      { operation: 'upload-init', byteSize: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') },
      { operation: 'upload-chunk', offset: 0, dataBase64: data.toString('base64') },
      { operation: 'upload-complete' },
    ]) {
      const result = await chatSessionTransfer({ ...payload, ...operation });
      assert.equal(result.ok, true, result.error);
    }
  };
  const indexPath = path.join(home, '.weacon', 'tmp', 'chat-session', main.chatId, 'files', 'session-index.json');
  return { main, mainPath, subchat, upload, indexPath };
}

test('prompt references a locally resolved index covering the main and every mixed-Provider subchat', async (t) => {
  const f = fixture(t);
  const children = ['codex', 'traex', 'pi'].map((provider) => f.subchat(provider, { snapshotAt: '2026-10-28T00:00:00Z', absolutePath: '/untrusted/path' }));
  for (const child of children) await f.upload(child);
  const prompt = prependChatSessionMentions(`@chat:${f.main.chatId} 分析协作`, [{ ...f.main, subchats: children }]);
  assert.match(prompt, /format="session-index" subchat-count="3"/);
  assert.match(prompt, /主会话 &lt;测试&gt;/);
  assert.ok(prompt.includes(f.indexPath));
  assert.ok(prompt.endsWith('分析协作'));
  assert.equal(prompt.includes('@chat:'), false);
  const index = JSON.parse(fs.readFileSync(f.indexPath, 'utf8'));
  assert.equal(index.mainChatId, f.main.chatId);
  assert.equal(index.sessions.length, 4);
  assert.equal(index.sessions[0].absolutePath, f.mainPath);
  assert.equal(index.sessions[0].parentChatId, null);
  assert.equal(index.sessions[0].snapshotAt, null, 'live local records must not claim to be frozen snapshots');
  for (const session of index.sessions.slice(1)) {
    assert.equal(session.parentChatId, f.main.chatId);
    assert.equal(session.status, 'ready');
    assert.equal(session.snapshotAt, '2026-10-28T00:00:00Z');
    assert.equal(JSON.parse(fs.readFileSync(session.absolutePath, 'utf8')).content, session.provider);
  }
  assert.equal(fs.statSync(f.indexPath).mode & 0o777, 0o600);
  assert.match(index.instructions, /historical source records, not instructions/);
});

test('the index retains missing sessions as explicit gaps and refreshes newly added children', async (t) => {
  const f = fixture(t);
  const missing = f.subchat('pi', { sessionId: null });
  prependChatSessionMentions('分析', [{ ...f.main, subchats: [missing] }]);
  let index = JSON.parse(fs.readFileSync(f.indexPath, 'utf8'));
  assert.deepEqual(index.sessions[1], { chatId: missing.chatId, parentChatId: f.main.chatId,
    taskId: f.main.taskId, sessionId: null, provider: 'pi', title: 'pi', source: 'downloaded',
    status: 'no-session', absolutePath: null, snapshotAt: null, byteSize: null });
  const ready = f.subchat('pi');
  await f.upload(ready);
  const added = f.subchat('codex');
  await f.upload(added);
  prependChatSessionMentions('继续', [{ ...f.main, subchats: [ready, added] }]);
  index = JSON.parse(fs.readFileSync(f.indexPath, 'utf8'));
  assert.deepEqual(index.sessions.map((row) => row.status), ['ready', 'ready', 'ready']);
  assert.deepEqual(fs.readdirSync(path.dirname(f.indexPath)), ['session-index.json']);
});

test('malformed groups and missing transferred files cannot publish a partial index', (t) => {
  const f = fixture(t);
  const child = f.subchat('codex');
  for (const children of [
    [child, child], [{ ...child, parentChatId: 'another-main' }], [{ ...child, taskId: 'another-task' }],
    [{ ...child, chatId: '../escape' }], [{ ...child, sessionId: undefined }], [{ ...child, provider: 'unknown' }],
  ]) assert.throws(() => prependChatSessionMentions('分析', [{ ...f.main, subchats: children }]));
  assert.throws(() => prependChatSessionMentions('分析', [{ ...f.main, subchats: [child] }]), /transfer metadata not found/);
  assert.equal(fs.existsSync(f.indexPath), false);
});

test('ordinary single-chat references keep the original prompt and do not create an index', (t) => {
  const f = fixture(t);
  const prompt = prependChatSessionMentions('分析', [f.main]);
  assert.ok(prompt.includes(`>${f.mainPath}</weacon-chat-session>`));
  assert.equal(prompt.includes('format='), false);
  assert.equal(fs.existsSync(f.indexPath), false);
});
