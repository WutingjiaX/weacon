import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { runJob, workspaces } from '../../orca-plugin/dispatch.mjs';
import { registerPlugin } from '../../orca-plugin/worker.mjs';

const environment = 'remote-lab';
const endpoint = 'https://weacon.example.test/custom/api/orca/connection';
const id = 'a'.repeat(64);
const meta = { environment, botId: 'bot-42', workspaceId: 'folder:app' };
const job = { id: randomUUID(), leaseId: randomUUID(), text: '实现登录\n"${...}" $HOME' };
const answer = (body, thread = 'mail', requestId = 'mail') => ({
  thread_id: thread, body, payload: JSON.stringify({ requestId, botAnswer: { answers: 'your question' } }),
});
function fixture(options = {}) {
  const calls = [], packets = [];
  let dropped = false;
  const cli = async (args, _, input) => {
    calls.push({ args, input: input?.input });
    const kind = args.slice(0, 2).join(' ');
    if (kind === 'worktree ps') return { worktrees: [{ id: 'elsewhere', hostId: 'other' },
      { worktreeId: meta.workspaceId, hostId: 'local', displayName: 'app' }, { id: 'old', isArchived: true }] };
    if (kind === 'worktree list') throw new Error('unsupported');
    if (kind === 'terminal create') return { terminal: { handle: 'relay' } };
    if (kind === 'orchestration send') {
      if (options.unknown) throw new Error('timeout');
      return { message: { id: 'mail', to_handle: 'orca_session_id:abc' } };
    }
    if (kind === 'orchestration check') return { messages: options.messages ?? [
      answer('wrong conversation', 'unrelated'), answer('wrong request', 'mail', 'another'), answer('已完成测试'),
    ] };
    return {};
  };
  const send = async packet => {
    packets.push(packet);
    if (packet.operation === 'renew' && options.revoked) throw new Error('lost');
    if (options.drop && !dropped && packet.status === 'replied') {
      dropped = true;
      throw new Error('lost report response');
    }
  };
  const run = data => runJob({ job, meta, cli, send, verify: async () => {}, signal: new AbortController().signal, ...data });
  return { cli, calls, packets, run };
}

test('Orca sends once using the bound environment, correlates native answers and retries only reports', async () => {
  const f = fixture({ drop: true });
  assert.deepEqual(await workspaces(f.cli, environment), [{ id: 'folder:app', name: 'app' }]);
  assert.equal(await f.run(), 'replied');
  for (const { args } of f.calls) {
    assert.equal(args[args.indexOf('--environment') + 1], environment);
    assert.ok(!args.includes(job.text));
  }
  const sends = f.calls.filter(c => c.args[1] === 'send');
  assert.equal(sends.length, 1);
  assert.equal(sends[0].input, job.text);
  assert.equal(sends[0].args[sends[0].args.indexOf('--chat') + 1], 'new');
  assert.equal(sends[0].args[sends[0].args.indexOf('--to') + 1], 'bot:bot-42');
  assert.equal(f.calls.at(-1).args[1], 'close');
  assert.deepEqual(f.packets.map(p => p.status || p.operation), ['renew', 'accepted', 'replied', 'replied']);
  assert.deepEqual(f.packets.at(-1), f.packets.at(-2));
  assert.equal(f.packets.at(-1).reply, '已完成测试');
  assert.equal(f.packets.at(-1).sessionId, 'orca_session_id:abc');
});

test('Orca distinguishes no matching reply, truncated reply, uncertain delivery and revoked lease', async () => {
  const missing = fixture({ messages: [answer('private', 'wrong')] });
  assert.equal(await missing.run({ job: { ...job, sessionId: 'orca_session_id:abc' } }), 'no_reply');
  assert.ok(missing.calls[1].args.includes('orca_session_id:abc'));
  assert.ok(!JSON.stringify(missing.packets).includes('private'));
  const truncated = fixture({ messages: [answer('好'.repeat(12000))] });
  await truncated.run();
  assert.equal(truncated.packets.at(-1).code, 'reply_truncated');
  assert.equal(truncated.packets.at(-1).reply, '好'.repeat(10922));
  const uncertain = fixture({ unknown: true });
  assert.equal(await uncertain.run(), 'unknown');
  assert.equal(uncertain.calls.filter(c => c.args[1] === 'send').length, 1);
  const denied = fixture({ revoked: true });
  assert.equal(await denied.run(), 'failed');
  assert.deepEqual(denied.calls.map(c => c.args[1]), ['create', 'close']);
});

test('plugin requires explicit opt-in before polling and executes only the job for the server grant', async t => {
  const api = {}, grantId = randomUUID(), f = fixture();
  const ops = [];
  let claimed = false;
  const send = async (url, options) => {
    if (url === endpoint) return Response.json({ ok: true, id, team: 'Demo', workerToken: 'w'.repeat(43) });
    assert.equal(url, endpoint.replace('connection', 'jobs'));
    assert.equal(options.headers.Authorization, 'Bearer ' + 'w'.repeat(43));
    const request = JSON.parse(options.body);
    ops.push(request);
    if (request.operation === 'enable') return Response.json({ ok: true, grantId });
    assert.equal(request.grantId, grantId);
    if (request.operation === 'poll' && !claimed) {
      claimed = true;
      return Response.json({ ok: true, job });
    }
    return Response.json({ ok: true });
  };
  const stop = registerPlugin({ panels: { handle: (key, fn) => { api[key.split('.')[1]] = fn; } } }, endpoint, {
    send, cli: f.cli, pollMs: 10, discover: async () => [{ id: meta.botId, name: 'Builder' }],
    listEnvironments: async () => [{ id: environment, name: 'Lab' }],
  });
  t.after(stop);
  const state = await api.connect({ ...meta, link: endpoint + '#' + 'r'.repeat(43) });
  assert.equal(state.connections[0].receiving, false);
  assert.deepEqual(await api.workspaces({ id }), [{ id: 'folder:app', name: 'app' }]);
  await assert.rejects(api.receive({ id, enable: true, workspaceId: 'elsewhere' }), /工作区/);
  assert.equal(ops.length, 0);
  await api.receive({ id, enable: true, workspaceId: meta.workspaceId });
  await t.waitFor(() => assert.ok(ops.some(o => o.status === 'replied')), { timeout: 2500, interval: 10 });
  const off = await api.receive({ id, enable: false });
  assert.equal(off.connections[0].receiving, false);
  assert.equal(ops.at(-1).operation, 'disable');
  assert.equal(f.calls.filter(c => c.args[1] === 'send').length, 1);
  assert.ok(!JSON.stringify(ops).includes('folder:app'));
});
