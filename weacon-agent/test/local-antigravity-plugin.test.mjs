import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { runAntigravityLocalPlugin, writeAntigravityLocalPlugin } from '../dist/antigravity/local-plugin.js';
import { fingerprint } from '../dist/local-chats/store.js';
import { publishLocalControl } from '../dist/local-control.js';

const pluginName = 'weacon-local-terminal';
const serverKey = 'weacon_local_agent';
const mcpConfig = 'mcp_config.json';
const launchScript = path.join('scripts', 'observe.mjs');

async function readObject(file) { return JSON.parse(await fs.readFile(file, 'utf8')); }
async function writeObject(file, value) { await fs.writeFile(file, JSON.stringify(value)); }

async function assertToolsVisible(directory) {
  const { command, args } = (await readObject(path.join(directory, mcpConfig))).mcpServers[serverKey];
  const env = { ...process.env };
  for (const key of ['WEACON_MANAGED_SESSION', 'WEACON_TASK_CONTEXT_TOKEN', 'WEACON_CHAT_ID', 'WEACON_TASK_ID']) delete env[key];
  const result = spawnSync(command, args, { encoding: 'utf8', env, timeout: 5000,
    input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })}\n` });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.deepEqual(JSON.parse(result.stdout).result.tools.map(({ name }) => name), ['list', 'start', 'status', 'read']);
}

test('Antigravity generated configuration starts the real stdio tool server', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'weacon-agy-mcp-test-'));
  try {
    await writeAntigravityLocalPlugin(temp, path.join(temp, 'provider-home'));
    await assertToolsVisible(temp);
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

test('Antigravity reinstall repairs old Weacon arguments and launchers while preserving user edits and native state', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'weacon-agy-repair-test-'));
  const installed = path.join(temp, '.gemini', 'config', 'plugins', pluginName);
  const providerHome = path.join(temp, '.gemini', 'antigravity-cli');
  const fixture = path.join(temp, 'agy');
  const registry = path.join(temp, 'plugin-registry.json');
  const nativeCalls = path.join(temp, 'native-calls.jsonl');
  const statusChanges = [];
  const envKeys = ['HOME', 'WEACON_ANTIGRAVITY_CLI', 'AGY_TEST_REGISTRY', 'AGY_TEST_NATIVE_CALLS'];
  const priorEnv = envKeys.map((key) => [key, process.env[key]]);
  const server = http.createServer(async (req, res) => {
    if (req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      statusChanges.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    const registration = statusChanges.at(-1);
    res.end(JSON.stringify({ ok: true, localAgentActivations: true, providers: registration?.enabled ? [registration] : [] }));
  });
  try {
    await writeAntigravityLocalPlugin(installed, providerHome);
    await writeObject(registry, [{ name: pluginName, path: installed, enabled: true }]);
    await fs.writeFile(fixture, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.AGY_TEST_NATIVE_CALLS, JSON.stringify(args) + '\\n');
if (args.join(' ') === 'plugin uninstall weacon-local-terminal') {
  fs.writeFileSync(process.env.AGY_TEST_REGISTRY, '[]');
  process.exit(0);
}
if (args.join(' ') !== 'plugin list --json') process.exit(1);
process.stdout.write(fs.readFileSync(process.env.AGY_TEST_REGISTRY));
`, { mode: 0o700 });
    Object.assign(process.env, { HOME: temp, WEACON_ANTIGRAVITY_CLI: fixture, AGY_TEST_REGISTRY: registry, AGY_TEST_NATIVE_CALLS: nativeCalls });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    publishLocalControl(server.address().port, undefined, fingerprint());

    const mcpFile = path.join(installed, mcpConfig);
    const hookFile = path.join(installed, 'hooks.json');
    const hookWrapper = path.join(installed, launchScript);
    const unrelatedMcp = { command: '/custom/bin/another-mcp', args: ['--stdio'] };
    const staleRoot = path.join(temp, 'old-package');
    const staleServer = path.join(staleRoot, 'dist', 'mcp', 'local-agent-server.js');
    const previousHook = pathToFileURL(path.join(staleRoot, 'dist', 'antigravity', 'local-plugin-hook.js')).href;
    const scriptSource = `#!/usr/bin/env node\nawait import(${JSON.stringify(previousHook)});\n`;
    const customHooks = { ...await readObject(hookFile), personal: { enabled: false } };
    const { PreInvocation, PostInvocation, ...legacyWeaconObserver } = customHooks['weacon-observe'];
    assert.ok(PreInvocation && PostInvocation);
    const userNote = path.join(installed, 'user-note.txt');
    await Promise.all([
      fs.writeFile(hookWrapper, scriptSource),
      fs.writeFile(userNote, 'keep this note'),
      writeObject(mcpFile, { mcpServers: { [serverKey]: { command: '/old/bin/node', args: [staleServer, '--provider', 'antigravity', '--provider-home', providerHome] }, other: unrelatedMcp } }),
      writeObject(hookFile, { ...customHooks, 'weacon-observe': legacyWeaconObserver }),
    ]);
    assert.match((await runAntigravityLocalPlugin('doctor')).message, /需要更新/);
    assert.equal(await fs.readFile(hookWrapper, 'utf8'), scriptSource);
    assert.equal((await runAntigravityLocalPlugin('install')).status, 'installed');
    await assertToolsVisible(installed);
    assert.doesNotMatch(await fs.readFile(hookWrapper, 'utf8'), /old-package/);
    assert.ok((await fs.stat(hookWrapper)).mode & 0o100);
    assert.equal(await fs.readFile(userNote, 'utf8'), 'keep this note');
    assert.deepEqual(await readObject(hookFile), customHooks);
    assert.deepEqual((await readObject(mcpFile)).mcpServers.other, unrelatedMcp);
    assert.deepEqual(statusChanges, [{ provider: 'antigravity', providerHome, enabled: true }]);

    const settingsFile = path.join(providerHome, 'settings.json');
    const installedSettings = await readObject(settingsFile);
    assert.equal(installedSettings.statusLine.stack_with_default, true);
    assert.match(installedSettings.statusLine.command, /observe\.mjs.*--weacon-status-line$/);
    const disabledSettings = { ...installedSettings, statusLine: { ...installedSettings.statusLine, enabled: false } };
    await writeObject(settingsFile, disabledSettings);
    assert.match((await runAntigravityLocalPlugin('doctor')).message, /观察器已关闭/);
    assert.match((await runAntigravityLocalPlugin('install')).message, /观察器已关闭/);
    assert.deepEqual(await readObject(settingsFile), disabledSettings);
    const customStatusLine = { type: 'command', command: 'my-own-status', enabled: false };
    const customTitle = { type: 'command', command: 'my-own-title' };
    await writeObject(settingsFile, { statusLine: customStatusLine, notifications: 'off' });
    assert.equal((await runAntigravityLocalPlugin('install')).status, 'installed');
    const titleFallback = await readObject(settingsFile);
    assert.deepEqual(titleFallback.statusLine, customStatusLine);
    assert.match(titleFallback.title.command, /observe\.mjs.*--weacon-title$/);
    assert.equal(titleFallback.notifications, 'off');
    await writeObject(settingsFile, { statusLine: customStatusLine, title: customTitle });
    assert.match((await runAntigravityLocalPlugin('install')).message, /需在现有状态行或标题命令/);
    assert.deepEqual(await readObject(settingsFile), { statusLine: customStatusLine, title: customTitle });

    const repaired = await readObject(mcpFile);
    repaired.mcpServers[serverKey].env = { CUSTOM_SETTING: 'keep' };
    await writeObject(mcpFile, repaired);
    const refused = await runAntigravityLocalPlugin('install');
    assert.equal(refused.status, 'failed');
    assert.match(refused.message, /已保留用户配置/);
    assert.deepEqual(await readObject(mcpFile), repaired);

    await writeObject(registry, [{ name: pluginName, path: installed, enabled: false }]);
    assert.equal((await runAntigravityLocalPlugin('install')).status, 'needs-trust');
    assert.deepEqual(await readObject(mcpFile), repaired);
    assert.equal(statusChanges.length, 4);
    assert.ok((await fs.readFile(nativeCalls, 'utf8')).trim().split('\n').every((line) => line === JSON.stringify(['plugin', 'list', '--json'])));
    await writeObject(settingsFile, { ...titleFallback, title: { ...titleFallback.title, enabled: true } });
    assert.equal((await runAntigravityLocalPlugin('uninstall')).status, 'uninstalled');
    assert.deepEqual(await readObject(settingsFile), { statusLine: customStatusLine, notifications: 'off' });
    await writeObject(registry, [{ name: pluginName, path: installed, enabled: true }]);
    await writeObject(settingsFile, { ...installedSettings, statusLine: { ...installedSettings.statusLine, enabled: true }, title: customTitle });
    assert.equal((await runAntigravityLocalPlugin('uninstall')).status, 'uninstalled');
    assert.deepEqual(await readObject(settingsFile), { title: customTitle });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    for (const [key, value] of priorEnv) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await fs.rm(temp, { recursive: true, force: true });
  }
});
