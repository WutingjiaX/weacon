// Optional integration: installs public packages in a temporary simulated user home.
// It never starts a model or changes the real user's Node/default registry/configuration.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DSH_VERSION, DSH_RUNTIME_REVISION } from '../dist/dsh-setup.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-dsh-setup-'));
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const env = { ...process.env, HOME: home, npm_config_cache: path.join(os.homedir(), '.npm') };
async function command(args) {
  const child = spawn(process.execPath, [cli, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => { output = (output + bytes).slice(-12000); });
  const [code] = await once(child, 'close'); return { code, output };
}
try {
  const first = await command(['setup', '--dsh']); assert.equal(first.code, 0, first.output);
  const root = path.join(home, '.weacon/runtime/dsh', DSH_RUNTIME_REVISION);
  const manifestPath = path.join(root, 'manifest.json');
  const manifestBytes = fs.readFileSync(manifestPath);
  const manifest = JSON.parse(manifestBytes.toString());
  const lock = fs.readFileSync(path.join(root, 'package-lock.json'));
  assert.equal(manifest.dshVersion, DSH_VERSION); assert.equal(manifest.root, root);
  assert.equal(manifest.lockSha256, crypto.createHash('sha256').update(lock).digest('hex'));
  const second = await command(['setup', '--coding-agent', 'dsh']); assert.equal(second.code, 0, second.output);
  assert.match(second.output, /已就绪/);
  fs.appendFileSync(path.join(root, 'package-lock.json'), '\n');
  const tampered = await command(['setup', '--dsh']); assert.notEqual(tampered.code, 0);
  assert.match(tampered.output, /校验失败/);
  assert.deepEqual(fs.readFileSync(manifestPath), manifestBytes, 'a failed validation cannot replace the installed runtime');
  fs.writeFileSync(path.join(root, 'package-lock.json'), lock);
  console.log('PASS: frozen npm ci installation, manifest, idempotence and corrupt-runtime refusal in an isolated home');
} finally { fs.rmSync(home, { recursive: true, force: true }); }
