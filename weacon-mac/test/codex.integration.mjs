// Run explicitly on a machine with the native Codex CLI and a built Weacon Agent.
// The real agent installer and Codex run inside a new private home. All network
// requests for the synthetic device are confined to the fixture.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { randomBytes } from 'node:crypto'

const agent = path.resolve(process.argv[2] || fileURLToPath(new URL('../../weacon-agent', import.meta.url)))
const runtime = path.resolve(process.argv[3] || fileURLToPath(new URL('../runtime', import.meta.url)))
const base = 'https://isolated.invalid/weacon'
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-review-')))
const providerHome = path.join(home, '.codex')
const config = path.join(providerHome, 'config.toml')
const clean = { HOME: home, CODEX_HOME: providerHome, PATH: process.env.PATH, TMPDIR: home,
  USER: os.userInfo().username, SHELL: process.env.SHELL || '/bin/sh', ZDOTDIR: home }
const owner = 'test-owner'
const server = http.createServer()
const original = globalThis.fetch
const load = name => import(pathToFileURL(path.join(agent, 'dist', name + '.js')))
try {
  Object.assign(process.env, clean, { WEACON_URL: base, WEACON_AUTH: randomBytes(24).toString('base64url') })
  assert.equal(os.homedir(), home)
  fs.mkdirSync(providerHome, { mode: 0o700 })
  const { publishLocalControl } = await load('local-control')
  const { getAgentId } = await load('identity')
  const { handleLocalChatsBroker } = await load('local-chats/broker')
  const { fingerprint } = await load('local-chats/store')
  const { runPlugin } = await load('plugin-core/plugin-engine')
  const { readCodexHooks } = await load('plugin-core/plugin-codex')
  globalThis.fetch = (url, init) => {
    if (url.startsWith(base + '/api/agents/local-chats/status?')) {
      return Response.json({ ok: true, protocolVersion: 1, desktopTerminal: 1, ownerSsoId: owner })
    }
    assert.ok(url.startsWith('http://127.0.0.1:'))
    return original(url, init)
  }
  server.on('request', (req, res) => handleLocalChatsBroker(req, res,
    async () => Buffer.concat(await Array.fromAsync(req)).toString()))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  publishLocalControl(server.address().port, { transport: 'reverse-ws', weaconUrl: base }, fingerprint())
  const id = { base, owner, pid: process.pid, node: process.execPath, providerHome, binding: fingerprint(), agentId: getAgentId() }
  const run = async op => (await runPlugin(op, { provider: ['codex'], requireCurrentHook: true },
    { env: clean }))[0].status
  const helper = async input => {
    const child = spawn(process.execPath, [path.join(runtime, 'trust.mjs')],
      { cwd: home, env: clean, timeout: 45000, stdio: ['pipe', 'pipe', 'inherit'] })
    const done = once(child, 'close')
    child.stdin.end(JSON.stringify(input))
    const reply = Buffer.concat(await Array.fromAsync(child.stdout)).toString()
    assert.equal((await done)[0], 0)
    return JSON.parse(reply).ok
  }
  for (const format of ['json', 'toml']) {
    if (format === 'toml') {
      fs.writeFileSync(config, '[[hooks.SessionStart]]\n[[hooks.SessionStart.hooks]]\ntype="command"\ncommand="echo unrelated"\n')
    }
    assert.equal(await run('status'), 'not-installed')
    assert.equal(await run('install'), 'needs-trust')
    const before = fs.readFileSync(config)
    const manifest = fs.readdirSync(path.join(home, '.weacon/plugins')).find(f => /^codex-.*\.json$/.test(f))
    const record = JSON.parse(fs.readFileSync(path.join(home, '.weacon/plugins', manifest)))
    const script = fs.readFileSync(record.hookFile)
    fs.appendFileSync(record.hookFile, '\n// changed')
    assert.equal(await helper(id), false)
    fs.writeFileSync(record.hookFile, script)
    assert.equal(await helper({ ...id, owner: 'wrong' }), false)
    assert.deepEqual(fs.readFileSync(config), before)
    assert.equal(await helper(id), true)
    assert.equal(await run('doctor'), 'ready')
    const after = fs.readFileSync(config)
    assert.equal(await helper(id), true)
    assert.deepEqual(fs.readFileSync(config), after)
    const hooks = (await readCodexHooks(providerHome, home)).data[0].hooks.filter(h => h.source === 'user')
    assert.equal(hooks.filter(h => h.trustStatus === 'trusted').length, 5)
    if (format === 'toml') assert.equal(hooks.find(h => h.command === 'echo unrelated')?.trustStatus, 'untrusted')
    assert.equal(await run('uninstall'), 'uninstalled')
    console.log(format, 'PASS clean install, tamper and owner rejection, scoped trust, strict doctor, idempotent restart')
  }
} finally {
  globalThis.fetch = original
  server.closeAllConnections()
  server.close()
  fs.rmSync(home, { recursive: true, force: true })
}
