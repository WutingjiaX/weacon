import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createWsWire as agentWire } from '../dist/ws-wire.js';
import { createWsWire as gatewayWire } from '../../platform/bin/agent-channel-wire.mjs';
import { until } from './ws-parity.fixture.mjs';

for (const [name, create, peer] of [['agent', agentWire, gatewayWire], ['gateway', gatewayWire, agentWire]]) {
  test(`${name}: framing interoperates with its independently shipped peer and leaves control traffic responsive`, async () => {
    const frames = [];
    const socket = { readyState: 1, bufferedAmount: 0, send: (raw) => frames.push(raw), terminate() {} };
    const wire = create(socket, true), reader = peer(socket, true);
    try {
      const message = { version: 1, connectionId: 'connection', type: 'action.result', payload: { text: '😀中文'.repeat(400_000) } };
      socket.bufferedAmount = 2 * 1024 * 1024;
      wire.send(message);
      wire.send({ type: 'agent.report', connectionId: 'connection', payload: {} });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(frames.length, 1, 'backpressured history cannot block a small control frame');
      socket.bufferedAmount = 0;
      let restored;
      await until(() => {
        for (const frame of frames.splice(0)) {
          const decoded = reader.decode(frame, 'connection');
          if (decoded && JSON.parse(decoded).type === 'action.result') restored = JSON.parse(decoded);
        }
        return restored;
      });
      assert.deepEqual(restored, message);
    } finally { wire.stop(); reader.stop(); }
  });
  test(`${name}: legacy peers retain unchunked messages and malformed chunks are rejected`, () => {
    const frames = [];
    const socket = { readyState: 1, bufferedAmount: 0, send: (raw) => frames.push(raw), terminate() {} };
    const legacy = create(socket), wire = create(socket, true);
    try {
      const plain = { type: 'echo', payload: { text: 'x'.repeat(2 * 1024 * 1024) } };
      legacy.send(plain); assert.deepEqual(JSON.parse(frames[0]), plain);
      const frame = { type: 'transport.chunk', connectionId: 'connection', payload: { id: randomUUID(), index: 0, total: 2, data: 'eA==' } };
      assert.throws(() => legacy.decode(JSON.stringify(frame), 'connection'), /invalid chunk connection/);
      assert.throws(() => wire.decode(JSON.stringify(frame), 'superseded'), /invalid chunk connection/);
      for (const payload of [{ ...frame.payload, index: 1 }, { ...frame.payload, data: '!' }, { ...frame.payload, total: -1 }]) {
        assert.throws(() => wire.decode(JSON.stringify({ ...frame, payload }), 'connection'), /invalid chunk|missing message/);
      }
      assert.equal(wire.decode(JSON.stringify(frame), 'connection'), null);
      assert.throws(() => wire.decode(JSON.stringify(frame), 'connection'), /unordered/);
    } finally { legacy.stop(); wire.stop(); }
  });
}
