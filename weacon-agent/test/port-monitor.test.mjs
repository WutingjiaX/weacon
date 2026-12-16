import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  isIntranetReachablePort,
  notificationPorts,
  readPortMonitorSnapshot,
  reconcilePortSnapshot,
  startPortMonitor,
  writePortMonitorSnapshot,
} from '../dist/port-monitor.js';

function port(address, number, pid = 42) {
  return {
    address,
    port: number,
    pid,
    process: 'node',
    command: 'vite',
    protected: false,
  };
}

test('port monitor excludes loopback listeners', () => {
  assert.equal(isIntranetReachablePort(port('127.0.0.1', 5173)), false);
  assert.equal(isIntranetReachablePort(port('::1', 5173)), false);
  assert.equal(isIntranetReachablePort(port('0.0.0.0', 5173)), true);
  assert.equal(isIntranetReachablePort(port('10.0.0.8', 5173)), true);
});

test('new port must survive two reconciliations before it is persisted and notified', () => {
  const oldPort = port('0.0.0.0', 8080);
  const newPort = port('0.0.0.0', 5173);

  const first = reconcilePortSnapshot([oldPort], [oldPort, newPort], new Set());
  assert.deepEqual(first.persisted, [{ address: oldPort.address, port: oldPort.port }]);
  assert.deepEqual(first.discovered, []);

  const second = reconcilePortSnapshot(first.persisted, [oldPort, newPort], first.nextPending);
  assert.deepEqual(second.persisted, [
    { address: oldPort.address, port: oldPort.port },
    { address: newPort.address, port: newPort.port },
  ]);
  assert.deepEqual(second.discovered, [newPort]);
});

test('closed ports leave the snapshot and can be discovered again', () => {
  const listener = port('0.0.0.0', 5173);
  const closed = reconcilePortSnapshot([listener], [], new Set());
  assert.deepEqual(closed.persisted, []);
  const reopened = reconcilePortSnapshot(closed.persisted, [listener], closed.nextPending);
  const confirmed = reconcilePortSnapshot(reopened.persisted, [listener], reopened.nextPending);
  assert.deepEqual(confirmed.discovered, [listener]);
});

test('snapshot writes atomically and corrupt content is quarantined', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-port-monitor-'));
  const file = path.join(dir, 'state', 'port-monitor.json');
  const listener = port('0.0.0.0', 5173);
  try {
    writePortMonitorSnapshot(
      [{ address: listener.address, port: listener.port }],
      file,
      new Date('2026-07-24T00:00:00.000Z'),
    );
    assert.deepEqual(readPortMonitorSnapshot(file)?.ports, [{ address: listener.address, port: listener.port }]);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    fs.writeFileSync(file, '{invalid');
    assert.equal(readPortMonitorSnapshot(file), null);
    assert.equal(fs.readdirSync(path.dirname(file)).some((name) => name.startsWith('port-monitor.json.corrupt-')), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('degraded scans neither replace the baseline nor notify', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-port-monitor-degraded-'));
  const file = path.join(dir, 'state', 'port-monitor.json');
  const oldPort = port('0.0.0.0', 8080);
  let notifications = 0;
  try {
    writePortMonitorSnapshot([{ address: oldPort.address, port: oldPort.port }], file);
    const handle = startPortMonitor('http://unused', {
      stateFile: file,
      subscribe: (listener) => {
        listener({
          complete: false,
          degradedReason: 'ss unavailable',
          ports: [port('0.0.0.0', 5173)],
          scannedAt: new Date().toISOString(),
        });
        return () => undefined;
      },
      notify: async () => {
        notifications += 1;
        return true;
      },
    });
    await handle.stop();
    assert.deepEqual(readPortMonitorSnapshot(file)?.ports, [{ address: oldPort.address, port: oldPort.port }]);
    assert.equal(notifications, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('notification payload excludes command lines and user metadata', () => {
  assert.deepEqual(notificationPorts([port('0.0.0.0', 5173)]), [
    { address: '0.0.0.0', port: 5173, pid: 42, process: 'node' },
  ]);
});
