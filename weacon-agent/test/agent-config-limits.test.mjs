import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readAgentBundle, validateBundle, writeAgentBundle } from '../dist/agent-config-files.js';
import { decodeAgentZip, encodeAgentZip } from '../dist/agent-config-zip.js';
import { materializeTaskAgentRuntime } from '../dist/actions/task-agent-runtime.js';
import { tasksRoot } from '../dist/identity.js';
import { startServer } from '../dist/server.js';

const MiB = 1024 * 1024;

test('bundle limits accept the new byte/count boundaries and reject one byte/file over', () => {
  const content = 'x'.repeat(10 * MiB);
  validateBundle({ agentsMd: content, skills: [{ path: 'demo/large.txt', content }] });
  assert.throws(() => validateBundle({ agentsMd: content + 'x', skills: [] }), /10 MiB/);
  assert.throws(() => validateBundle({ agentsMd: '', skills: [{ path: 'large', content: content + 'x' }] }), /10 MiB/);
  const skills = Array.from({ length: 5 }, (_, i) => ({ path: `demo/${i}`, content }));
  validateBundle({ agentsMd: '', skills });
  assert.throws(() => validateBundle({ agentsMd: '', skills: [...skills, { path: 'extra', content: 'x' }] }), /50 MiB/);
  const many = Array.from({ length: 2000 }, (_, i) => ({ path: `demo/${i}`, content: '' }));
  validateBundle({ agentsMd: '', skills: many });
  assert.throws(() => validateBundle({ agentsMd: '', skills: [...many, { path: 'extra', content: '' }] }), /2000/);
  // Limits count UTF-8 bytes rather than JS characters.
  assert.throws(() => validateBundle({ agentsMd: '中'.repeat(Math.floor(10 * MiB / 3) + 1), skills: [] }), /10 MiB/);
});

test('directory and ZIP round trips preserve 2000 files and content larger than the old limits', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-limits-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const agent = { id: 1, name: 'Large Agent', scope: 'personal', version: 'v1', agentsMd: 'x'.repeat(2 * MiB),
    skills: Array.from({ length: 2000 }, (_, i) => ({ path: `demo/dir-${i}/file.txt`, content: i === 0 ? 'y'.repeat(9 * MiB) : 'ok' })) };
  for (const name of ['directory', 'agent.zip']) {
    const target = path.join(root, name);
    await writeAgentBundle(target, agent);
    const { bundle } = await readAgentBundle(target);
    assert.equal(bundle.agentsMd, agent.agentsMd);
    assert.equal(bundle.skills.length, 2000);
    assert.equal(bundle.skills.find(file => file.path === 'demo/dir-0/file.txt').content.length, 9 * MiB);
  }
  const zip = path.join(root, 'over.zip');
  await fs.writeFile(zip, '');
  await fs.truncate(zip, 100 * MiB + 1);
  await assert.rejects(readAgentBundle(zip), /100 MiB/);
  assert.throws(() => decodeAgentZip(encodeAgentZip(new Map([['AGENTS.md', 'x'.repeat(10 * MiB + 1)]]))));
});

test('authenticated chat actions can carry runtime over 16 MiB while other actions retain their limit', async (t) => {
  const server = await startServer(0, { auth: 'runtime-limit-test' });
  t.after(() => server.close());
  const payload = { operation: 'invalid', taskAgentRuntime: { agentConfigId: 1, revision: 'large',
    skills: Array.from({ length: 3 }, (_, i) => ({ path: `demo/${i}`, content: 'x'.repeat(6 * MiB) })) } };
  const request = type => fetch(`http://127.0.0.1:${server.port}/action`, { method: 'POST',
    headers: { authorization: 'Bearer runtime-limit-test', 'content-type': 'application/json' }, body: JSON.stringify({ type, payload }) });
  const chat = await request('task-chat-send');
  assert.equal(chat.status, 400); // reaches action validation; no Provider process is started
  assert.match((await chat.json()).error, /taskId|operation/);
  const ordinary = await request('echo');
  assert.equal(ordinary.status, 413);
  assert.equal((await ordinary.json()).error, 'request body too large');
});

test('Task runtime materializes large skills and rejects new limit violations before replacing files', async (t) => {
  const taskId = `agent-limit-test-${process.pid}`;
  const root = path.join(tasksRoot(), taskId);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const content = 'x'.repeat(10 * MiB);
  const skills = Array.from({ length: 2000 }, (_, i) => ({ path: `demo/${i}`, content: i < 5 ? content : '' }));
  const input = { agentConfigId: 1, revision: 'large', skills };
  materializeTaskAgentRuntime(taskId, input);
  assert.equal((await fs.stat(path.join(root, 'agent-runtime/skills/demo/0'))).size, 10 * MiB);
  assert.equal((await fs.readdir(path.join(root, 'agent-runtime/skills/demo'))).length, 2000);
  assert.throws(() => materializeTaskAgentRuntime(taskId, { ...input, skills: [...skills, { path: 'extra', content: '' }] }), /2000/);
  assert.throws(() => materializeTaskAgentRuntime(taskId, { ...input, skills: [{ path: 'large', content: content + 'x' }] }), /10 MiB/);
  assert.throws(() => materializeTaskAgentRuntime(taskId, { ...input, skills: [...skills.slice(0, 5), { path: 'extra', content: 'x' }] }), /50 MiB/);
  assert.equal((await fs.stat(path.join(root, 'agent-runtime/skills/demo/0'))).size, 10 * MiB);
});
