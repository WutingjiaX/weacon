import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { agentAssetFiles, assetBytes, assetFromBytes, validateAssetBundle } from '../app/lib/agentAssets.ts';
import { fixture, admin, outsider } from './agent-config-store-test-fixture.mjs';
import { readAgentBundle, writeAgentBundle } from '../../weacon-agent/dist/agent-config-files.js';
import { materializeTaskAgentRuntime, syncTaskAgentSkillOverlay } from '../../weacon-agent/dist/actions/task-agent-runtime.js';

const files = [
  { path: 'wiki/overview.md', content: '# Overview\nSee ../media/logo.png' },
  { path: 'wiki/sub/AGENTS.md', content: 'nested entry is an ordinary asset' },
  { path: 'scripts/check.sh', content: '#!/bin/sh\necho yes\n' },
  { path: 'agent.json', content: '{"user":"asset, not sync metadata"}' },
  { path: 'manifest.json', content: '{"ordinary":true}' },
  { path: 'skills/review/SKILL.md', content: '# Reviewer\nRead ../../wiki/overview.md' },
  assetFromBytes('media/logo.png', Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0])),
  assetFromBytes('skills/review/file.pdf', Buffer.from('%PDF-1.7\n\0\xffend', 'latin1')),
];

test('arbitrary assets survive real storage, team copy, share snapshot, directory/ZIP export and runtime materialization', async (t) => {
  const f = fixture();
  const create = await f.service.operateAgentConfig(admin, { operation: 'create', scope: 'personal', name: 'All assets',
    requestId: 'assets-create', agentsMd: '# Entry\nRead wiki/overview.md', files });
  let source = create.agent;
  assert.equal(JSON.parse(f.state.personal.get(source.id).skills).format, 2);
  assert.equal(source.files.length, files.length);
  assert.deepEqual(source.skills, [], 'complete files are authoritative without duplicating the payload in skills');
  const copy = (await f.service.operateAgentConfig(admin, { operation: 'import-from-personal', scope: 'team', teamId: 1,
    sourceId: source.id, sourceVersion: source.version, name: 'Team assets', requestId: 'assets-team' })).agent;
  assert.deepEqual(copy.files, source.files);
  const shared = await f.service.operateAgentConfig(admin, { operation: 'share', scope: 'personal', id: source.id, expectedVersion: source.version });
  const snapshot = (await f.service.operateAgentConfig(outsider, { operation: 'import', scope: 'personal', shareToken: shared.shareToken,
    mode: 'snapshot', requestId: 'assets-snapshot' })).agent;
  assert.deepEqual(snapshot.files, source.files);
  await assert.rejects(f.service.operateAgentConfig(admin, { operation: 'update', scope: 'personal', id: source.id,
    expectedVersion: source.version, skills: [] }), (error) => error.code === 'CLIENT_UPGRADE_REQUIRED');
  const previous = source.version;
  source = (await f.service.operateAgentConfig(admin, { operation: 'update', scope: 'personal', id: source.id,
    expectedVersion: previous, files: [...source.files, { path: 'new.data', content: 'new' }] })).agent;
  assert.notEqual(source.version, previous);
  assert.equal(snapshot.files.some((file) => file.path === 'new.data'), false);

  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'weacon-assets-'));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  for (const target of ['directory', 'asset.zip']) {
    const out = path.join(temporary, target);
    await writeAgentBundle(out, source);
    const { bundle, manifest } = await readAgentBundle(out);
    assert.equal(manifest.version, source.version);
    assert.equal(bundle.agentsMd, source.agentsMd);
    for (const file of source.files) assert.deepEqual(assetBytes(agentAssetFiles(bundle).find((value) => value.path === file.path)), assetBytes(file));
  }
  assert.equal(await fs.readFile(path.join(temporary, 'directory/agent.json'), 'utf8'), files[3].content);
  assert.ok(await fs.stat(path.join(temporary, 'directory.weacon-agent-sync.json')));

  // HOME is scoped to this node:test worker; no live Task or Provider is touched.
  const originalHome = process.env.HOME;
  process.env.HOME = temporary;
  t.after(() => { if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome; });
  const runtime = path.join(temporary, '.weacon/tasks/assets-task/agent-runtime');
  materializeTaskAgentRuntime('assets-task', { agentConfigId: source.id, revision: source.version,
    agentsMd: source.agentsMd, files: source.files, skills: source.skills });
  assert.equal(await fs.readFile(path.join(runtime, 'files/AGENTS.md'), 'utf8'), source.agentsMd);
  for (const file of source.files) assert.deepEqual(await fs.readFile(path.join(runtime, 'files', file.path)), Buffer.from(assetBytes(file)));
  const home = path.join(temporary, 'provider'); await fs.mkdir(home);
  syncTaskAgentSkillOverlay('assets-task', home, path.join(temporary, 'global-skills'));
  assert.deepEqual(await fs.readFile(path.join(home, 'skills/review/file.pdf')), Buffer.from(assetBytes(source.files.find((file) => file.path.endsWith('.pdf')))));
  assert.throws(() => materializeTaskAgentRuntime('assets-task', { revision: 'bad', agentsMd: '# Entry', files: [{ path: '../escape', content: 'x' }] }), /路径/);
  assert.equal(await fs.readFile(path.join(runtime, 'files/AGENTS.md'), 'utf8'), source.agentsMd);
  materializeTaskAgentRuntime('assets-task', { revision: 'replacement', agentsMd: '# New', files: [{ path: 'wiki/only.md', content: 'new' }] });
  await assert.rejects(fs.stat(path.join(runtime, 'files/media/logo.png')), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(runtime, 'files/wiki/only.md'), 'utf8'), 'new');
});

test('binary quotas count decoded bytes; malformed encodings and entrypoint conflicts are rejected', () => {
  const bytes = new Uint8Array(10 * 1024 * 1024).fill(0xff);
  validateAssetBundle('# Entry', [assetFromBytes('a.bin', bytes)]);
  assert.throws(() => validateAssetBundle('# Entry', [assetFromBytes('large.bin', new Uint8Array(bytes.length + 1).fill(0xff))]), /10 MiB/);
  for (const content of ['@@==', 'Zg=', 'Zh==']) assert.throws(() => validateAssetBundle('', [{ path: 'a.bin', content, encoding: 'base64' }]), /base64/);
  for (const filePath of ['AGENTS.md', 'AGENTS.md/child', '../escape', '/absolute', 'x/../escape']) assert.throws(() => validateAssetBundle('', [{ path: filePath, content: '' }]));
  assert.throws(() => validateAssetBundle('', [{ path: 'a', content: '' }, { path: 'a/b', content: '' }]), /冲突/);
});
