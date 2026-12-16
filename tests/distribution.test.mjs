import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

const read = file => readFileSync(file, 'utf8');
const manifest = dir => JSON.parse(read(join(dir, 'package.json')));

test('workspace dependencies resolve through a public registry with a reproducible version', () => {
  assert.equal(read('.npmrc').trim(), 'registry=https://registry.npmjs.org/');
  assert.match(read('LICENSE'), /Apache License\s+Version 2\.0/);
  assert.match(manifest('.').packageManager, /^pnpm@\d+\.\d+\.\d+$/);
  for (const dir of ['.', 'weacon-cli', 'weacon-agent', 'weacon-mac', 'platform', 'dashboard']) {
    const pkg = manifest(dir);
    assert.match(pkg.name, /^@weacon\/weacon-/);
    assert.equal(pkg.license, 'Apache-2.0');
    for (const version of Object.values({ ...pkg.dependencies, ...pkg.devDependencies })) {
      assert.match(version, /^[~^]?\d+\.\d+\.\d+$/, dir + ' requires a public package version');
    }
  }
  const lock = read('pnpm-lock.yaml');
  for (const [, source] of lock.matchAll(/(?:tarball|repo):\s*([^,\s}]+)/g)) {
    assert.equal(new URL(source).origin, 'https://registry.npmjs.org');
  }
  assert.doesNotMatch(lock, /\b(?:file|link):(?:\/|\.\.)/);
});

test('the CLI and Agent tarballs include their entry points and all embedded skills', () => {
  for (const dir of ['weacon-agent', 'weacon-cli']) {
    const [packed] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--ignore-scripts', '--json'], {
      cwd: resolve(dir), encoding: 'utf8', timeout: 30_000, env: {
        ...process.env, npm_config_offline: 'true', npm_config_update_notifier: 'false',
      },
    }));
    assert.equal(packed.name, manifest(dir).name);
    const entries = new Set(packed.files.map(file => file.path));
    for (const path of Object.values(manifest(dir).bin)) assert.ok(entries.has(path.replace(/^\.\//, '')), path);
    for (const path of entries) assert.doesNotMatch(path, /(^|\/)(?:\.env|\.git|node_modules)(?:$|\/|\.)|\.pem$|\.key$/);
    if (dir !== 'weacon-agent') continue;
    const folder = join(dir, 'managed-skills');
    const skills = readdirSync(folder, { recursive: true }).filter(path => statSync(join(folder, path)).isFile());
    assert.ok(skills.includes('weacon-cli/SKILL.md'));
    assert.ok(skills.some(path => path.startsWith('weacon-cli/references/')));
    for (const path of skills) assert.ok(entries.has('managed-skills/' + path), path);
  }
});
