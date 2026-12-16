import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('a rejected registration publishes a fatal supervised connection state', async () => {
  const originalHome = process.env.HOME;
  const originalSupervised = process.env.WEACON_CLI_SUPERVISED;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-agent-status-'));
  process.env.HOME = home;
  process.env.WEACON_CLI_SUPERVISED = '1';
  const server = http.createServer((_req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end('{"ok":false}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { reportToWeacon } = await import(`../dist/report.js?test=${Date.now()}`);
    const address = server.address();
    assert.equal(typeof address, 'object');
    const connected = await reportToWeacon(`http://127.0.0.1:${address.port}`, 51888, 'expired');
    assert.equal(connected, false);
    const status = JSON.parse(fs.readFileSync(path.join(home, '.weacon', 'weacon-agent-connection.json'), 'utf8'));
    assert.equal(status.state, 'fatal');
    assert.match(status.message, /HTTP 401/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalSupervised === undefined) delete process.env.WEACON_CLI_SUPERVISED;
    else process.env.WEACON_CLI_SUPERVISED = originalSupervised;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
