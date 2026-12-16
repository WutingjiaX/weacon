// Short-lived process. The desktop session is carried only on stdin, never in
// argv, in the supervisor environment or in a persistent connection record.
import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, accessSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const execute = promisify(execFile)

const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const deviceId = /^[\w-]{1,64}$/
const fingerprint = /^[a-f0-9]{64}$/
const version = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/
const unavailable = '暂时无法核对连接。请检查服务地址和网络后重试。'
const conflict = '这台 Mac 已有其他连接，请核对正在运行的 Weacon 服务和登录账号。'
const offline = '这台 Mac 已有连接记录，但服务还未上线。请稍后重新检查。'
class LinkProblem extends Error {}

function read(file, secret = false) {
  let fd
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.size > 4096 || (secret && (stat.mode & 0o077))) {
      throw new LinkProblem('本机连接文件权限异常，请检查 ~/.weacon。')
    }
    return readFileSync(fd, 'utf8').trim()
  } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function loadOrCreate(file, valid, create) {
  let value = read(file, true)
  if (value === undefined && create) {
    try { writeFileSync(file, randomUUID() + '\n', { mode: 0o600, flag: 'wx' }) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
    value = read(file, true)
  }
  if (value !== undefined && !valid.test(value)) throw new LinkProblem('本机连接记录损坏，请检查 ~/.weacon。')
  return value
}

function live(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false
  try { process.kill(pid, 0); return true }
  catch (error) { return error.code !== 'ESRCH' }
}

export function broker(root, base) {
  const file = read(join(root, 'agent-local-control.json'), true)
  if (file === undefined) return null
  const control = JSON.parse(file)
  if (!live(control.pid)) return null
  if (control.transport !== 'reverse-ws' || control.weaconUrl?.replace(/\/$/, '') !== base
    || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(control.url)
    || Number(control.url.split(':')[2]) > 65535 || !/^[A-Za-z0-9_-]{43}$/.test(control.token)
    || !fingerprint.test(control.bindingFingerprint)) throw new LinkProblem(conflict)
  return control
}

const reasons = {
  DESKTOP_WS_DISABLED: '平台尚未启用 WebSocket 建联，请联系管理员。',
  DESKTOP_LINK_DISABLED: '平台尚未启用 Mac 建联，请联系管理员。',
  DESKTOP_AGENT_VERSION: '平台尚未指定可安装的 Agent 版本。',
  DESKTOP_LINK_PENDING: '已有绑定正在进行，请稍后重新检查。',
  DESKTOP_OWNER_CONFLICT: '本机已绑定其他 Weacon 账号，请使用原账号登录。',
  DESKTOP_TRANSPORT_CONFLICT: conflict,
  DESKTOP_BINDING_CONFLICT: conflict,
  DESKTOP_ALREADY_BOUND: offline,
}

async function post(send, url, body, headers) {
  const reply = await send(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(9500),
    headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  if (reply.status === 401 && headers.cookie) throw new LinkProblem('login')
  const json = await reply.json()
  if (!reply.ok || json.ok !== true) {
    throw new LinkProblem(Object.hasOwn(reasons, json.code) ? reasons[json.code] : unavailable)
  }
  return json
}

function bundledVersion(runtime) {
  const file = join(runtime, 'agent/package.json')
  const installed = JSON.parse(readFileSync(file, 'utf8')).version
  if (!version.test(installed)) throw new LinkProblem('无效的 Weacon Agent 版本。')
  return installed
}

export function launchOptions({ base, key, root, runtime, path }) {
  const prefix = join(root, 'mac-runtime')
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(HOME|USER|LOGNAME|TMPDIR|LANG|LC_ALL|SHELL|SSH_AUTH_SOCK|HTTPS?_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS|CODEX_HOME|CLAUDE_CONFIG_DIR)$/.test(name)))
  // Finder's default PATH omits Homebrew and the user's global npm bin folder.
  const bins = [join(runtime, 'bin'), join(prefix, 'bin'), ...path.split(':').filter(p => isAbsolute(p)),
    join(homedir(), '.local/bin'), join(homedir(), '.npm-global/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']
  return {
    command: join(runtime, 'bin/node'),
    args: [join(runtime, 'cli/dist/cli.js'), 'start', '--weacon-url', base, '--ws'],
    options: {
      cwd: root, stdio: 'ignore', timeout: 175_000,
      env: {
        ...env, PATH: [...new Set(bins)].join(':'), WEACON_AUTH: key,
        WEACON_SOURCE_AGENT_VERSION: bundledVersion(runtime),
        WEACON_CLI_PRIVATE_PREFIX: prefix, npm_config_prefix: prefix,
        npm_config_cache: join(prefix, 'cache'), npm_config_userconfig: join(prefix, 'npmrc'),
      },
    },
  }
}

// The broker resolves CLI binaries before the provider starts. Finder normally
// has neither nvm nor a custom npm bin on PATH. Only import these explicit paths
// from the user's shell, before preparing the credential-bearing environment.
export async function providerPaths() {
  const { shell, homedir: home } = userInfo()
  if (process.platform !== 'darwin' || !['/bin/zsh', '/bin/bash', '/bin/sh'].includes(shell)) return {}
  try {
    const { stdout } = await execute(shell, ['-ilc',
      'printf "\\0%s\\0%s\\0%s\\0" "$PATH" "$CODEX_HOME" "$CLAUDE_CONFIG_DIR"'],
    { cwd: home, timeout: 4500, maxBuffer: 65536 })
    const [, path, codex, claude] = stdout.split('\0')
    return {
      ...(path ? { path } : {}),
      ...(codex && isAbsolute(codex) ? { CODEX_HOME: codex } : {}),
      ...(claude && isAbsolute(claude) ? { CLAUDE_CONFIG_DIR: claude } : {}),
    }
  } catch { return {} }
}

async function start(inputs) {
  const { path, ...homes } = await providerPaths()
  if (path) inputs.path = path
  const { command, args, options } = launchOptions(inputs)
  Object.assign(options.env, homes)
  mkdirSync(options.env.WEACON_CLI_PRIVATE_PREFIX, { recursive: true, mode: 0o700 })
  accessSync(command, constants.X_OK)
  const result = await new Promise((resolve, reject) => {
    const child = spawn(command, args, options)
    child.on('error', reject)
    child.on('close', resolve)
  })
  if (result !== 0) throw new LinkProblem('连接服务启动失败。请检查服务地址和网络和本机运行环境，再重新检查连接。')
}

export async function link(input, {
  root = join(homedir(), '.weacon'), send = fetch, launch = start, wait = delay,
} = {}) {
  try {
    const { op, base, owner, cookie } = input
    const url = new URL(base)
    if (!['probe', 'connect'].includes(op) || url.protocol !== 'https:' || url.origin + url.pathname.replace(/\/$/, '') !== base
      || !/^[A-Za-z0-9_-]+=[A-Za-z0-9._-]+$/.test(cookie) || !owner || typeof owner !== 'string') {
      throw new LinkProblem('无效的 Weacon 登录信息。')
    }
    const api = (path, body) => post(send, base + '/api/' + path, body, { cookie })
    const status = body => api('auth/desktop-device', body)
    const idPath = join(root, 'agent-id')
    let agentId = read(idPath)
    if (agentId !== undefined && !deviceId.test(agentId)) throw new LinkProblem('本机设备标识无效。')
    const running = () => live(Number(read(join(root, 'weacon-cli.pid'))))
    const active = broker(root, base)
    if (!agentId) {
      if (active || running()) throw new LinkProblem(conflict)
      await status({ capability: true })
      if (op === 'probe') return { state: 'unbound' }
      mkdirSync(root, { recursive: true, mode: 0o700 })
      agentId = loadOrCreate(idPath, deviceId, true)
    }

    async function verify(control) {
      const local = await post(send, control.url + '/internal/local-chats/desktop-terminal',
        { operation: 'status' }, { authorization: 'Bearer ' + control.token })
      if (local.agentId !== agentId || local.environment !== base || local.binding !== control.bindingFingerprint
        || local.bindingRejected || (local.ownerSsoId && local.ownerSsoId !== owner)) throw new LinkProblem(conflict)
      if (!local.connected || local.ownerSsoId !== owner) return null
      const check = await status({ agentId, binding: local.binding, port: Number(new URL(control.url).port) })
      if (check.state === 'connected') return { state: 'ready', agentId, binding: local.binding }
      return null
    }

    if (active) {
      const result = await verify(active)
      if (!result) throw new LinkProblem(offline)
      return result
    }
    if (running()) throw new LinkProblem(offline)

    const initial = await status({ agentId })
    if (!['new', 'bound'].includes(initial.state)) throw new LinkProblem(unavailable)
    const folder = join(root, 'mac-links')
    const file = join(folder, sha([base, owner, agentId]))
    const create = initial.state === 'new' && op === 'connect'
    if (create) mkdirSync(folder, { recursive: true, mode: 0o700 })
    // A consumed request can only restore its own binding. It must never be
    // replaced with a fresh request on retry or after a supervisor restart.
    const requestId = loadOrCreate(file, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/, create)
    if (initial.state === 'new' && !create) return { state: 'unbound' }
    if (!requestId) throw new LinkProblem('本机已绑定，请先恢复原有的 Weacon 服务，然后重新检查。')
    const grant = await api('devbox/keys', { deviceType: 'local', desktop: { agentId, requestId } })
    if (grant.deviceType !== 'local' || !/^[A-Za-z0-9_-]{32}$/.test(grant.key) || !version.test(grant.agentVersion)) {
      throw new LinkProblem('平台返回的建联信息无效。')
    }
    if (!running() && !broker(root, base)) {
      await launch({ base, agentVersion: grant.agentVersion, key: grant.key, root, runtime: import.meta.dirname, path: process.env.PATH ?? '' })
    }
    for (let i = 0; i < 10; i++) {
      const current = broker(root, base)
      if (current) {
        const result = await verify(current)
        if (result) return result
      }
      await wait(1000)
    }
    throw new LinkProblem(offline)
  } catch (error) {
    if (error instanceof LinkProblem && error.message === 'login') return { state: 'login' }
    return { state: 'error', message: error instanceof LinkProblem ? error.message : unavailable }
  }
}
