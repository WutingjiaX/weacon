import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import { parseAgentZip } from '../app/lib/agentZip.mjs';
import { assetBytes } from '../app/lib/agentAssets.ts';

async function zipFile(files) {
  const archive = new JSZip();
  for (const [path, content] of Object.entries(files)) archive.file(path, content);
  const bytes = await archive.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
  return { name: 'agent.zip', size: bytes.byteLength, arrayBuffer: async () => bytes.buffer };
}

test('keeps arbitrary sibling trees, nested AGENTS.md and binary assets under the root entry', async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0]);
  const input = { 'AGENTS.md': '\uFEFF# Reviewer', 'skills/review/SKILL.md': '# Skill',
    'wiki/overview.md': '# Wiki', 'wiki/sub/AGENTS.md': '# Nested rules',
    'scripts/check.sh': '#!/bin/sh\necho ok\n', 'agent.json': '{"user":"asset"}', 'image.png': png };
  const parsed = await parseAgentZip(await zipFile(input));
  assert.equal(parsed.agentsMd, input['AGENTS.md']);
  assert.equal(parsed.files.length, 6);
  for (const [path, content] of Object.entries(input)) {
    if (path === 'AGENTS.md') continue;
    assert.deepEqual(Buffer.from(assetBytes(parsed.files.find((file) => file.path === path))), Buffer.from(content));
  }
  assert.deepEqual(parsed.skills, [{ path: 'review/SKILL.md', content: '# Skill' }]);
});

test('an enclosing directory preserves all assets inside and ignores outside archive metadata', async () => {
  const parsed = await parseAgentZip(await zipFile({
    '__MACOSX/._agent': new Uint8Array([0, 1, 2]), 'agent/AGENTS.md': '# Agent',
    'agent/wiki/a.md': '# Wiki', 'agent/notes.txt': 'keep me', 'outside.txt': 'outside',
  }));
  assert.deepEqual(parsed.files.map((file) => file.path), ['notes.txt', 'wiki/a.md']);
});

test('a root entry takes priority over any nested AGENTS.md; peer root ambiguity fails', async () => {
  const parsed = await parseAgentZip(await zipFile({ 'AGENTS.md': '# Root', 'backup/AGENTS.md': '# Keep', 'backup/data.json': '{}' }));
  assert.equal(parsed.files.find((file) => file.path === 'backup/AGENTS.md').content, '# Keep');
  await assert.rejects(parseAgentZip(await zipFile({ 'one/AGENTS.md': '1', 'two/AGENTS.md': '2' })), /多个入口/);
  await assert.rejects(parseAgentZip(await zipFile({ 'wiki/a.md': 'missing' })), /缺少 AGENTS.md/);
});

test('rejects invalid UTF-8 only for the entrypoint; binary skills are byte-preserved', async () => {
  const binary = new Uint8Array([0xc3, 0x28]);
  const parsed = await parseAgentZip(await zipFile({ 'AGENTS.md': '# Agent', 'skills/demo/image.bin': binary }));
  assert.deepEqual(assetBytes(parsed.files[0]), binary);
  assert.deepEqual(parsed.skills, []);
  await assert.rejects(parseAgentZip(await zipFile({ 'AGENTS.md': binary })), /encoded data/);
});

test('rejects sanitized traversal rather than silently renaming an asset', async () => {
  await assert.rejects(parseAgentZip(await zipFile({ 'AGENTS.md': 'root', '../escaped.txt': 'escape' })), /路径无效/);
});

test('stops a highly compressed entry when its uncompressed content exceeds the per-file limit', async () => {
  const file = await zipFile({ 'AGENTS.md': '# Agent', 'wiki/large.txt': 'a'.repeat(10 * 1024 * 1024 + 1) });
  assert.ok(file.size < 10 * 1024 * 1024);
  await assert.rejects(parseAgentZip(file), /文件不能超过 10 MiB：wiki\/large\.txt/);
});
