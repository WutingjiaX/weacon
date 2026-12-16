import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createIpResolver, fallbackIp, ipv4Candidates, resolveAdvertisedEndpoint, routeSourceIp, validateAdvertiseIp } from '../dist/advertised-ip.js';
import { getLocalIp } from '../dist/identity.js';

const bridge = { name: 'br-4910623588c8', address: '172.18.0.1' };
const eth0 = { name: 'eth0', address: '10.0.0.134' };
const iface = (address, internal = false) => ({ family: 'IPv4', address, internal });

test('real incident: bridge enumerated before eth0 never wins fallback', (t) => {
  t.mock.method(os, 'networkInterfaces', () => ({
    [bridge.name]: [iface(bridge.address)], lo: [iface('127.0.0.1', true)],
    eth0: [iface(eth0.address)], docker0: [iface('172.17.0.1')],
    veth123: [iface('172.19.0.1')], cni0: [iface('10.244.0.1')],
  }));
  assert.equal(getLocalIp(), eth0.address);
  assert.deepEqual(fallbackIp(ipv4Candidates()), eth0);
});

test('route source selects the correct physical NIC, regardless of order or private range', async () => {
  for (const address of ['172.24.8.9', '192.168.12.34', eth0.address]) {
    const getIp = await createIpResolver('https://platform', {
      candidates: () => [bridge, { name: 'eth1', address: '10.0.0.9' }, { name: 'eth0', address }],
      route: async () => address, log: () => {},
    });
    assert.equal(getIp(), address);
  }
});

test('route failures, unavailable source and bridge route fall back safely', async () => {
  for (const route of [async () => { throw Error('DNS failed'); }, async () => '10.9.9.9', async () => bridge.address]) {
    const getIp = await createIpResolver('https://platform', {
      candidates: () => [bridge, eth0], route, log: () => {},
    });
    assert.equal(getIp(), eth0.address);
  }
  assert.equal(fallbackIp([{ name: 'eth0', address: '192.168.1.2' }]).address, '192.168.1.2');
});

test('no usable address blocks direct reports but permits reverse transport', async () => {
  const options = { candidates: () => [bridge], route: async () => undefined, log: () => {} };
  const direct = await createIpResolver('https://platform', options);
  assert.throws(direct, /No usable advertised IPv4/);
  const reverse = await createIpResolver('https://platform', { ...options, allowLoopback: true });
  assert.equal(reverse(), '127.0.0.1');
  assert.deepEqual(ipv4Candidates({ eth0: [iface('169.254.1.2'), iface('0.0.0.0'), iface('224.0.0.1')] }), []);
});

test('heartbeats cache routes, refresh once in flight, retain valid old IP on failure and recover NIC changes', async () => {
  let time = 0;
  let available = [bridge, eth0];
  let calls = 0;
  let release;
  const getIp = await createIpResolver('https://platform', {
    now: () => time, candidates: () => available, log: () => {},
    route: async () => { calls++; if (calls === 1) return eth0.address; return new Promise((resolve) => { release = resolve; }); },
  });
  for (let i = 0; i < 20; i++) assert.equal(getIp(), eth0.address);
  assert.equal(calls, 1);
  time = 60_001;
  for (let i = 0; i < 20; i++) assert.equal(getIp(), eth0.address);
  assert.equal(calls, 2);
  release(undefined);
  await delay(0);
  assert.equal(getIp(), eth0.address);
  available = [bridge, { name: 'eth1', address: '192.168.1.2' }];
  assert.equal(getIp(), '192.168.1.2');
  time += 60_001;
  getIp();
  release('192.168.1.2');
  await delay(0);
  assert.equal(getIp(), '192.168.1.2');
});

test('explicit IP bypasses discovery and supports a NAT address absent from local NICs', async () => {
  for (const value of ['', 'bad', '1.2.3.4; echo injected', '::1', '0.0.0.0', '224.0.0.1']) {
    assert.throws(() => validateAdvertiseIp(value), /unicast IPv4/);
  }
  const endpoint = await resolveAdvertisedEndpoint('not-a-url', 51888, { advertiseIp: '10.0.0.134' });
  assert.deepEqual(endpoint, { ip: '10.0.0.134', port: 51888 });
});

test('Linux route lookup uses bounded argv invocation and tolerates bad output/missing command/timeout', { skip: process.platform !== 'linux' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-iproute-'));
  const originalPath = process.env.PATH;
  process.env.PATH = dir;
  t.after(() => { process.env.PATH = originalPath; fs.rmSync(dir, { recursive: true, force: true }); });
  const file = path.join(dir, 'ip');
  const script = (body) => fs.writeFileSync(file, `#!${process.execPath}\n${body}`, { mode: 0o700 });
  script(`if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(['-j','-4','route','get','10.1.2.3'])) process.exit(1); console.log('[{"prefsrc":"10.0.0.134"}]');`);
  assert.equal(await routeSourceIp('https://10.1.2.3/weacon'), eth0.address);
  script(`console.log('malformed');`);
  assert.equal(await routeSourceIp('https://10.1.2.3'), undefined);
  script(`console.log('[{"prefsrc":"169.254.1.2"}]');`);
  assert.equal(await routeSourceIp('https://10.1.2.3'), undefined);
  script('setTimeout(() => {}, 10000);');
  assert.equal(await routeSourceIp('https://10.1.2.3'), undefined);
  fs.unlinkSync(file);
  assert.equal(await routeSourceIp('https://10.1.2.3'), undefined);
});


test('Cloud IDE keeps mapped IP/port and explicit IP only overrides the address', async (t) => {
  const previousMapping = process.env.WEACON_PORT_MAPPING_FILE;
  process.env.WEACON_PORT_MAPPING_FILE = '/fixtures/port-forwarding.json';
  t.after(() => {
    if (previousMapping == null) delete process.env.WEACON_PORT_MAPPING_FILE;
    else process.env.WEACON_PORT_MAPPING_FILE = previousMapping;
  });
  const read = fs.readFileSync.bind(fs);
  t.mock.method(fs, 'readFileSync', (file, ...args) => file === '/fixtures/port-forwarding.json'
    ? JSON.stringify({ exposed: [{ local_port: 51888, cloud_port_port: 52401 }] }) : read(file, ...args));
  const old = process.env.MY_HOST_IP;
  process.env.MY_HOST_IP = '10.2.3.4';
  t.after(() => { if (old === undefined) delete process.env.MY_HOST_IP; else process.env.MY_HOST_IP = old; });
  assert.deepEqual(await resolveAdvertisedEndpoint('https://platform', 51888, { cloudIde: true }),
    { ip: '10.2.3.4', port: 52401 });
  assert.deepEqual(await resolveAdvertisedEndpoint('https://platform', 51888, { cloudIde: true, advertiseIp: eth0.address }),
    { ip: eth0.address, port: 52401 });
});

test('HTTP report consumes the selected endpoint and cannot become visible without a usable direct IP', async (t) => {
  const { reportToWeacon } = await import('../dist/report.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-ip-report-'));
  t.mock.method(os, 'homedir', () => home);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let body;
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    calls++;
    body = JSON.parse(init.body);
    return new Response('{}', { status: 200 });
  });
  const getIp = await createIpResolver('https://platform', {
    candidates: () => [bridge, eth0], route: async () => eth0.address, log: () => {},
  });
  assert.equal(await reportToWeacon('https://platform', 51888, 'binding', true, false,
    undefined, { get ip() { return getIp(); }, port: 51888 }), true);
  assert.equal(body.ip, eth0.address);
  assert.equal(body.port, 51888);
  const noIp = await createIpResolver('https://platform', {
    candidates: () => [bridge], route: async () => undefined, log: () => {},
  });
  assert.equal(await reportToWeacon('https://platform', 51888, 'binding', true, false,
    undefined, { get ip() { return noIp(); }, port: 51888 }), false);
  assert.equal(calls, 1);
});
