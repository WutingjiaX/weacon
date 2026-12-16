import * as agentAssets from '../app/lib/agentAssets.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import ts from 'typescript';
import JSZip from 'jszip';
import { parseAgentZip } from '../app/lib/agentZip.mjs';
import { validateBundle } from '../../weacon-agent/dist/agent-config-files.js';

const require = createRequire(import.meta.url);
const MiB = 1024 * 1024;
function load(relative, dependencies) {
  const exports = {};
  const compiled = ts.transpileModule(readFileSync(new URL(relative, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function('exports', 'require', compiled)(exports, name => {
    if (name === 'server-only') return {};
    if (name.endsWith('/agentAssets')) return agentAssets;
    if (name.startsWith('node:')) return require(name);
    assert.ok(Object.hasOwn(dependencies, name), `unexpected dependency ${name}`);
    return dependencies[name];
  });
  return exports;
}
const registry = load('../module/agent-configs/files.ts', { '../rds': {}, '../rds/schema': {} });
const http = load('../module/agent-configs/http.ts', {
  'next/server': {}, '../teams/http': {}, '../user-agent-configs/registry': registry,
  '../user-bots/config-errors': {}, './service': {}, './version': {},
});

test('Platform and CLI agree on the expanded UTF-8, total-byte and file-count boundaries', () => {
  const content = 'x'.repeat(10 * MiB);
  for (const validate of [validateBundle, bundle => registry.validateAgentFiles(bundle.agentsMd, bundle.skills)]) {
    validate({ agentsMd: content, skills: [{ path: 'demo/large', content }] });
    assert.throws(() => validate({ agentsMd: content + 'x', skills: [] }), /10 MiB/);
    assert.throws(() => validate({ agentsMd: '', skills: [{ path: 'demo/large', content: content + 'x' }] }), /10 MiB/);
    assert.throws(() => validate({ agentsMd: '中'.repeat(Math.floor(10 * MiB / 3) + 1), skills: [] }), /10 MiB/);
    const skills = Array.from({ length: 5 }, (_, i) => ({ path: `demo/${i}`, content }));
    validate({ agentsMd: '', skills });
    assert.throws(() => validate({ agentsMd: '', skills: [...skills, { path: 'extra', content: 'x' }] }), /50 MiB/);
    const many = Array.from({ length: 2000 }, (_, i) => ({ path: `demo/${i}`, content: '' }));
    validate({ agentsMd: '', skills: many });
    assert.throws(() => validate({ agentsMd: '', skills: [...many, { path: 'extra', content: '' }] }), /2000/);
  }
});

async function zipFile(files) {
  const zip = new JSZip();
  for (const [name, content] of files) zip.file(name, content);
  const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
  return { name: 'agent.zip', size: bytes.length, arrayBuffer: async () => bytes.buffer };
}
test('web ZIP importer accepts 2000 files with large contents and enforces the expanded limits', async () => {
  const many = Array.from({ length: 2000 }, (_, i) => [`skills/demo/${i}`, i === 0 ? 'x'.repeat(10 * MiB) : '']);
  const parsed = await parseAgentZip(await zipFile([['AGENTS.md', 'x'.repeat(2 * MiB)], ...many]));
  assert.equal(parsed.skills.length, 2000);
  assert.equal(parsed.skills[0].content.length, 10 * MiB);
  await assert.rejects(parseAgentZip(await zipFile([['AGENTS.md', ''], ...many, ['skills/extra', '']])), /2000/);
  const large = Array.from({ length: 5 }, (_, i) => [`skills/demo/${i}`, 'x'.repeat(10 * MiB)]);
  assert.equal((await parseAgentZip(await zipFile([['AGENTS.md', ''], ...large]))).skills.length, 5);
  await assert.rejects(parseAgentZip(await zipFile([['AGENTS.md', ''], ...large, ['skills/extra', 'x']])), /50 MiB/);
  await assert.rejects(parseAgentZip({ name: 'large.zip', size: 100 * MiB + 1 }), /100 MiB/);
});

test('Platform body reader accepts JSON above the old limit and cancels oversized streams', async () => {
  const request = new Request('http://localhost/config', { method: 'POST', body: JSON.stringify({ agentsMd: 'x'.repeat(41 * MiB) }) });
  assert.equal((await http.readAgentConfigBody(request)).agentsMd.length, 41 * MiB);
  let cancelled = false, released = false;
  // The counting branch rejects before decoding or retaining the oversized chunk.
  const reader = { read: async () => ({ value: { byteLength: 400 * MiB + 1 }, done: false }),
    cancel: async () => { cancelled = true; }, releaseLock: () => { released = true; } };
  await assert.rejects(http.readAgentConfigBody({ body: { getReader: () => reader } }), error => error.status === 413 && error.code === 'PAYLOAD_TOO_LARGE');
  assert.equal(cancelled, true);
  assert.equal(released, true);
});
