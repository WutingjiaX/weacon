import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

const exec = promisify(execFile);

test('npm queries, cache retries, installs, native probes and Codex updates survive a deleted caller cwd', {
  skip: process.platform === 'win32', timeout: 15_000,
}, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-npm-cwd-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin');
  const removed = path.join(home, 'removed');
  const globalRoot = path.join(home, 'lib/node_modules');
  const nodePty = path.join(globalRoot, '@weacon/weacon-agent/node_modules/node-pty');
  fs.mkdirSync(bin);
  fs.mkdirSync(removed);
  fs.mkdirSync(nodePty, { recursive: true });
  fs.writeFileSync(path.join(nodePty, 'index.js'), `
    require('node:fs').appendFileSync(process.env.HOME + '/calls.jsonl',
      JSON.stringify({ command: 'native', cwd: process.cwd() }) + '\\n');
  `);
  const codex = path.join(globalRoot, '@openai/codex/bin/codex.js');
  fs.mkdirSync(path.dirname(codex), { recursive: true });
  fs.writeFileSync(path.join(home, 'codex-version'), '1.2.3');
  fs.writeFileSync(codex, `#!/usr/bin/env node
const fs = require('node:fs');
const home = process.env.HOME;
const command = process.argv[2];
fs.appendFileSync(home + '/calls.jsonl', JSON.stringify({ command, cwd: process.cwd() }) + '\\n');
const version = fs.readFileSync(home + '/codex-version', 'utf8');
if (command === '--version') console.log('codex-cli ' + version);
else if (command === 'app-server') {
  const input = require('node:readline').createInterface({ input: process.stdin });
  let acknowledged = false;
  input.on('line', (line) => {
    const request = JSON.parse(line);
    if (request.method === 'initialize') {
      console.log(JSON.stringify({ id: request.id, result: { userAgent: 'weacon/' + version + ' (test)' } }));
    } else if (request.method === 'initialized') acknowledged = true;
  });
  input.on('close', () => { if (!acknowledged) process.exitCode = 1; });
} else process.exit(2);
`, { mode: 0o755 });
  fs.symlinkSync(codex, path.join(bin, 'codex'));
  fs.writeFileSync(path.join(bin, 'npm'), `#!/usr/bin/env node
const fs = require('node:fs');
const home = process.env.HOME;
const args = process.argv.slice(2);
const command = args[0];
fs.appendFileSync(home + '/calls.jsonl', JSON.stringify({ command, cwd: process.cwd() }) + '\\n');
if (command === 'view' || command === 'install') {
  const marker = home + '/retried-' + command;
  if (!fs.existsSync(marker)) {
    fs.writeFileSync(marker, '');
    console.error('No matching version found for test');
    process.exit(1);
  }
}
if (command === 'install' && args.includes('@openai/codex@1.2.4')) fs.writeFileSync(home + '/codex-version', '1.2.4');
if (command === 'ls') console.log(JSON.stringify({ dependencies: { '@weacon/weacon-agent': { version: '1.2.3' } } }));
else if (command === 'view') console.log('1.2.4');
else if (command === 'root') console.log(home + '/lib/node_modules');
else if (args.join(' ') === 'config get prefix') console.log(home);
else if (!['config', 'cache', 'install'].includes(command)) process.exit(2);
`, { mode: 0o755 });
  const source = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { getInstalledVersion, getLatestVersionOf, installAgentVersion } from ${JSON.stringify(new URL('../dist/npm.js', import.meta.url).href)};
    import { checkAgentNativeDependencies, runNpmCommand, nodePtyPolicyArgs } from ${JSON.stringify(new URL('../dist/npm-environment.js', import.meta.url).href)};
    import { ensureCodexAppServer } from ${JSON.stringify(new URL('../dist/codex-update.js', import.meta.url).href)};
    process.chdir(${JSON.stringify(removed)});
    fs.rmdirSync(${JSON.stringify(removed)});
    assert.throws(() => process.cwd(), { code: 'ENOENT' });
    assert.equal(await getInstalledVersion(), '1.2.3');
    assert.equal(await getLatestVersionOf('@weacon/weacon-cli'), '1.2.4');
    await installAgentVersion('1.2.4');
    await runNpmCommand(nodePtyPolicyArgs(), 'test native policy');
    assert.equal((await checkAgentNativeDependencies('@weacon/weacon-agent')).ok, true);
    assert.deepEqual(await ensureCodexAppServer(), { codexVersion: '1.2.4' });
  `;
  await exec(process.execPath, ['--input-type=module', '-e', source], {
    env: { ...process.env, WEACON_NPM_REGISTRY: 'https://registry.example.test', HOME: home, PATH: `${bin}:${process.env.PATH}` }, timeout: 12_000,
  });
  const calls = fs.readFileSync(path.join(home, 'calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual([...new Set(calls.filter((call) => call.command !== 'app-server').map((call) => call.cwd))], [path.join(home, '.weacon')]);
  const probe = calls.find((call) => call.command === 'app-server');
  assert.ok(probe.cwd.includes('weacon-codex-check-'));
  assert.equal(fs.existsSync(probe.cwd), false, 'the isolated Codex probe is cleaned up');
  assert.equal(calls.filter((call) => call.command === 'cache').length, 2);
  assert.ok(calls.some((call) => call.command === 'native'));
});
