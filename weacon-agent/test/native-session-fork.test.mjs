import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

// Opt-in: real, locally installed provider CLIs, isolated homes and loopback
// model servers. No real credentials, model requests or workspace edits.
const execute = promisify(execFile);
for (const provider of ['codex', 'traex', 'claude', 'pi']) {
  test(`${provider}: native fork restores the current context and continues without replaying its tool`, {
    skip: process.env.WEACON_NATIVE_FORK_TEST !== '1', timeout: 30_000,
  }, async () => {
    const appServer = provider === 'codex' || provider === 'traex';
    const file = fileURLToPath(new URL(`./native-fork/${appServer ? 'app-server' : provider}.mjs`, import.meta.url));
    const { stdout } = await execute(process.execPath, [file, ...(appServer ? [provider] : [])], { timeout: 25_000 });
    assert.match(stdout, /"toolNotReplayed":true/);
    assert.match(stdout, appServer ? /"modelReceivedCurrent":true/ : /"includesCurrent":true/);
  });
}
