import assert from 'node:assert/strict';
import test from 'node:test';
import { PortInventory } from '../dist/port-inventory.js';

function port(number) {
  return {
    address: '0.0.0.0',
    port: number,
    pid: 42,
    process: 'node',
    command: 'vite',
    protected: false,
  };
}

test('inventory coalesces concurrent refreshes into one operating-system scan', async () => {
  let scans = 0;
  let release;
  const blocked = new Promise((resolve) => {
    release = resolve;
  });
  const inventory = new PortInventory(async () => {
    scans += 1;
    await blocked;
    return { complete: true, ports: [port(5173)] };
  });

  const first = inventory.refresh();
  const second = inventory.refresh();
  release();
  const [left, right] = await Promise.all([first, second]);
  assert.equal(scans, 1);
  assert.deepEqual(left, right);
});

test('inventory serves all consumers from the last complete in-memory snapshot', async () => {
  let scans = 0;
  const inventory = new PortInventory(async () => {
    scans += 1;
    return { complete: true, ports: [port(5173)] };
  });

  await inventory.refresh();
  const [portTab, scripts] = await Promise.all([inventory.read(), inventory.read()]);
  assert.equal(scans, 1);
  assert.deepEqual(portTab.ports, scripts.ports);
});

test('degraded attempts are published but do not replace the last complete snapshot', async () => {
  let degraded = false;
  const inventory = new PortInventory(async () =>
    degraded
      ? { complete: false, degradedReason: 'ss unavailable', ports: [] }
      : { complete: true, ports: [port(8080)] });
  const events = [];
  inventory.subscribe((snapshot) => events.push(snapshot));

  await inventory.refresh();
  degraded = true;
  await inventory.refresh();

  assert.equal(events.length, 2);
  assert.equal(events[1].complete, false);
  assert.deepEqual((await inventory.read()).ports, [port(8080)]);
});
