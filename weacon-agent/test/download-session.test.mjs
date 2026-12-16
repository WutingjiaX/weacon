import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { parseSessionUrl, runSessionDownloads } from '../dist/download-session.js';

const taskId = 'task-download-cli';
const chatId = 'chat-download-cli';
const contents = Buffer.from('{"type":"event","text":"session data"}\n'.repeat(50000));
const sha256 = crypto.createHash('sha256').update(contents).digest('hex');

async function fixture(t, options = {}) {
  const output = fs.mkdtempSync(new URL('../.download-session-test-', import.meta.url));
  const states = new Map();
  const calls = [];
  let disconnected = false;
  let expired = false;
  const server = http.createServer(async (req, res) => {
    calls.push({ method: req.method, url: req.url, range: req.headers.range });
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.headers.authorization, undefined);
    const url = new URL(req.url, 'http://test');
    const json = (body, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && url.pathname.endsWith('/chat-session-exports')) {
      const id = url.searchParams.get('sessionId');
      if (id === 'ambiguous-native') return json({ ok: false, error: 'session ID matches multiple Chats; use a Weacon Chat URL' }, 409);
      if (id !== 'session-cli-test' && id !== chatId) return json({ ok: false, error: 'session not found' }, 404);
      return json({ ok: true, taskId, chatId, provider: 'codex',
        sessionId: options.wrongLookup ? 'unrelated-native' : 'session-cli-test' });
    }
    if (req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const input = JSON.parse(body);
      if (input.chatId === 'missing-chat-123') return json({ ok: false, error: 'chat not found' }, 404);
      const exportId = crypto.randomUUID();
      const state = { ok: true, exportId, provider: 'codex', sessionId: options.changedSession ? 'changed-native' : 'session-cli-test',
        status: 'preparing', byteSize: contents.length, sha256, snapshotAt: new Date().toISOString() };
      states.set(exportId, state);
      return json(state, 202);
    }
    const id = url.pathname.split('/')[5];
    if (req.method === 'DELETE') { states.delete(id); return json({ ok: true }); }
    const state = states.get(id);
    if (!state) return json({ ok: false, error: 'export expired' }, 410);
    if (!url.pathname.endsWith('/file')) {
      return json({ ...state, status: options.pending ? 'preparing' : 'ready', sha256: options.badHash ? '0'.repeat(64) : sha256 });
    }
    if (options.expire && !expired) { expired = true; return json({ ok: false, error: 'export expired' }, 410); }
    const offset = req.headers.range ? Number(/^bytes=(\d+)-$/.exec(req.headers.range)[1]) : 0;
    const useOffset = options.ignoreRange ? 0 : offset;
    res.writeHead(useOffset > 0 ? 206 : 200, {
      'Content-Type': 'application/x-ndjson',
      'Content-Length': String(contents.length - useOffset),
      'X-Weacon-Session-SHA256': options.badHash ? '0'.repeat(64) : sha256,
      'X-Weacon-Session-Bytes': String(contents.length),
      ...(useOffset ? { 'Content-Range': `bytes ${useOffset}-${contents.length - 1}/${contents.length}` } : {}),
    });
    if (options.slow) {
      res.write(contents.subarray(0, 128 * 1024));
    } else if (options.disconnect && !disconnected) {
      disconnected = true;
      res.write(contents.subarray(0, 128 * 1024), () => setTimeout(() => res.destroy(), 20));
    } else res.end(contents.subarray(useOffset));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(output, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}/weacon`;
  return { output, calls, states, base, url: `${base}/tasks?task=${taskId}&chat=${chatId}` };
}

function cli(args, env = {}, legacy = false, detached = false) {
  const entry = fileURLToPath(new URL(legacy ? '../../weacon-cli/dist/cli.js' : '../dist/cli.js', import.meta.url));
  const child = spawn(process.execPath, [entry, 'download-session', ...args], {
    cwd: new URL('..', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'], detached,
    env: { ...process.env, ...env },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (data) => { stdout += data; });
  child.stderr.on('data', (data) => { stderr += data; });
  return { child, result: once(child, 'close').then(([code]) => ({ code, stdout, stderr })) };
}

function compatibilityEnv(f) {
  const bin = path.join(f.output, 'bin');
  fs.mkdirSync(bin);
  const entry = new URL('../dist/cli.js', import.meta.url);
  fs.writeFileSync(path.join(bin, 'weacon-agent'), `#!${process.execPath}\nprocess.argv[1] = ${JSON.stringify(fileURLToPath(entry))};\nimport(${JSON.stringify(pathToFileURL(fileURLToPath(entry)).href)});\n`, { mode: 0o700 });
  return { PATH: bin, HOME: f.output, WEACON_AGENT_LOCAL_URL: 'http://127.0.0.1:1', WEACON_TASK_CONTEXT_TOKEN: 'expired' };
}

test('legacy CLI delegates real downloads to Agent and preserves partial-success manifests', async t => {
  const f = await fixture(t, { disconnect: true });
  const result = await cli(['--session-id', 'session-cli-test', '--session-id', 'unknown-native',
    '--weacon-url', f.base, '--output', f.output, '--json'], compatibilityEnv(f), true).result;
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const manifest = JSON.parse(result.stdout);
  assert.equal(manifest.succeeded, 1);
  assert.equal(manifest.failed, 1);
  assert.deepEqual(fs.readFileSync(manifest.items[0].path), contents);
  assert.equal(manifest.items[1].requestedSessionId, 'unknown-native');
  assert.equal(f.states.size, 0);
  assert.equal(fs.existsSync(path.join(f.output, '.weacon', 'weacon-cli.pid')), false);
});

test('legacy CLI forwards cancellation through Agent and cleans the public export', async t => {
  const f = await fixture(t, { pending: true });
  const invocation = cli(['--url', f.url, '--output', f.output, '--json'], compatibilityEnv(f), true);
  for (let n = 0; !f.states.size && n < 300; n++) await delay(10);
  assert.equal(f.states.size, 1);
  invocation.child.kill('SIGINT');
  const result = await invocation.result;
  assert.equal(result.code, 130, result.stderr);
  assert.equal(f.states.size, 0);
  assert.match(JSON.parse(result.stdout).items[0].error, /cancelled/);
});

test('foreground Ctrl+C preserves the manifest and cleans remote exports and partial downloads', {
  skip: process.platform === 'win32', timeout: 15_000,
}, async t => {
  for (const options of [{ pending: true }, { slow: true }]) {
    const f = await fixture(t, options);
    const invocation = cli(['--url', f.url, '--output', f.output, '--json'], compatibilityEnv(f), true, true);
    const started = () => f.calls.some(call => options.slow ? call.url.includes('/file?')
      : call.method === 'GET' && call.url.includes('/chat-session-exports/'));
    for (let n = 0; !started() && n < 300; n++) await delay(10);
    assert.ok(started());
    process.kill(-invocation.child.pid, 'SIGINT');
    const result = await invocation.result;
    assert.equal(result.code, 130, result.stderr);
    const manifest = JSON.parse(result.stdout);
    assert.match(manifest.items[0].error, /cancelled/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(manifest.directory, 'manifest.json'), 'utf8')), manifest);
    assert.equal(f.states.size, 0);
    assert.ok(f.calls.some(call => call.method === 'DELETE'));
    assert.equal(fs.readdirSync(manifest.directory, { recursive: true }).some(name => name.endsWith('.part')), false);
  }
});

test('download help and public downloads never load broken PTY native dependencies', async t => {
  const f = await fixture(t);
  const preload = path.join(f.output, 'broken-pty.cjs');
  // Fail at the actual native-module boundary rather than changing installed files.
  fs.writeFileSync(preload, `const Module = require('node:module');
const load = Module._extensions['.node'];
Module._extensions['.node'] = (module, file) => {
  if (file.includes('node-pty')) throw new Error('SIMULATED_PTY_ABI_MISMATCH');
  return load(module, file);
};\n`);
  const env = { NODE_OPTIONS: `--require=${preload}`, HOME: f.output };
  const help = await cli(['--help'], env).result;
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /--session-id/);
  for (const legacy of [false, true]) {
    const invocationEnv = { ...env, ...(legacy ? compatibilityEnv(f) : {}) };
    const result = await cli(['--session-id', 'session-cli-test', '--weacon-url', f.base,
      '--output', f.output, '--json'], invocationEnv, legacy).result;
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.deepEqual(fs.readFileSync(JSON.parse(result.stdout).items[0].path), contents);
    assert.equal(f.states.size, 0);
  }
});

test('parses root/custom prefixes and rejects ambiguous or malformed links', () => {
  assert.equal(parseSessionUrl(`https://host/custom/weacon/tasks/?task=${taskId}&chat=${chatId}`).platform, 'https://host/custom/weacon');
  assert.equal(parseSessionUrl(`https://host/tasks?task=${taskId}&chat=${chatId}`).platform, 'https://host');
  for (const input of [
    'not a URL', `ftp://host/tasks?task=${taskId}&chat=${chatId}`,
    `https://user:pass@host/tasks?task=${taskId}&chat=${chatId}`,
    `https://host/tasks?task=${taskId}&task=another-task&chat=${chatId}`,
    `https://host/tasks?task=${taskId}`, `https://host/other?task=${taskId}&chat=${chatId}`,
  ]) assert.throws(() => parseSessionUrl(input));
});

test('CLI batches URL/file inputs, deduplicates, preserves successes and exits nonzero for failures', async (t) => {
  const f = await fixture(t);
  const list = path.join(f.output, 'urls.txt');
  fs.writeFileSync(list, `# comment\n\n${f.url}\n${f.url.replace(chatId, 'missing-chat-123')}\ninvalid URL\n`);
  const result = await cli(['--url', f.url, '--url-file', list, '-o', f.output, '--json']).result;
  assert.equal(result.code, 1, result.stderr);
  const manifest = JSON.parse(result.stdout);
  assert.equal(manifest.succeeded, 1);
  assert.equal(manifest.failed, 2);
  assert.equal(manifest.items.length, 3);
  assert.deepEqual(fs.readFileSync(manifest.items[0].path), contents);
  assert.equal(fs.statSync(manifest.items[0].path).mode & 0o777, 0o600);
  assert.equal(fs.statSync(manifest.directory).mode & 0o777, 0o700);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(manifest.directory, 'manifest.json'), 'utf8')), manifest);
  assert.equal(f.states.size, 0);
});

test('native IDs download through the same anonymous export/Range protocol without a local Agent or valid Task token', async (t) => {
  const f = await fixture(t, { disconnect: true });
  for (const explicit of [true, false]) {
    const args = ['--session-id', 'session-cli-test', '--output', f.output, '--json'];
    if (explicit) args.push('--weacon-url', f.base);
    const result = await cli(args, { WEACON_URL: explicit ? '' : f.base,
      WEACON_AGENT_LOCAL_URL: 'http://127.0.0.1:1', WEACON_TASK_CONTEXT_TOKEN: 'expired', WEACON_AUTH: 'unused' }).result;
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const manifest = JSON.parse(result.stdout);
    assert.equal(manifest.succeeded, 1); assert.equal(manifest.failed, 0);
    assert.equal(manifest.items[0].requestedSessionId, 'session-cli-test');
    assert.equal(manifest.items[0].url, f.url);
    assert.equal(manifest.items[0].chatId, chatId); assert.equal(manifest.items[0].taskId, taskId);
    assert.deepEqual(fs.readFileSync(manifest.items[0].path), contents);
    assert.equal(f.states.size, 0);
  }
  assert.ok(f.calls.some((call) => call.url.endsWith('?sessionId=session-cli-test')));
  assert.ok(f.calls.some((call) => /^bytes=[1-9]/.test(call.range ?? '')));
});

test('URL and native ID aliases share one download; failures retain the requested ID and other successes', async (t) => {
  const f = await fixture(t);
  const result = await cli(['--url', f.url, '--session-id', 'session-cli-test', '--session-id', 'session-cli-test',
    '--session-id', 'ambiguous-native', '--session-id', 'unknown-native', '--weacon-url', f.base,
    '--output', f.output, '--json']).result;
  assert.equal(result.code, 1, result.stderr);
  const manifest = JSON.parse(result.stdout);
  assert.equal(manifest.succeeded, 1); assert.equal(manifest.failed, 2);
  assert.deepEqual(fs.readFileSync(manifest.items[0].path), contents);
  assert.equal(manifest.items[1].requestedSessionId, 'ambiguous-native');
  assert.match(manifest.items[1].error, /multiple Chats/);
  assert.equal(f.calls.filter((call) => call.method === 'POST').length, 1);
});

test('invalid session IDs or platform addresses fail without consulting local runtime state', async (t) => {
  const f = await fixture(t);
  for (const [id, base] of [['../native', f.base], ['session-cli-test', ''],
    ['session-cli-test', 'file:///tmp/weacon'], ['session-cli-test', 'https://user:pass@host/weacon']]) {
    const result = await cli(['--session-id', id, '--weacon-url', base, '--output', f.output, '--json'], { WEACON_URL: '' }).result;
    assert.equal(result.code, 1); assert.equal(JSON.parse(result.stdout).failed, 1);
  }
  assert.deepEqual(f.calls, []);
});

test('wrong lookup identity or a changed native session never publishes an incorrect file', async (t) => {
  for (const options of [{ wrongLookup: true }, { changedSession: true }]) await t.test(JSON.stringify(options), async (t) => {
    const f = await fixture(t, options);
    const result = await cli(['--session-id', 'session-cli-test', '--weacon-url', f.base,
      '--output', f.output, '--json']).result;
    assert.equal(result.code, 1);
    const manifest = JSON.parse(result.stdout);
    assert.equal(manifest.succeeded, 0); assert.equal(manifest.failed, 1);
    assert.equal(f.states.size, 0);
    assert.equal(fs.readdirSync(manifest.directory, { recursive: true }).some((name) => name.endsWith('.jsonl') || name.endsWith('.part')), false);
    if (options.wrongLookup) assert.equal(f.calls.some((call) => call.method === 'POST'), false);
  });
});

test('resumes an interrupted response against the same snapshot', async (t) => {
  const f = await fixture(t, { disconnect: true });
  const manifest = await runSessionDownloads({ url: [f.url], output: f.output, json: true });
  assert.equal(manifest.failed, 0, JSON.stringify(manifest.items));
  assert.ok(f.calls.some((call) => /^bytes=[1-9]\d*-$/.test(call.range ?? '')));
  assert.equal(f.calls.filter((call) => call.method === 'POST').length, 1);
  assert.deepEqual(fs.readFileSync(manifest.items[0].path), contents);
});

test('restarts safely when a server ignores Range or the snapshot expires', async (t) => {
  for (const options of [{ disconnect: true, ignoreRange: true }, { expire: true }]) {
    await t.test(JSON.stringify(options), async (t) => {
      const f = await fixture(t, options);
      const manifest = await runSessionDownloads({ url: [f.url], output: f.output, json: true });
      assert.equal(manifest.failed, 0, JSON.stringify(manifest.items));
      assert.deepEqual(fs.readFileSync(manifest.items[0].path), contents);
      if (options.expire) assert.equal(f.calls.filter((call) => call.method === 'POST').length, 2);
    });
  }
});

test('checksum mismatch leaves no final session or partial file', async (t) => {
  const f = await fixture(t, { badHash: true });
  const manifest = await runSessionDownloads({ url: [f.url], output: f.output, json: true });
  assert.equal(manifest.failed, 1);
  assert.match(manifest.items[0].error, /checksum mismatch/);
  const files = fs.readdirSync(manifest.directory, { recursive: true });
  assert.equal(files.some((file) => file.endsWith('session.jsonl') || file.endsWith('.part')), false);
  assert.equal(f.states.size, 0);
});

test('omitted and blank output download successfully into separate system temporary batches', async (t) => {
  const f = await fixture(t);
  const temporary = path.join(f.output, 'system-tmp');
  fs.mkdirSync(temporary);
  const directories = new Set();
  for (const output of [undefined, '', '   ']) {
    const args = ['--url', f.url, '--json'];
    if (output !== undefined) args.push('--output', output);
    const result = await cli(args, { TMPDIR: temporary }).result;
    assert.equal(result.code, 0, result.stderr);
    const manifest = JSON.parse(result.stdout);
    assert.equal(manifest.succeeded, 1);
    assert.equal(manifest.failed, 0);
    assert.equal(path.dirname(manifest.directory), temporary);
    assert.deepEqual(fs.readFileSync(manifest.items[0].path), contents);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(manifest.directory, 'manifest.json'), 'utf8')), manifest);
    directories.add(manifest.directory);
  }
  assert.equal(directories.size, 3);
  assert.equal(f.states.size, 0);
});

test('rejects invalid concurrency and missing input with an explicit output', async (t) => {
  const f = await fixture(t);
  for (const [args, message] of [
    [['--concurrency', '0', '--url', f.url], /--concurrency must be a positive integer/],
    [[], /provide --url or --url-file/],
  ]) {
    const result = await cli([...args, '--output', f.output, '--json']).result;
    assert.equal(result.code, 2, result.stderr);
    assert.match(JSON.parse(result.stdout).error, message);
  }
  assert.deepEqual(f.calls, []);
  assert.deepEqual(fs.readdirSync(f.output), []);
});

test('keeps repeated downloads in separate batches under the explicit Task output without touching tmp', async (t) => {
  const f = await fixture(t);
  const temporary = path.join(f.output, 'system-tmp');
  fs.mkdirSync(temporary);
  const output = path.join(f.output, 'tasks', 'current-task', 'downloads', 'sessions');
  const manifests = [];
  for (let n = 0; n < 2; n++) {
    const result = await cli(['--url', f.url, '--output', output, '--json'], { TMPDIR: temporary }).result;
    assert.equal(result.code, 0, result.stderr);
    const manifest = JSON.parse(result.stdout);
    assert.equal(path.dirname(manifest.directory), output);
    assert.deepEqual(fs.readFileSync(manifest.items[0].path), contents);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(manifest.directory, 'manifest.json'), 'utf8')), manifest);
    assert.equal(fs.readdirSync(manifest.directory, { recursive: true }).some((file) => file.endsWith('.part')), false);
    manifests.push(manifest);
  }
  assert.notEqual(manifests[0].directory, manifests[1].directory);
  assert.deepEqual(fs.readFileSync(manifests[0].items[0].path), contents);
  assert.deepEqual(fs.readdirSync(temporary), []);
});

test('fails on an invalid output directory without falling back to tmp or requesting exports', async (t) => {
  const f = await fixture(t);
  const temporary = path.join(f.output, 'system-tmp');
  fs.mkdirSync(temporary);
  const output = path.join(f.output, 'regular-file');
  fs.writeFileSync(output, 'keep');
  const result = await cli(['--url', f.url, '--output', output, '--json'], { TMPDIR: temporary }).result;
  assert.equal(result.code, 2, result.stderr);
  assert.equal(JSON.parse(result.stdout).ok, false);
  assert.equal(fs.readFileSync(output, 'utf8'), 'keep');
  assert.deepEqual(f.calls, []);
  assert.deepEqual(fs.readdirSync(temporary), []);
});

test('Ctrl+C stops polling, cleans the remote export, and exits 130', async (t) => {
  const f = await fixture(t, { pending: true });
  const invocation = cli(['--url', f.url, '-o', f.output, '--json']);
  for (let n = 0; !f.states.size && n < 200; n++) await delay(10);
  assert.equal(f.states.size, 1);
  invocation.child.kill('SIGINT');
  const result = await invocation.result;
  assert.equal(result.code, 130, result.stderr);
  assert.equal(f.states.size, 0);
  assert.match(JSON.parse(result.stdout).items[0].error, /cancelled/);
});

test('cancelling an active body read removes partial files and the remote export', async (t) => {
  const f = await fixture(t, { slow: true });
  const abort = new AbortController();
  const pending = runSessionDownloads({ url: [f.url], output: f.output, json: true }, abort.signal);
  for (let n = 0; !f.calls.some((call) => call.url.includes('/file?')) && n < 200; n++) await delay(10);
  await delay(20);
  abort.abort();
  const manifest = await pending;
  assert.equal(manifest.failed, 1);
  assert.match(manifest.items[0].error, /cancelled/);
  assert.equal(fs.readdirSync(manifest.directory, { recursive: true }).some((file) => file.endsWith('.part')), false);
  assert.equal(f.states.size, 0);
});
