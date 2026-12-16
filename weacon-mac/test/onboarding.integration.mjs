// Opt-in extension of platform/bin/desktop-device-link.test.mjs.
// Run inside node --test with a temporary database, WS gateway and fresh Home.
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { promisify } from 'node:util'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { handleLocalChatsBroker } from '../../weacon-agent/dist/local-chats/broker.js'
import { publishLocalControl } from '../../weacon-agent/dist/local-control.js'
import { trustWeacon } from '../runtime/codex-trust.mjs'

export async function verifyPluginStartup({ home, gateway, base, agentId, binding, key, verify }) {
  const dir = fileURLToPath(new URL('../native/Sources/WeaconCore', import.meta.url))
  const program = join(home, 'PluginStartup')
  await promisify(execFile)('swiftc', ['-parse-as-library', '-swift-version', '5',
    ...readdirSync(dir).filter(f => f.endsWith('.swift')).map(f => join(dir, f)),
    fileURLToPath(new URL('./PluginStartup.swift', import.meta.url)), '-o', program], { timeout: 90000 })
  const scopedEnv = { HOME: home, TMPDIR: home, ZDOTDIR: home,
    WEACON_URL: base, WEACON_AUTH: key, CODEX_HOME: join(home, '.codex'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'), WEACON_CLAUDE_CONFIG_DIR: join(home, '.claude'),
    PI_CODING_AGENT_DIR: join(home, '.pi/agent'), TRAE_HOME: join(home, '.trae') }
  const previous = Object.keys(scopedEnv).map(name => [name, process.env[name]])
  const fetch = globalThis.fetch
  const server = createServer((req, res) => handleLocalChatsBroker(req, res,
    async () => Buffer.concat(await Array.fromAsync(req)).toString()))
  let child
  try {
    Object.assign(process.env, scopedEnv)
    assert.equal(homedir(), home)
    // Only these two endpoints are outside the WS fixture. Never contact a live account.
    globalThis.fetch = (url, opts) => {
      if (typeof url === 'string' && url.startsWith(base + '/api/agents/local-chats/status?')) {
        return Response.json({ ok: true, protocolVersion: 1, ownerSsoId: 'owner', desktopTerminal: 1 })
      }
      if (url === base + '/api/callback') return Response.json({ ok: true })
      assert.equal(new URL(url).hostname, '127.0.0.1')
      return fetch(url, opts)
    }
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    publishLocalControl(server.address().port, { transport: 'reverse-ws', weaconUrl: base }, binding)
    child = spawn(program, [], { stdio: ['pipe', 'pipe', 'inherit'], timeout: 90000 })
    const exit = once(child, 'exit')
    const rounds = []
    for await (const msg of createInterface({ input: child.stdout })) {
      const req = JSON.parse(msg)
      let reply
      switch (req.type) {
        case 'linked':
          reply = { base, binding, agentId, home }
          break
        case 'verify':
          assert.equal((await verify()).state, 'connected')
          reply = { ok: true }
          break
        case 'trust':
          assert.equal(req.providerHome, process.env.CODEX_HOME)
          assert.equal(await trustWeacon({ owner: 'owner', providerHome: req.providerHome,
            pid: process.pid, node: process.execPath, base, binding, agentId }), 5)
          reply = { ok: true }
          break
        case 'outcome':
          assert.equal(req.state, 'ready')
          rounds.push(req.states)
          reply = { ok: true }
          break
        default: {
          assert.ok(['plugin-status', 'plugin-install', 'aiagent-capabilities'].includes(req.type))
          if (req.type === 'plugin-install') assert.deepEqual(req.payload.providers, ['codex', 'claude-code'])
          const answer = await gateway.dispatch(req.type, req.payload, 30000)
          assert.equal(answer.ok && answer.body.ok, true)
          reply = { ...answer, agentId }
        }
      }
      child.stdin.write(JSON.stringify(reply) + '\n')
    }
    assert.equal((await exit)[0], 0)
    assert.deepEqual(rounds, [['checking', 'installing', 'verifying'], ['checking']])
    console.log('PASS Swift startup over WS: fresh install, scoped Weacon trust, live status, no reinstall on reopen')
  } finally {
    child?.kill()
    server.closeAllConnections()
    server.close()
    globalThis.fetch = fetch
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}
