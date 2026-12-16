import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSsListeningPorts } from '../dist/actions/ports.js';

test('parseSsListeningPorts keeps privileged and unprivileged listeners', () => {
  const output = [
    'LISTEN 0 511 0.0.0.0:80 0.0.0.0:*',
    'LISTEN 0 511 0.0.0.0:4600 0.0.0.0:*',
    'LISTEN 0 511 *:51888 *:*',
    'LISTEN 0 128 [::]:22 [::]:*',
  ].join('\n');

  assert.deepEqual(parseSsListeningPorts(output), [
    { address: '::', port: 22 },
    { address: '0.0.0.0', port: 80 },
    { address: '0.0.0.0', port: 4600 },
    { address: '*', port: 51888 },
  ]);
});

test('parseSsListeningPorts ignores malformed rows and deduplicates sockets', () => {
  const output = [
    'LISTEN 0 511 127.0.0.1:60001 0.0.0.0:*',
    'LISTEN 0 511 127.0.0.1:60001 0.0.0.0:*',
    'not an ss row',
  ].join('\n');

  assert.deepEqual(parseSsListeningPorts(output), [{ address: '127.0.0.1', port: 60001 }]);
});
