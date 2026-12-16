import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { listen, until, wsPlatform } from './ws-parity.fixture.mjs';

const exec = promisify(execFile);
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

test('real weacon-cli start --ws waits for visibility, reuses its daemon and preserves transport after Agent restart', { timeout: 40_000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-cli-ws-'));
  const agentId = randomUUID();
  fs.mkdirSync(path.join(home, '.weacon')); fs.writeFileSync(path.join(home, '.weacon', 'agent-id'), agentId);
  const f = await wsPlatform(t, agentId);
  const cliRoot = fileURLToPath(new URL('../../weacon-cli/', import.meta.url));
  const compiled = path.join(home, 'compiled-cli');
  fs.mkdirSync(compiled); fs.writeFileSync(path.join(compiled, 'package.json'), '{"type":"module"}');
  fs.symlinkSync(path.join(cliRoot, 'node_modules'), path.join(compiled, 'node_modules'));
  await exec(process.execPath, [path.join(cliRoot, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', path.join(cliRoot, 'tsconfig.json'), '--outDir', path.join(compiled, 'dist')]);
  const bin = path.join(home, 'bin'); fs.mkdirSync(bin);
  const agentEntry = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  fs.writeFileSync(path.join(bin, 'weacon-agent'), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(agentEntry)} "$@"\n`, { mode: 0o755 });
  // Prewarm stays local and deterministic; no provider/model/registry is called.
  fs.writeFileSync(path.join(bin, 'pi'), `#!/usr/bin/env node\nif(process.argv.includes('--version')) console.log('0.0.0'); else process.stdin.on('data',()=>console.log(JSON.stringify({type:'response',command:'get_state',success:true,data:{}})));\n`, { mode: 0o755 });
  const reservation = http.createServer(); const port = await listen(reservation); await new Promise((r) => reservation.close(r));
  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, WEACON_URL: f.channelUrl, WEACON_AUTH: 'binding' };
  for (const key of ['WEACON_TASK_CONTEXT_TOKEN', 'WEACON_AGENT_LOCAL_URL', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'TRAE_HOME', 'PI_CODING_AGENT_DIR']) delete env[key];
  const entry = path.join(compiled, 'dist', 'cli.js');
  const run = (args) => exec(process.execPath, [entry, ...args], { env, timeout: 20_000 });
  const statePath = path.join(home, '.weacon', 'weacon-agent-connection.json');
  const state = () => JSON.parse(fs.readFileSync(statePath, 'utf8'));
  t.after(async () => {
    try { await run(['stop', '--timeout', '5000']); }
    finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
  const args = ['start', '-b', f.channelUrl, '-p', String(port), '--control-port', '0', '--ws', '--auth', 'binding'];
  const first = await run(args); assert.match(first.stdout, /start success/);
  assert.equal(state().transport, 'reverse-ws'); assert.equal(state().state, 'visible');
  assert.deepEqual(f.snapshots.at(-1).activeChatIds, []);
  const pid = state().agentPid;
  const repeated = await run(args); assert.match(repeated.stdout, /already running/); assert.equal(state().agentPid, pid);
  await assert.rejects(run(['start']), (error) => /stop before switching/.test(error.stderr));
  process.kill(pid, 'SIGTERM');
  await until(() => { try { return state().agentPid !== pid && state().state === 'visible'; } catch { return false; } }, 12_000);
  assert.equal(state().transport, 'reverse-ws');
  assert.equal((await f.dispatch('ping')).body.result.pong, true);
});
