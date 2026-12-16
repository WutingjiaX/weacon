import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { agentVersionArgs, prepareStartupAgent } from '../dist/startup-agent.js';

test('start accepts an omitted agent version', () => {
  const stdout = execFileSync(
    process.execPath,
    ['dist/cli.js', 'start', '--help'],
    { cwd: new URL('..', import.meta.url), encoding: 'utf8' },
  );

  assert.match(stdout, /--agent-version <version>/);
  assert.match(stdout, /--ws/);
  assert.match(stdout, /--advertise-ip <ip>/);
  assert.match(stdout, /otherwise use the installed\s+weacon-agent/);
  assert.doesNotMatch(stdout, /required option/);
});

test('launcher only forwards agent-version when explicitly provided', () => {
  assert.deepEqual(agentVersionArgs(undefined), []);
  assert.deepEqual(agentVersionArgs('0.0.105'), ['--agent-version', '0.0.105']);
});

test('startup skips target convergence when agent-version is omitted', async () => {
  let calls = 0;
  const ensureTarget = async () => {
    calls += 1;
    return { from: null, to: null, updated: false };
  };

  assert.equal(await prepareStartupAgent(undefined, ensureTarget), 'installed');
  assert.equal(calls, 0);
  assert.equal(await prepareStartupAgent('0.0.105', ensureTarget), 'targeted');
  assert.equal(calls, 1);
});


test('invalid advertise-ip fails before starting a supervisor', () => {
  for (const ip of ['bad', '::1', '0.0.0.0', '224.0.0.1']) {
    assert.throws(() => execFileSync(process.execPath, ['dist/cli.js', 'start', '--advertise-ip', ip], {
      cwd: new URL('..', import.meta.url), encoding: 'utf8', stdio: 'pipe',
    }), (error) => /must be a unicast IPv4/.test(error.stderr) && !/supervisor started/.test(error.stdout));
  }
});
