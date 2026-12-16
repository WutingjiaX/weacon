import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isNewer,
  isStableVersion,
  shouldInstallAgentTarget,
} from '../dist/npm.js';
import {
  agentNativeReinstallArgs,
  ensureAgentNativeEnvironment,
  isUnsupportedAllowScriptsError,
  nodePtyPolicyArgs,
} from '../dist/npm-environment.js';

test('stable Agent versions require exactly three numeric components', () => {
  assert.equal(isStableVersion('1.2.3'), true);
  assert.equal(isStableVersion('1.2.10'), true);
  assert.equal(isStableVersion('v1.2.3'), false);
  assert.equal(isStableVersion('1.2'), false);
  assert.equal(isStableVersion('1.2.3-beta.1'), false);
});

test('Agent version comparison handles multi-digit components', () => {
  assert.equal(isNewer('1.2.10', '1.2.9'), true);
  assert.equal(isNewer('1.10.0', '1.9.9'), true);
  assert.equal(isNewer('1.2.3', '1.2.3'), false);
  assert.equal(isNewer('1.2.2', '1.2.3'), false);
});

test('Platform target convergence upgrades and downgrades exact Agent versions', () => {
  assert.equal(shouldInstallAgentTarget(null, '0.0.58'), true);
  assert.equal(shouldInstallAgentTarget('0.0.57', '0.0.58'), true);
  assert.equal(shouldInstallAgentTarget('0.0.59', '0.0.58'), true);
  assert.equal(shouldInstallAgentTarget('0.0.58', '0.0.58'), false);
});

test('native dependency repair persists the node-pty lifecycle allow-list', () => {
  assert.deepEqual(nodePtyPolicyArgs(), [
    'config',
    'set',
    'allow-scripts=node-pty',
    '--location=user',
  ]);
});

test('native dependency repair reinstalls the exact Agent with scripts enabled', () => {
  const args = agentNativeReinstallArgs(
    '@weacon/weacon-agent',
    '0.0.61',
    'https://registry.npmjs.org',
  );
  assert.deepEqual(args.slice(0, 3), ['install', '-g', '@weacon/weacon-agent@0.0.61']);
  assert.equal(args.includes('--ignore-scripts=false'), true);
  assert.equal(args.includes('--foreground-scripts'), true);
});

test('npm versions without allow-scripts support still proceed to native repair', async () => {
  const calls = [];
  const health = [
    { ok: false, detail: 'pty.node missing' },
    { ok: true, detail: 'loaded node-pty' },
  ];
  const repaired = await ensureAgentNativeEnvironment(
    {
      agentPackage: '@weacon/weacon-agent',
      targetVersion: '0.0.61',
      registry: 'https://registry.npmjs.org',
    },
    {
      checkNativeDependencies: async () => health.shift(),
      runNpm: async (args) => {
        calls.push(args);
        if (args[0] === 'config') {
          throw new Error('npm error `allow-scripts` is not a valid npm option');
        }
      },
    },
  );

  assert.equal(repaired, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1][0], 'install');
});

test('a failed reinstall succeeds when node-pty is loadable afterward', async () => {
  const health = [
    { ok: false, detail: 'pty.node missing' },
    { ok: true, detail: 'loaded compiled pty.node' },
  ];
  const repaired = await ensureAgentNativeEnvironment(
    {
      agentPackage: '@weacon/weacon-agent',
      targetVersion: '0.0.61',
      registry: 'https://registry.npmjs.org',
    },
    {
      checkNativeDependencies: async () => health.shift(),
      runNpm: async (args) => {
        if (args[0] === 'install') throw new Error('prepare failed after native build');
      },
    },
  );

  assert.equal(repaired, true);
});

test('unexpected npm policy errors remain fatal', () => {
  assert.equal(
    isUnsupportedAllowScriptsError(
      new Error('npm error `allow-scripts` is not a valid npm option'),
    ),
    true,
  );
  assert.equal(isUnsupportedAllowScriptsError(new Error('registry unavailable')), false);
});
