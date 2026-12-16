import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readCloudIdeEndpoint } from '../dist/cloud-ide.js';

test('reads the external endpoint for the actual local port', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-cloud-ide-'));
  const file = path.join(dir, 'forward_port.json');
  fs.writeFileSync(file, JSON.stringify({ exposed: [
    { local_port: 8800, cloud_port_port: 52400, remote_url: 'https://example.test' },
    { local_port: 51888, cloud_port_port: 52401, remote_url: 'https://agent.test' },
  ] }));
  assert.deepEqual(readCloudIdeEndpoint(51888, '10.2.3.4', file), { ip: '10.2.3.4', port: 52401 });
});

test('rejects missing host IP and missing port mappings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-cloud-ide-'));
  const file = path.join(dir, 'forward_port.json');
  fs.writeFileSync(file, JSON.stringify({ exposed: [] }));
  assert.throws(() => readCloudIdeEndpoint(51888, '', file), /MY_HOST_IP/);
  assert.throws(() => readCloudIdeEndpoint(51888, '10.2.3.4', file), /no external mapping/);
});
