import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startServer } from '../dist/server.js';
import { getAgentId } from '../dist/identity.js';
import { publishLocalControl } from '../dist/local-control.js';

test('WS CLI callback broker preserves the conventional 404 and requires local authorization and owner-notify semantics', async () => {
  const previousHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-ws-cli-callback-'));
  process.env.HOME = home;
  let server;
  const call = (handle, body, token = '') => fetch(`http://127.0.0.1:${handle.port}/internal/ws-callback`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  try {
    const regular = await startServer(0);
    try { assert.equal((await call(regular, {})).status, 404); } finally { await regular.close(); }
    const received = [];
    server = await startServer(0, { wsCallback: async (body) => { received.push(body); return true; } });
    const local = publishLocalControl(server.port, { transport: 'reverse-ws', weaconUrl: 'https://example.test/weacon' });
    const body = { eventId: randomUUID(), agentId: getAgentId(), version: 'spoofed', actionType: 'agent-notify', type: 'notify', notify: true, payload: { message: 'hello' } };
    assert.equal((await call(server, body)).status, 401);
    for (const patch of [{ agentId: 'other-agent' }, { actionType: 'task-chat-send' }, { type: 'done' }, { actionId: 'other-action' }, { notify: false }]) {
      assert.equal((await call(server, { ...body, ...patch }, local.token)).status, 400);
    }
    assert.equal(received.length, 0);
    const result = await call(server, body, local.token);
    assert.equal((await result.json()).delivered, true);
    assert.equal(received[0].eventId, body.eventId); assert.notEqual(received[0].version, 'spoofed');
  } finally {
    await server?.close();
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
