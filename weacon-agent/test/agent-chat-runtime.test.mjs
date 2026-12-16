import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { materializeTaskAgentRuntime, withChatAgentRuntime, taskAgentSkillRoot } from '../dist/actions/task-agent-runtime.js';
import { taskCodexHome } from '../dist/actions/provider-homes.js';

test('Agent Chats on one Task isolate files and Skills across Chat IDs and revisions while retaining native histories', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'weacon-agent-chat-runtime-'));
  t.mock.method(os, 'homedir', () => home);
  t.after(() => rm(home, { recursive: true, force: true }));
  const taskId = 'agent-chat-isolation';
  const task = path.join(home, '.weacon', 'tasks', taskId);
  const run = (chatId, revision, content, callback) => withChatAgentRuntime({
    taskId, chatId, taskAgentRuntime: {
      agentConfigId: 7, revision, chatScoped: true, agentsMd: content,
      files: [{ path: 'skills/same/SKILL.md', content }, { path: 'wiki/example.bin', encoding: 'base64', content: 'AP8=' }],
    },
  }, callback);
  let open;
  const ready = new Promise((resolve) => { open = resolve; });
  let resume;
  const gate = new Promise((resolve) => { resume = resolve; });
  const firstRevision = 'a'.repeat(64);
  const secondRevision = 'b'.repeat(64);
  const inspect = async (content) => {
    const root = taskAgentSkillRoot(taskId);
    assert.equal(await readFile(path.join(root, 'same', 'SKILL.md'), 'utf8'), content);
    assert.deepEqual(await readFile(path.join(root, '..', 'files', 'wiki', 'example.bin')), Buffer.from([0, 255]));
    const providerHome = taskCodexHome(taskId);
    assert.equal(await readFile(path.join(providerHome, 'skills', 'same', 'SKILL.md'), 'utf8'), content);
    assert.equal(await realpath(path.join(providerHome, 'sessions')), path.join(task, 'sessions', 'codex', 'sessions'));
  };
  const first = run('chat-a', firstRevision, 'first chat', async () => {
    open();
    await gate;
    await inspect('first chat');
  });
  try {
    await ready;
    await run('chat-b', firstRevision, 'second chat', () => inspect('second chat'));
    await run('chat-a', secondRevision, 'revised first chat', () => inspect('revised first chat'));
  } finally {
    resume();
    await first;
  }
  await withChatAgentRuntime({ taskId, chatId: 'chat-a', operation: 'options' }, () => inspect('revised first chat'));
  await assert.rejects(run('chat-a', secondRevision, 'cannot replace a revision', async () => {}), /revision content changed/);
  const ordinarySkills = path.join(task, 'agent-runtime', 'skills');
  await mkdir(ordinarySkills, { recursive: true });
  await writeFile(path.join(ordinarySkills, 'ordinary'), 'task scope');
  await withChatAgentRuntime({ taskId, chatId: 'ordinary' }, async () => {
    assert.equal(taskAgentSkillRoot(taskId), ordinarySkills);
    assert.equal(await readFile(path.join(ordinarySkills, 'ordinary'), 'utf8'), 'task scope');
  });
});

test('unbound and personal Task overlays leave scoped Bot snapshots and Provider homes in place', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'weacon-agent-mixed-runtime-'));
  t.mock.method(os, 'homedir', () => home);
  t.after(() => rm(home, { recursive: true, force: true }));
  const taskId = 'mixed-runtime';
  const chatId = 'bot-chat';
  const revision = 'a'.repeat(64);
  const scope = path.join(home, '.weacon', 'tasks', taskId, 'agent-runtime', 'chats', chatId, revision);
  const oldOverlay = { agentConfigId: 8, revision: 'personal', skills: [{ path: 'agent/SKILL.md', content: 'Personal skill' }] };
  const clearedOverlay = { agentConfigId: null, revision: 'unbound', skills: [] };
  materializeTaskAgentRuntime(taskId, oldOverlay);
  const scopedPayload = {
    taskId, chatId, taskAgentRuntime: { agentConfigId: 9, revision, chatScoped: true, agentsMd: 'Team instructions',
      files: [{ path: 'skills/agent/SKILL.md', content: 'Team skill' }] },
  };
  const providerHome = await withChatAgentRuntime(scopedPayload, async () => taskCodexHome(taskId));
  await writeFile(path.join(providerHome, 'provider-marker'), 'in use');

  const realRename = fs.renameSync;
  const scopedFiles = path.join(scope, 'files', 'AGENTS.md');
  const marker = path.join(scope, '..', 'current');
  const rename = t.mock.method(fs, 'renameSync', (from, to) => {
    assert.equal(fs.readFileSync(scopedFiles, 'utf8'), 'Team instructions');
    assert.equal(fs.readFileSync(marker, 'utf8'), revision);
    if (String(from).includes('.stage-') && path.basename(from) === 'skills') throw new Error('injected overlay swap failure');
    return realRename(from, to);
  });
  assert.throws(() => materializeTaskAgentRuntime(taskId, clearedOverlay), /injected overlay swap failure/);
  rename.mock.restore();
  assert.equal(await readFile(path.join(taskAgentSkillRoot(taskId), 'agent', 'SKILL.md'), 'utf8'), 'Personal skill');

  materializeTaskAgentRuntime(taskId, clearedOverlay);
  await assert.rejects(readFile(path.join(taskAgentSkillRoot(taskId), 'agent', 'SKILL.md')), { code: 'ENOENT' });
  await withChatAgentRuntime({ taskId, chatId, resume: true }, async () => {
    assert.equal(await readFile(path.join(taskAgentSkillRoot(taskId), 'agent', 'SKILL.md'), 'utf8'), 'Team skill');
    assert.equal(await readFile(scopedFiles, 'utf8'), 'Team instructions');
    assert.equal(taskCodexHome(taskId), providerHome);
    assert.equal(await readFile(path.join(providerHome, 'provider-marker'), 'utf8'), 'in use');
  });
});
