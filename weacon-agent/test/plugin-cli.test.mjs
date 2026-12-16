import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
test('Agent exposes plugin protocol, help and offline diagnostics without weacon-cli', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-plugin-cli-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const run = args => spawnSync(process.execPath, [cli, 'plugin', ...args], {
    env: { ...process.env, HOME: home, PATH: '' }, encoding: 'utf8', timeout: 10_000,
  });
  const protocol = run(['protocol', '--json']);
  assert.equal(protocol.status, 0, protocol.stderr);
  assert.deepEqual(JSON.parse(protocol.stdout), { version: 1, providers: ['claude-code', 'codex', 'traex', 'pi'] });
  for (const action of ['install', 'status', 'doctor', 'uninstall']) {
    const help = run([action, '--help']);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /--provider/);
    assert.match(help.stdout, /--json/);
  }
  const status = run(['status', '--provider', 'codex', '--json']);
  assert.equal(status.status, 0, status.stderr);
  const [result] = JSON.parse(status.stdout);
  assert.equal(result.provider, 'codex');
  assert.equal(result.status, 'not-installed');
  assert.match(result.message, /WEACON_NOT_CONNECTED/);
  const install = run(['install', '--provider', 'codex', '--json']);
  assert.equal(install.status, 1);
  assert.match(install.stderr, /WEACON_NOT_CONNECTED/);
  assert.equal(fs.existsSync(path.join(home, '.weacon', 'weacon-cli.pid')), false);
});
