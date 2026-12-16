import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

const execFileAsync = promisify(execFile);
const cliPath = path.resolve('dist/cli.js');

test('update is a standalone CLI self-update with no Agent startup options', async () => {
  const { stdout } = await execFileAsync(process.execPath, [cliPath, 'update', '--help']);

  assert.match(stdout, /update weacon-cli itself/);
  assert.doesNotMatch(stdout, /agent-version|weacon-url|control-port|timeout/);
});
