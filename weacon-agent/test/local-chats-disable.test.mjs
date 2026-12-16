import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { hookSource } from '../dist/local-chats/hook-resource.js';
import { configureHome, configFile, fingerprint, homeRegistrations, localChatsRoot } from '../dist/local-chats/store.js';

const runtimeUrl = new URL('../dist/local-chats/runtime.js', import.meta.url).href;
function restartProcessor() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `const runtime = await import(${JSON.stringify(runtimeUrl)}); await runtime.wakeLocalChats();`], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let error = ''; child.stderr.on('data', (chunk) => { error += chunk; });
    child.on('error', reject);
    child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(error || `processor exited ${code}`)));
  });
}

test('revocation fences prepared retries and offline uninstall survives resident Agent restart', async (t) => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-local-disable-'));
  const previous = { HOME: process.env.HOME, WEACON_URL: process.env.WEACON_URL, WEACON_AUTH: process.env.WEACON_AUTH };
  process.env.HOME = temporary; process.env.WEACON_AUTH = 'disable-test-binding';
  const requests = [];
  let rejectNext = false;
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    assert.equal(req.headers.authorization, 'Bearer disable-test-binding');
    requests.push(JSON.parse(body));
    if (rejectNext) { rejectNext = false; res.writeHead(503); res.end('{}'); return; }
    res.end(JSON.stringify({ ok: true, folderId: 'folder_disable', taskId: 'task_disable', chatId: 'chat_disable' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.WEACON_URL = `http://127.0.0.1:${server.address().port}`;
  const providerHome = path.join(temporary, 'codex-home');
  const cwd = path.join(temporary, 'workspace'); fs.mkdirSync(cwd);
  const sessionId = randomUUID();
  const file = path.join(providerHome, 'sessions', `rollout-${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    { type: 'session_meta', payload: { id: sessionId, cwd, source: 'cli' } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'private first query' } },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n');
  const hook = path.join(temporary, 'hook.cjs'); fs.writeFileSync(hook, hookSource);
  const invoke = () => {
    const result = spawnSync(process.execPath, [hook, '--provider', 'codex', '--event', 'UserPromptSubmit', '--provider-home', providerHome], {
      env: { ...process.env, WEACON_TASK_CONTEXT_TOKEN: '', WEACON_MANAGED_SESSION: '' }, input: JSON.stringify({ session_id: sessionId, cwd, transcript_path: file }), encoding: 'utf8',
    }); assert.equal(result.status, 0);
  };
  const queue = () => fs.readdirSync(path.join(localChatsRoot(), 'queue')).filter((entry) => entry.endsWith('.json'));
  const root = path.join(temporary, '.weacon', 'plugins');
  const markerFile = path.join(root, `codex-${createHash('sha256').update(providerHome).digest('hex').slice(0, 16)}.json`);
  const marker = () => ({ managedBy: 'weacon-cli-plugin', version: 1, provider: 'codex', providerHome, bindingFingerprint: fingerprint(), disabled: true });
  const writeMarker = (value) => { fs.mkdirSync(root, { recursive: true, mode: 0o700 }); fs.writeFileSync(markerFile, JSON.stringify(value), { mode: 0o600 }); };
  try {
    await t.test('confirmed online disable rejects an already prepared 503 retry without another HTTP request', async () => {
      configureHome('codex', providerHome, true); invoke(); rejectNext = true; await restartProcessor();
      assert.equal(requests.length, 1); assert.equal(queue().length, 1);
      assert.equal(JSON.parse(fs.readFileSync(path.join(localChatsRoot(), 'queue', queue()[0]), 'utf8')).payload.firstQuery, 'private first query');
      configureHome('codex', providerHome, false);
      await restartProcessor();
      assert.equal(requests.length, 1); assert.equal(queue().length, 0);
      const receipts = fs.readdirSync(path.join(localChatsRoot(), 'rejected')).map((name) => fs.readFileSync(path.join(localChatsRoot(), 'rejected', name), 'utf8'));
      assert.ok(receipts.every((value) => !value.includes('private first query')));
    });
    await t.test('offline private uninstall marker rejects prepared retries after restart', async () => {
      configureHome('codex', providerHome, true); invoke(); rejectNext = true; await restartProcessor();
      assert.equal(requests.length, 2); assert.equal(queue().length, 1);
      writeMarker(marker());
      assert.ok(JSON.parse(fs.readFileSync(configFile(), 'utf8')).some((row) => row.providerHome === providerHome));
      assert.equal(homeRegistrations().length, 0);
      await restartProcessor();
      assert.equal(requests.length, 2); assert.equal(queue().length, 0);
    });
    await t.test('offline uninstall stops native tail and rejects raw Hook backlog after restart', async () => {
      fs.unlinkSync(markerFile); configureHome('codex', providerHome, true); invoke(); await restartProcessor();
      const count = requests.length;
      writeMarker(marker());
      fs.appendFileSync(file, `${JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } })}\n`);
      invoke(); assert.equal(queue().length, 1);
      await restartProcessor(); await restartProcessor();
      assert.equal(requests.length, count); assert.equal(queue().length, 0);
      assert.equal(homeRegistrations().length, 0);
      fs.unlinkSync(markerFile);
      await restartProcessor();
      assert.ok(requests.length > count); // Explicit reinstall/removal of the tombstone can resume collection.
    });
    await t.test('only the exact owned private compatible marker revokes its matching binding', () => {
      const current = marker();
      for (const changed of [ { ...current, bindingFingerprint: 'another-binding' }, { ...current, provider: 'claude-code' }, { ...current, providerHome: `${providerHome}-other` }, { ...current, version: 2 }, { ...current, disabled: undefined } ]) {
        writeMarker(changed); assert.equal(homeRegistrations().length, 1);
      }
      writeMarker(current); assert.equal(homeRegistrations().length, 0);
      fs.chmodSync(markerFile, 0o644); assert.equal(homeRegistrations().length, 1); fs.chmodSync(markerFile, 0o600);
      fs.renameSync(markerFile, `${markerFile}.actual`); fs.symlinkSync(`${markerFile}.actual`, markerFile);
      assert.equal(homeRegistrations().length, 1);
      fs.unlinkSync(markerFile); fs.unlinkSync(`${markerFile}.actual`);
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});
