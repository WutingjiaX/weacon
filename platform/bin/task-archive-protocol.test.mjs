import assert from 'node:assert/strict';
import test from 'node:test';
import { load, read, compile } from './polling-fixture.mjs';

const protocol = load('module/task-archive/protocol.ts');
const sha = 'a'.repeat(40);

test('archive payload distinguishes supported empty tasks from old callers and normalizes legacy paths', () => {
  const repos = protocol.archiveRepos([{ name: 'repo', branch: 'main', targetPath: './packages/repo/' }]);
  assert.deepEqual(repos, [{ name: 'repo', targetPath: 'packages/repo' }]);
  assert.deepEqual(protocol.archiveRepos([{ name: 'repo', branch: 'main' }]), [{ name: 'repo', targetPath: 'repo' }]);
  assert.deepEqual(protocol.archiveRepos([{ name: 'repo', branch: 'main', targetPath: ' .\\packages\\repo/ ' }]), repos);
  assert.deepEqual(protocol.taskArchivePayload('task', [], { taskArchiveRepos: 1 }), { taskId: 'task', expectedRepos: [] });
  assert.deepEqual(protocol.taskArchivePayload('task', repos, {}), { taskId: 'task' });
  assert.throws(() => protocol.taskArchivePayload('task', [], {}), /更新 weacon-agent/);
});

test('commit validation checks names, paths, hashes, duplicates and malformed values without throwing', () => {
  const repos = [{ name: 'repo', targetPath: 'packages/repo' }];
  const valid = { ...repos[0], commit: sha };
  assert.equal(protocol.validArchiveCommits([valid], repos), true);
  assert.equal(protocol.validArchiveCommits([], []), true);
  for (const value of [null, {}, [null], [], [{ ...valid, name: 'other' }], [{ ...valid, targetPath: 'repo' }],
    [{ ...valid, commit: 'HEAD' }], [valid, valid]]) {
    assert.equal(protocol.validArchiveCommits(value, repos), false, JSON.stringify(value));
  }
  assert.equal(protocol.validArchiveCommits([valid, valid], [repos[0], { name: 'other', targetPath: 'other' }]), false);
});

function fixture({ repos = [], capability = { taskArchiveRepos: 1 }, result = [], capabilityOk = true, archiveOk = true } = {}) {
  const events = [];
  let claimed = false;
  const registry = {
    recoverTaskArchiveJobs: async () => {},
    claimTaskArchiveJob: async () => {
      if (claimed) return null;
      claimed = true;
      return { owner_sso_id: 'owner', task_ids: ['task'] };
    },
    completeArchivedTask: async (_job, taskId, commits) => { events.push({ type: 'complete', taskId, commits }); return true; },
    completeTaskArchiveJob: async (_job, count) => events.push({ type: 'done', count }),
    failTaskArchiveJob: async (_job, error) => events.push({ type: 'failed', error }),
  };
  const source = read('module/task-archive/runtime.ts') + '\nexport { tick };';
  const runtime = compile(source, {
    'server-only': {}, 'node:fs': {}, './registry': registry, './protocol': protocol,
    '../agents/registry': {
      getAgent: async () => ({ agent_id: 'agent', owner_sso_id: 'owner', device_type: 'devbox' }),
      dispatchAction: async (_id, action, options) => {
        events.push({ ...action, options });
        if (action.type === 'aiagent-capabilities') return { ok: capabilityOk, body: { result: capability } };
        if (action.type === 'terminal-ticket') return { ok: true, body: { result: { running: false } } };
        return { ok: archiveOk, body: { result: { commits: result }, error: archiveOk ? undefined : 'archive rejected' } };
      },
    },
    '../tasks/registry': {
      getTask: async () => ({ task_id: 'task', agent_id: 'agent', name: 'Task', repos }),
      listRunningChatLocations: async () => [],
    },
    '../tasks/user-session-reference-store': { scheduleUserSessionReferenceCleanup: async () => events.push({ type: 'cleanup' }) },
  }, { process: { env: {} } });
  return { events, run: runtime.tick };
}

test('worker sends authoritative [] and persists a successful empty snapshot', async () => {
  const f = fixture();
  await f.run();
  assert.deepEqual(f.events.map((event) => event.type), ['aiagent-capabilities', 'terminal-ticket', 'cleanup', 'task-archive', 'complete', 'done']);
  assert.deepEqual(f.events.find((event) => event.type === 'task-archive').payload, { taskId: 'task', expectedRepos: [] });
  assert.deepEqual(f.events.find((event) => event.type === 'complete').commits, []);
});

for (const config of [{ capability: {} }, { capabilityOk: false }]) {
  test(`worker rejects unsupported or unavailable empty-task capabilities before purging shell/references: ${JSON.stringify(config)}`, async () => {
    const f = fixture(config);
    await f.run();
    assert.deepEqual(f.events.map((event) => event.type), ['aiagent-capabilities', 'failed']);
  });
}

test('worker preserves the old nonempty-task payload for old Agents', async () => {
  const f = fixture({ repos: [{ name: 'repo', branch: 'main' }], capability: {}, result: [{ name: 'repo', targetPath: 'repo', commit: sha }] });
  await f.run();
  assert.deepEqual(f.events.find((event) => event.type === 'task-archive').payload, { taskId: 'task' });
  assert.equal(f.events.at(-1).type, 'done');
});

for (const result of [null, [null], [{ name: 'repo', targetPath: 'wrong', commit: sha }]]) {
  test(`worker never persists malformed or mismatched returned commits: ${JSON.stringify(result)}`, async () => {
    const f = fixture({ repos: [{ name: 'repo', branch: 'main', targetPath: 'packages/repo' }], result });
    await f.run();
    assert.equal(f.events.some((event) => event.type === 'complete'), false);
    assert.equal(f.events.at(-1).type, 'failed');
    assert.deepEqual(f.events.find((event) => event.type === 'task-archive').payload.expectedRepos, [{ name: 'repo', targetPath: 'packages/repo' }]);
  });
}

test('worker restores the shell on explicit Agent archival failure', async () => {
  const f = fixture({ archiveOk: false });
  await f.run();
  assert.deepEqual(f.events.filter((event) => event.type === 'terminal-ticket').map((event) => event.payload.operation), ['purge', 'restore']);
  assert.equal(f.events.at(-1).type, 'failed');
});
