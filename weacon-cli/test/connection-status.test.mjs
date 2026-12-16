import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('connection status is parsed and cleared safely', async () => {
  const originalHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-cli-status-'));
  process.env.HOME = home;
  try {
    const status = await import(`../dist/connection-status.js?test=${Date.now()}`);
    const file = status.connectionStatusPath();
    fs.writeFileSync(file, JSON.stringify({
      state: 'visible',
      agentPid: 123,
      updatedAt: new Date().toISOString(),
    }));
    assert.equal(status.readConnectionStatus()?.state, 'visible');

    fs.writeFileSync(file, '{"state":"unknown"}');
    assert.equal(status.readConnectionStatus(), null);

    status.clearConnectionStatus();
    assert.equal(fs.existsSync(file), false);
  } finally {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
