import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chatSearch } from '../dist/actions/chat-search.js';

function fixture(t) {
  const previousHome = process.env.HOME;
  const previousPath = process.env.PATH;
  const providerKeys = ['CODEX_HOME', 'WEACON_CLAUDE_CONFIG_DIR', 'CLAUDE_CONFIG_DIR', 'TRAE_HOME'];
  const providerEnv = providerKeys.map((key) => [key, process.env[key]]);
  for (const key of providerKeys) delete process.env[key];
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-chat-search-'));
  process.env.HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    for (const [key, value] of providerEnv) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(home, { recursive: true, force: true });
  });
  function session(provider = 'claude-code', suffix = '00000001', content = '{"tool_result":"工具字段 SECRET中文 needle"}\n') {
    const row = { chatId: `chat-${suffix}`, taskId: 'task-search-0001', sessionId: `session-${suffix}`, provider };
    const name = provider === 'claude-code' ? 'claude' : provider;
    const storage = provider === 'claude-code' ? path.join('projects', 'project') : provider === 'traex' ? path.join('cli', 'sessions', '2026', '10') : 'sessions';
    const fileName = `${provider === 'codex' || provider === 'traex' ? 'rollout-2026-' : ''}${row.sessionId}.jsonl`;
    const file = path.join(home, '.weacon', 'tasks', row.taskId, 'sessions', name, storage, fileName);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return { row, file };
  }
  return { home, session };
}
async function search(query, sessions, extra = {}) {
  const response = await chatSearch({ query, sessions: sessions.map((entry) => entry.row), ...extra });
  assert.equal(response.ok, true, JSON.stringify(response));
  assert.equal(response.result.searchVersion, 1);
  return response.result;
}

test('searches complete native files for all providers, including tool fields; never creates provider config', async (t) => {
  const { home, session } = fixture(t);
  const entries = ['claude-code', 'codex', 'traex', 'pi'].map((provider, index) => session(provider, `0000000${index}`));
  const result = await search('secret中文', entries);
  assert.equal(result.matches.length, 4);
  assert.equal(result.scannedSessions, 4);
  assert.equal(result.missingSessions, 0);
  assert.equal(result.truncated, false);
  for (const match of result.matches) { assert.equal(match.lineNumber, 1); assert.match(match.snippet, /tool_result/); }
  assert.equal(fs.existsSync(path.join(home, '.weacon', 'tasks', 'task-search-0001', 'sessions', 'codex', 'auth.json')), false);
});

test('literal Unicode and regex/shell-looking input works with rg and without rg', async (t) => {
  const { session } = fixture(t);
  const entry = session('pi', 'literal01', 'first\n{"output":"中文 [a-z].* $(pwd) -e needle\\" quote"}\n');
  for (const noRg of [false, true]) {
    if (noRg) process.env.PATH = '/does-not-exist';
    for (const query of ['[a-z].*', '$(pwd)', '-e needle', '中文', 'QUOTE']) {
      const result = await search(query, [entry]);
      assert.equal(result.matches.length, 1, query);
      assert.equal(result.matches[0].lineNumber, 2);
    }
    assert.equal((await search('a-zZ', [entry])).matches.length, 0);
  }
});

test('huge JSONL line uses bounded snippets and matches beyond first chunks and UTF-8 boundaries', async (t) => {
  const { session } = fixture(t);
  const content = `prefix\n${'x'.repeat(64 * 1024 - 8)}中文跨块needle${'y'.repeat(3 * 1024 * 1024)}\nlast needle\n`;
  const entry = session('claude-code', 'longline', content);
  for (const noRg of [false, true]) {
    if (noRg) process.env.PATH = '/does-not-exist';
    const result = await search('中文跨块needle', [entry]);
    assert.equal(result.matches.length, 1);
    assert.equal(result.matches[0].lineNumber, 2);
    assert.ok(Array.from(result.matches[0].snippet).length <= 362);
    assert.match(result.matches[0].snippet, /中文跨块needle/);
    assert.equal(result.truncated, false);
    const late = await search('last needle', [entry]);
    assert.equal(late.matches[0].lineNumber, 3);
  }
});

test('limits results per chat and globally, reports missing sessions, and scans only listed sessions', async (t) => {
  const { home, session } = fixture(t);
  const first = session('pi', 'limit001', 'needle\nneedle\nneedle\nneedle\n');
  const second = session('pi', 'limit002', 'needle\n');
  session('pi', 'unlisted', 'unlisted-secret\n');
  const result = await search('needle', [first, second]);
  assert.equal(result.matches.filter((match) => match.chatId === first.row.chatId).length, 3);
  assert.equal(result.matches.length, 4);
  assert.equal(result.truncated, true);
  assert.match(result.partialReason, /per-chat-limit/);
  const limited = await search('needle', [first, second], { limit: 1 });
  assert.equal(limited.matches.length, 1);
  assert.match(limited.partialReason, /result-limit/);
  assert.equal((await search('unlisted-secret', [first])).matches.length, 0);
  const missing = { row: { ...first.row, taskId: 'missing-task-0001', sessionId: 'missing-session-1' } };
  const absent = await search('needle', [missing]);
  assert.equal(absent.missingSessions, 1);
  assert.equal(absent.scannedSessions, 0);
  assert.equal(absent.truncated, true);
  assert.equal(fs.existsSync(path.join(home, '.weacon', 'tasks', 'missing-task-0001')), false);
});

test('rejects unsafe payloads before IO', async () => {
  const valid = { chatId: 'chat-00000001', taskId: 'task-00000001', sessionId: 'session-00000001', provider: 'pi' };
  for (const payload of [
    {}, { query: '', sessions: [] }, { query: 'x'.repeat(201), sessions: [] },
    { query: 'a\nb', sessions: [] }, { query: 'x', sessions: [{ ...valid, taskId: '../escape' }] },
    { query: 'x', sessions: [{ ...valid, provider: 'other' }] },
    { query: 'x', sessions: [valid, valid] }, { query: 'x', sessions: [valid], limit: 101 },
    { query: 'x', sessions: Array.from({ length: 401 }, (_, index) => ({ ...valid, chatId: `chat-${index.toString().padStart(8, '0')}` })) },
  ]) assert.equal((await chatSearch(payload)).ok, false, JSON.stringify(payload));
});

test('rejects symlink files, escaped directories and symlink provider homes; accepts controlled feature sessions', async (t) => {
  const { home, session } = fixture(t);
  const entry = session('pi', 'symlink1');
  const outside = path.join(home, 'outside.jsonl');
  fs.writeFileSync(outside, 'outside-secret');
  fs.rmSync(entry.file);
  fs.symlinkSync(outside, entry.file);
  const escaped = await search('outside-secret', [entry]);
  assert.equal(escaped.matches.length, 0);
  assert.equal(escaped.missingSessions, 1);
  fs.rmSync(entry.file);
  fs.writeFileSync(entry.file, 'feature-secret');
  const sessionsRoot = path.join(home, '.weacon', 'tasks', entry.row.taskId, 'sessions');
  const feature = path.join(home, '.weacon', 'feature', '1234', 'provider-sessions');
  fs.mkdirSync(path.dirname(feature), { recursive: true });
  fs.renameSync(sessionsRoot, feature);
  fs.symlinkSync(feature, sessionsRoot, 'dir');
  assert.equal((await search('feature-secret', [entry])).matches.length, 1);
  const providerRoot = path.join(feature, 'pi');
  fs.renameSync(providerRoot, path.join(home, 'outside-provider'));
  fs.symlinkSync(path.join(home, 'outside-provider'), providerRoot, 'dir');
  assert.equal((await search('feature-secret', [entry])).matches.length, 0);
});

test('legacy Claude and Codex native files retain compatibility without initializing task homes', async (t) => {
  const { home } = fixture(t);
  for (const provider of ['claude-code', 'codex', 'traex']) {
    const row = { chatId: `chat-legacy-${provider}`, taskId: 'task-legacy-001', sessionId: 'session-legacy-0001', provider };
    const root = provider === 'claude-code' ? path.join(home, '.claude', 'projects', 'project') : provider === 'codex' ? path.join(home, '.codex', 'sessions', '2026') : path.join(home, '.trae', 'cli', 'sessions', '2026');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, `${provider === 'claude-code' ? '' : 'rollout-2026-'}${row.sessionId}.jsonl`), 'legacyneedle\n');
    const result = await search('legacyneedle', [{ row }]);
    assert.equal(result.matches.length, 1, provider);
    assert.equal(fs.existsSync(path.join(home, '.weacon', 'tasks', row.taskId)), false);
  }
});

test('sparse oversized session is explicitly partial without reading it', async (t) => {
  const { session } = fixture(t);
  const entry = session('pi', 'oversize');
  fs.truncateSync(entry.file, 2 * 1024 * 1024 * 1024 + 1);
  const result = await search('needle', [entry]);
  assert.equal(result.scannedSessions, 0);
  assert.equal(result.matches.length, 0);
  assert.equal(result.truncated, true);
  assert.match(result.partialReason, /byte-limit/);
});

test('bounds concurrent requests and kills a stalled rg at the shared deadline', { skip: process.platform === 'win32' }, async (t) => {
  const { home, session } = fixture(t);
  const entry = session('pi', 'deadline');
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'rg'), '#!/bin/sh\nexec /bin/sleep 30\n', { mode: 0o700 });
  process.env.PATH = bin;
  const first = search('needle', [entry]);
  const second = search('needle', [entry]);
  const rejected = await search('needle', [entry]);
  assert.equal(rejected.scannedSessions, 0);
  assert.equal(rejected.truncated, true);
  assert.equal(rejected.partialReason, 'busy');
  for (const result of await Promise.all([first, second])) {
    assert.equal(result.truncated, true);
    assert.match(result.partialReason, /deadline/);
    assert.equal(result.scannedSessions, 0);
  }
});
