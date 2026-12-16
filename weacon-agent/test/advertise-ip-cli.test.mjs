import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';

const exec = promisify(execFile);
const agent = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

test('Agent parser publishes fatal state for invalid advertise-ip before loading its server', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-invalid-ip-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const ip of ['invalid', '::1', '0.0.0.0', '224.0.0.1']) {
    await assert.rejects(exec(process.execPath, [agent, 'start', '--auth', 'binding', '--advertise-ip', ip], {
      env: { ...process.env, HOME: home, WEACON_CLI_SUPERVISED: '1' }, timeout: 5_000,
    }), (error) => error.code === 1 && /must be a unicast IPv4/.test(error.stderr));
    const status = JSON.parse(fs.readFileSync(path.join(home, '.weacon/weacon-agent-connection.json'), 'utf8'));
    assert.equal(status.state, 'fatal');
    assert.match(status.message, /must be a unicast IPv4/);
  }
});

test('CLI passthrough invalid IP ends foreground wait and disables automatic respawn', {
  skip: process.platform === 'win32', timeout: 30_000,
}, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-passthrough-ip-'));
  const cliRoot = fileURLToPath(new URL('../../weacon-cli/', import.meta.url));
  const compiled = path.join(home, 'compiled-cli');
  fs.mkdirSync(compiled);
  fs.writeFileSync(path.join(compiled, 'package.json'), '{"type":"module"}');
  fs.symlinkSync(path.join(cliRoot, 'node_modules'), path.join(compiled, 'node_modules'));
  const entry = path.join(compiled, 'dist/cli.js');
  const bin = path.join(home, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'weacon-agent'), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(agent)} "$@"\n`, { mode: 0o755 });
  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` };
  t.after(async () => {
    try { await exec(process.execPath, [entry, 'stop', '--timeout', '2000'], { env, timeout: 6_000 }); }
    finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
  await exec(process.execPath, [path.join(cliRoot, 'node_modules/typescript/bin/tsc'), '-p', path.join(cliRoot, 'tsconfig.json'), '--outDir', path.join(compiled, 'dist')]);
  // --auth begins passthrough, so this bypasses the launcher's own IP validator.
  await assert.rejects(exec(process.execPath, [entry, 'start', '--control-port', '0',
    '--auth', 'binding', '--advertise-ip=invalid'], { env, timeout: 8_000 }),
  (error) => error.code === 1 && /start failed:.*must be a unicast IPv4/.test(error.stderr));
  await delay(3_500); // Cross the supervisor's three-second automatic respawn delay.
  const log = fs.readFileSync(path.join(home, '.weacon/weacon-cli.log'), 'utf8');
  assert.equal(log.split('spawning: weacon-agent').length - 1, 1);
  assert.match(log, /automatic respawn disabled/);
  assert.doesNotMatch(log, /respawning in 3s/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.weacon/weacon-agent-connection.json'), 'utf8')).state, 'fatal');
});
