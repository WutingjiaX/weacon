import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { launchOptions, link } from '../runtime/device.mjs'

const base = 'https://fixture.invalid/tenant/weacon'
const input = { base, cookie: 'weacon_session=app.session.cookie', owner: 'alice' }
const agentId = randomUUID()
const key = randomBytes(24).toString('base64url')
const binding = randomBytes(32).toString('hex')
const control = {
  url: 'http://127.0.0.1:51889', token: randomBytes(32).toString('base64url'),
  transport: 'reverse-ws', pid: process.pid, weaconUrl: base, bindingFingerprint: binding,
}

function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'weacon-mac-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = name => join(root, name)
  const save = (name, data) => fs.writeFileSync(file(name), typeof data === 'string' ? data : JSON.stringify(data), { mode: 0o600 })
  const fixture = {
    root, file, save, calls: [], grants: [], launches: [], state: 'new', local: {}, id: agentId,
    activate(overrides = {}) {
      save('agent-id', this.id)
      save('agent-local-control.json', { ...control, ...overrides })
      this.state = 'connected'
    },
    run(op = 'probe', extra = {}) {
      return link({ ...input, op, ...extra }, {
        root, wait: async () => {},
        launch: async args => {
          this.launches.push(args)
          if (this.failLaunch) throw new Error('private: ' + key)
          this.activate()
        },
        send: async (url, options) => {
          this.calls.push(url)
          const body = JSON.parse(options.body)
          assert.equal(options.redirect, 'error')
          if (url === control.url + '/internal/local-chats/desktop-terminal') {
            assert.equal(options.headers.authorization, 'Bearer ' + control.token)
            assert.equal(options.headers.cookie, undefined)
            assert.deepEqual(body, { operation: 'status' })
            return Response.json({ ok: true, connected: true, agentId: this.id,
              environment: base, binding, ownerSsoId: 'alice', ...this.local })
          }
          assert.equal(options.headers.cookie, input.cookie)
          assert.equal(options.headers.authorization, undefined)
          if (this.reject) return Response.json({ code: this.reject.code, error: key }, { status: this.reject.status })
          if (url === base + '/api/auth/desktop-device') {
            if (body.binding) assert.deepEqual(body, { agentId: this.id, port: 51889, binding })
            return Response.json({ ok: true, state: this.state })
          }
          assert.equal(url, base + '/api/devbox/keys')
          assert.equal(body.deviceType, 'local')
          assert.equal(fs.readFileSync(file('agent-id'), 'utf8').trim(), body.desktop.agentId)
          this.id = body.desktop.agentId
          this.grants.push(body.desktop)
          return Response.json({ ok: true, key, deviceType: 'local', agentVersion: this.release ?? '0.0.217' })
        },
      })
    },
  }
  return fixture
}

test('first probe is read-only, connect once, then reopen using live broker and server evidence', async t => {
  const f = fixture(t)
  assert.deepEqual(await f.run(), { state: 'unbound' })
  assert.deepEqual(fs.readdirSync(f.root), [])
  assert.deepEqual(await f.run('connect'), { state: 'ready', agentId: f.id, binding })
  assert.deepEqual(await f.run(), { state: 'ready', agentId: f.id, binding })
  assert.deepEqual(await f.run('connect'), { state: 'ready', agentId: f.id, binding })
  assert.equal(f.launches.length, 1)
  assert.equal(f.grants.length, 1)
  assert.equal(f.launches[0].agentVersion, '0.0.217')
  fs.mkdirSync(f.file('runtime/agent'), { recursive: true })
  fs.writeFileSync(f.file('runtime/agent/package.json'), JSON.stringify({ version: '0.0.218' }))
  const { options, args } = launchOptions({ ...f.launches[0], runtime: f.file('runtime') })
  assert.equal(options.env.WEACON_SOURCE_AGENT_VERSION, '0.0.218')
  assert.equal(options.env.WEACON_AUTH, key)
  assert.equal(options.env.WEACON_TASK_CONTEXT_TOKEN, undefined)
  assert.ok(!JSON.stringify(options).includes(input.cookie))
  assert.ok(!args.join(' ').includes(key))
  assert.equal(options.env.npm_config_prefix, f.file('mac-runtime'))
  assert.deepEqual(args.slice(1), ['start', '--weacon-url', base, '--ws'])
  const receipt = f.file('mac-links/' + fs.readdirSync(f.file('mac-links'))[0])
  assert.equal(fs.statSync(receipt).mode & 0o777, 0o600)
  assert.equal(fs.readFileSync(receipt, 'utf8').trim(), f.grants[0].requestId)
})

test('existing manual WS binding needs neither a receipt nor another key', async t => {
  const f = fixture(t)
  f.activate()
  assert.equal((await f.run()).state, 'ready')
  assert.deepEqual(f.calls, [control.url + '/internal/local-chats/desktop-terminal', base + '/api/auth/desktop-device'])
  f.state = 'bound'
  assert.equal((await f.run()).state, 'error')
  fs.unlinkSync(f.file('agent-local-control.json'))
  assert.equal((await f.run('connect')).state, 'error')
  assert.equal(f.grants.length, 0)
})

test('failed installation and automatic restart recover only the original scoped request', async t => {
  const f = fixture(t)
  f.failLaunch = true
  const rejected = await f.run('connect')
  assert.equal(rejected.state, 'error')
  assert.ok(!JSON.stringify(rejected).includes(key))
  f.failLaunch = false
  assert.equal((await f.run('connect')).state, 'ready')
  fs.unlinkSync(f.file('agent-local-control.json'))
  f.state = 'bound'
  for (const extra of [{ owner: 'bob' }, { base: base + '-other' }]) {
    assert.equal((await f.run('probe', extra)).state, 'error')
  }
  assert.equal((await f.run()).state, 'ready')
  assert.equal(f.grants.length, 3)
  assert.equal(new Set(f.grants.map(g => g.requestId)).size, 1)
})

test('mismatched or unsafe broker is never contacted and never replaced', async t => {
  const f = fixture(t)
  for (const change of [{ url: 'http://127.0.0.1:51889@other' }, { transport: 'direct-http' },
    { weaconUrl: 'https://other.invalid' }, { bindingFingerprint: '' }, { url: 'http://localhost:51889' }]) {
    f.activate(change)
    assert.equal((await f.run('connect')).state, 'error')
  }
  f.activate()
  fs.chmodSync(f.file('agent-local-control.json'), 0o644)
  assert.equal((await f.run()).state, 'error')
  assert.deepEqual(f.calls, [])
})

test('stale PID, owner, binding, environment and connection flags cannot authorize the app', async t => {
  const f = fixture(t)
  for (const mismatch of [{ agentId: 'different' }, { ownerSsoId: 'bob' }, { connected: false },
    { bindingRejected: true }, { binding: 'bad' }, { environment: base + '-other' }]) {
    f.activate()
    f.local = mismatch
    assert.equal((await f.run()).state, 'error')
  }
  f.activate({ pid: 0 })
  f.state = 'bound'
  assert.equal((await f.run()).state, 'error')
  assert.equal(f.grants.length, 0)
})

test('no credential disclosure on expired session, conflicting owner, invalid version or insecure URL', async t => {
  const f = fixture(t)
  assert.equal((await f.run('connect', { base: 'http://fixture.invalid' })).state, 'error')
  assert.equal(f.calls.length, 0)
  f.reject = { status: 401 }
  assert.deepEqual(await f.run(), { state: 'login' })
  f.reject = { status: 409, code: 'DESKTOP_OWNER_CONFLICT' }
  assert.match((await f.run()).message, /其他 Weacon 账号/)
  f.reject = null
  f.release = 'latest'
  assert.equal((await f.run('connect')).state, 'error')
  assert.equal(f.launches.length, 0)
})
