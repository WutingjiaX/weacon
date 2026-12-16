import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { probeExecutableOnPath, probeTraexCli } from '../dist/actions/tasks.js';
import { withUserLocalBin } from '../dist/provider-process-env.js';

test('lightweight Pi capability probe checks PATH executability without spawning the CLI', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-pi-probe-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = path.join(root, 'first');
  const second = path.join(root, 'second');
  fs.mkdirSync(first);
  fs.mkdirSync(second);
  fs.writeFileSync(path.join(first, 'pi'), 'not executable', { mode: 0o600 });
  fs.writeFileSync(path.join(second, 'pi'), '#!/bin/sh\nexit 99\n', { mode: 0o700 });

  assert.deepEqual(probeExecutableOnPath('pi', { PATH: `${first}${path.delimiter}${second}` }), { available: true });
  assert.deepEqual(probeExecutableOnPath('missing', { PATH: second }), { available: false });
});

test('provider environment includes the standard user-local bin exactly once', () => {
  const env = withUserLocalBin({ HOME: '/tmp/weacon-user', PATH: '/usr/bin:/bin' });
  assert.equal(env.PATH, '/tmp/weacon-user/.local/bin:/usr/bin:/bin');
  assert.equal(withUserLocalBin(env).PATH, env.PATH);
});

test('TraeX capability uses -h from the standard user-local install path', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-traex-probe-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, '.local', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(
    path.join(bin, 'traex'),
    '#!/bin/sh\nif [ "$1" = "-h" ]; then exit 0; fi\nif [ "$1" = "--version" ]; then echo "traecli test"; exit 0; fi\nexit 1\n',
    { mode: 0o700 },
  );

  assert.deepEqual(
    await probeTraexCli({ HOME: home, PATH: '/usr/bin:/bin' }),
    { available: true, version: 'traecli test' },
  );

  fs.writeFileSync(
    path.join(bin, 'traex'),
    '#!/bin/sh\nif [ "$1" = "-h" ]; then exit 0; fi\nexit 1\n',
    { mode: 0o700 },
  );
  assert.deepEqual(
    await probeTraexCli({ HOME: home, PATH: '/usr/bin:/bin' }),
    { available: true },
  );
});
