import assert from 'node:assert/strict'
import test from 'node:test'
import { hash } from 'node:crypto'
import { hookSource } from '../../weacon-agent/src/local-chats/hook-resource.ts'
import { reviewHooks, adapterDigest } from '../runtime/codex-trust.mjs'

const file = '/Users/some.one/.codex/hooks.json'
const command = "'node' 'adapter.cjs'"
const expected = { file, entries: [{ event: 'SessionStart', handler: { command } }] }
const row = {
  sourcePath: file, key: file + ':session_start:1:0', currentHash: 'sha256:' + 'd'.repeat(64),
  eventName: 'sessionStart', enabled: true, isManaged: false, handlerType: 'command', matcher: null,
  async: false, timeoutSec: 3, source: 'user', trustStatus: 'untrusted', command,
}

test('only the reviewed, enabled Weacon entry gets a scoped hash, never a neighbouring hook', () => {
  const other = { ...row, key: file + ':session_start:0:0', command: 'echo unrelated' }
  const edit = { keyPath: 'hooks.state."' + row.key + '".trusted_hash', value: row.currentHash, mergeStrategy: 'upsert' }
  assert.deepEqual(reviewHooks(expected, [other, row]), [edit])
  assert.deepEqual(reviewHooks(expected, [other, { ...row, trustStatus: 'modified' }]), [edit])
  assert.deepEqual(reviewHooks(expected, [other, { ...row, trustStatus: 'trusted' }]), [])
})

test('reject ambiguous, changed, disabled, managed and project hook entries', () => {
  for (const change of [
    { key: 'forged' }, { command: command + ' extra' }, { sourcePath: file + '.other' },
    { trustStatus: 'unknown' }, { async: true }, { timeoutSec: 11 }, { currentHash: 'bad' },
    { source: 'project' }, { enabled: false }, { isManaged: true }, { pluginId: 'another' },
    { matcher: 'something' }, { handlerType: 'mcp' }, { eventName: 'sessionEnd' },
  ]) assert.throws(() => reviewHooks(expected, [{ ...row, ...change }]))
  assert.throws(() => reviewHooks(expected, [row, row]))
  assert.throws(() => reviewHooks(expected, [row, { ...row, command: 'other' }]))
})

test('the bundled Codex hook matches the reviewed Weacon adapter', () => {
  assert.equal(hash('sha256', hookSource), adapterDigest)
})
