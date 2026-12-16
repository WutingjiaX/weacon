import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
const source = fs.readFileSync(new URL('../module/agents/update-flow.ts', import.meta.url), 'utf8');
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 } }).outputText;
const { advanceDeviceUpdate } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
const job = () => ({ actionId: 'job', agentId: 'machine', ownerSsoId: 'owner', targetVersion: '1.2.3', weaconUrl: 'https://fixture', stage: 'updating-agent', createdAt: Date.now() });
const row = status => ({ provider: 'codex', providerHome: '/custom/codex', status });
function dependencies() {
  const calls = [];
  return { calls, update: async () => { calls.push('update'); return { accepted: true, result: { updated: false } }; },
    ready: async () => { calls.push('ready'); return true; },
    plugins: async () => { calls.push('plugins'); return [row('needs-trust')]; },
    verify: async () => { calls.push('verify'); return [row('needs-trust')]; } };
}
test('unchanged Agent versions still reconcile and verify installed plugins', async () => {
  const deps = dependencies(); let current = job();
  for (let i = 0; i < 4; i++) current = await advanceDeviceUpdate(current, deps);
  assert.equal(current.stage, 'done'); assert.equal(current.outcome, 'needs-action');
  assert.deepEqual(deps.calls, ['update', 'ready', 'plugins', 'verify']);
  assert.equal(current.pluginResults[0].providerHome, '/custom/codex');
});
test('offline reconnect cannot advance into plugin mutation, then resumes from durable stage', async () => {
  const deps = dependencies(); deps.ready = async () => false;
  const current = await advanceDeviceUpdate({ ...job(), stage: 'reconnecting' }, deps);
  assert.equal(current.stage, 'reconnecting'); assert.equal(deps.calls.length, 0);
  deps.ready = async () => true;
  assert.equal((await advanceDeviceUpdate(JSON.parse(JSON.stringify(current)), deps)).stage, 'updating-plugin');
});
test('agent rejection fails and uncertain dispatch waits for an action receipt', async () => {
  const deps = dependencies(); deps.update = async () => ({ accepted: false, error: 'rejected' });
  assert.equal((await advanceDeviceUpdate(job(), deps)).stage, 'failed');
  deps.update = async () => ({ accepted: false, uncertain: true });
  const waiting = await advanceDeviceUpdate(job(), deps);
  assert.equal(waiting.stage, 'updating-agent');
  assert.equal(waiting.awaitingAgentReceipt, true);
  const stale = await advanceDeviceUpdate({ ...waiting, startedAt: 1 }, deps);
  assert.equal(stale.stage, 'unknown');
  assert.equal((await advanceDeviceUpdate(stale, deps)).stage, 'unknown');
  deps.update = async () => ({ accepted: true, result: { codexNotInstalled: true } });
  const recovered = await advanceDeviceUpdate(stale, deps);
  assert.equal(recovered.stage, 'reconnecting');
  assert.equal(recovered.awaitingAgentReceipt, undefined);
  assert.ok(recovered.startedAt > 1);
});
test('verification distinguishes no plugin, fully ready and partial failure', async () => {
  for (const [results, expected] of [[[], 'success'], [[row('ready')], 'success'], [[row('failed')], 'partial-failure']]) {
    const deps = dependencies(); deps.verify = async () => results;
    const current = await advanceDeviceUpdate({ ...job(), stage: 'verifying' }, deps);
    assert.equal(current.outcome, expected);
  }
});
test('queued machines do not time out before first dispatch, unknown machines can reconnect later', async () => {
  const deps = dependencies();
  const current = await advanceDeviceUpdate({ ...job(), createdAt: 0 }, deps);
  assert.equal(current.stage, 'reconnecting');
  const unknown = await advanceDeviceUpdate({ ...job(), stage: 'reconnecting', startedAt: 1 }, deps);
  assert.equal(unknown.stage, 'unknown');
  const resumed = await advanceDeviceUpdate(unknown, deps);
  assert.equal(resumed.stage, 'updating-plugin'); assert.ok(resumed.startedAt > 1);
});
