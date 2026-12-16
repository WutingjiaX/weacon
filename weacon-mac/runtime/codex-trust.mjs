// This policy belongs to the signed Mac app. The platform can request a plugin
// installation but cannot choose commands, hook IDs, trust hashes or an interpreter.
import { spawn } from 'node:child_process'
import { hash } from 'node:crypto'
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { broker, providerPaths } from './device.mjs'

// Reviewed weacon-agent/src/local-chats/hook-resource.ts. New adapters require review.
export const adapterDigest = 'e63925435a292666b353b23a06270459507a417fdc6386d622e2b6c244bd9887'
const sha = value => hash('sha256', value)
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
const matcher = '^mcp__weacon_local_agent__(list|start|status|read)$'
function check(ok) {
  if (!ok) throw new Error('Weacon hook verification failed')
}

function owned(file, directory = false) {
  const st = lstatSync(file)
  check(realpathSync(file) === file && st.uid === process.getuid() && !(st.mode & 0o022)
    && (directory ? st.isDirectory() : st.isFile() && st.nlink === 1))
}
function privateFile(file) {
  owned(file)
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = fstatSync(fd)
    check(st.isFile() && st.nlink === 1 && st.uid === process.getuid() && !(st.mode & 0o077) && st.size <= 1024 * 1024)
    return readFileSync(fd)
  } finally { closeSync(fd) }
}

function expectedHooks({ providerHome, node, binding, agentId }, root) {
  const plugins = join(root, 'plugins')
  for (const dir of [root, plugins, join(plugins, 'hooks'), providerHome]) owned(dir, true)
  const name = 'codex-' + sha(providerHome).slice(0, 16)
  const manifest = JSON.parse(privateFile(join(plugins, name + '.json')))
  const script = join(plugins, 'hooks', name + '-' + adapterDigest + '.cjs')
  const config = join(providerHome, 'config.toml')
  check(['json', 'toml'].includes(manifest.format))
  const file = manifest.format === 'json' ? join(providerHome, 'hooks.json') : config
  owned(config)
  owned(file)
  check(manifest.managedBy === 'weacon-cli-plugin' && manifest.version === 1 && !manifest.disabled
    && manifest.provider === 'codex' && manifest.providerHome === providerHome && manifest.configFile === file
    && manifest.agentId === agentId && manifest.bindingFingerprint === binding && manifest.hookFile === script
    && manifest.hookHash === adapterDigest && sha(privateFile(script)) === adapterDigest)
  const entries = ['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd', 'PreToolUse'].map(event => ({
    event, ...(event === 'PreToolUse' ? { matcher } : {}),
    handler: { type: 'command', timeout: 3, command: [node, script, '--provider', 'codex', '--event', event,
      '--provider-home', providerHome, '--resource-version', adapterDigest, '--agent-tools'].map(quote).join(' ') },
  }))
  check(isDeepStrictEqual(manifest.entries, entries))
  return { file, config, entries }
}

export function reviewHooks({ file, entries }, hooks) {
  const edits = []
  for (const { event, handler, matcher } of entries) {
    const matches = hooks.filter(item => item.sourcePath === file && item.command === handler.command)
    check(matches.length === 1)
    const [item] = matches
    const keyPrefix = file + ':' + event.replace(/[A-Z]/g, (ch, i) => (i ? '_' : '') + ch.toLowerCase()) + ':'
    check(item.source === 'user' && item.pluginId == null && item.environmentId == null && item.isManaged === false
      && item.enabled === true && item.handlerType === 'command' && item.async === false && item.timeoutSec === 3
      && item.eventName === event[0].toLowerCase() + event.slice(1) && item.matcher === (matcher ?? null)
      && item.key.startsWith(keyPrefix) && /^\d+:\d+$/.test(item.key.slice(keyPrefix.length))
      && hooks.filter(row => row.key === item.key).length === 1 && /^sha256:[0-9a-f]{64}$/.test(item.currentHash))
    if (item.trustStatus === 'trusted') continue
    check(['untrusted', 'modified'].includes(item.trustStatus))
    edits.push({ keyPath: 'hooks.state.' + JSON.stringify(item.key) + '.trusted_hash',
      value: item.currentHash, mergeStrategy: 'upsert' })
  }
  return edits
}

// Short-lived stdio only. No thread, model, project trust or tool permission is created.
async function withCodex(env, cwd, work) {
  const child = spawn('codex', ['app-server', '--stdio'], { env, cwd, stdio: ['pipe', 'pipe', 'ignore'] })
  let buffer = '', next = 0, pending, failed = false
  function abort() {
    failed = true
    pending?.reject(new Error('Codex app-server unavailable'))
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
  }
  const timeout = setTimeout(abort, 20000)
  child.on('error', abort)
  child.stdin.on('error', abort)
  child.stdout.on('error', abort)
  child.once('close', abort)
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    buffer += chunk
    if (buffer.length > 4 * 1024 * 1024) return abort()
    while (buffer.includes('\n')) {
      const end = buffer.indexOf('\n')
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + 1)
      let response
      try { response = JSON.parse(line) } catch { continue }
      if (!pending || response.id !== next || response.method) continue
      if (response.error) pending.reject(new Error('Codex rejected configuration'))
      else pending.resolve(response.result)
      pending = undefined
    }
  })
  const rpc = (method, params) => new Promise((resolve, reject) => {
    check(!pending && !failed)
    pending = { resolve, reject }
    child.stdin.write(JSON.stringify({ method, params, id: ++next }) + '\n')
  })
  try {
    await rpc('initialize', { clientInfo: { name: 'weacon-mac', version: '1' }, capabilities: { experimentalApi: true } })
    child.stdin.write('{"method":"initialized","params":{}}\n')
    return await work(rpc)
  } finally {
    clearTimeout(timeout)
    child.stdin.end()
    child.kill('SIGTERM')
    const hard = setTimeout(abort, 1000)
    hard.unref()
    child.once('close', () => clearTimeout(hard))
  }
}

export async function trustWeacon(input) {
  const { providerHome, base, owner, binding, agentId, pid, node } = input
  const root = join(homedir(), '.weacon')
  check(isAbsolute(providerHome) && !/[\0\r\n]/.test(providerHome) && owner && agentId
    && isAbsolute(node) && basename(node) === 'node' && realpathSync(node) === node && /^[a-f0-9]{64}$/.test(binding))
  const control = broker(root, base)
  check(control && control.pid === pid && control.bindingFingerprint === binding)
  const verify = async () => {
    check(isDeepStrictEqual(broker(root, base), control))
    const response = await fetch(control.url + '/internal/local-chats/plugin', {
      redirect: 'error', signal: AbortSignal.timeout(8500), headers: { authorization: 'Bearer ' + control.token },
    })
    const status = await response.json()
    check(response.ok && status.ok && status.connected && status.visible && status.desktopTerminal && status.agentTools === 1
      && status.ownerSsoId === owner && status.agentId === agentId && status.bindingFingerprint === binding
      && !status.bindingRejected && sha(status.resources.hookSource) === adapterDigest
      && status.providers.some(p => p.provider === 'codex' && p.providerHome === providerHome && p.enabled === true
        && p.bindingFingerprint === binding && p.realHome === providerHome))
    return expectedHooks(input, root)
  }
  const expected = await verify()
  const paths = await providerPaths()
  const path = [dirname(node), ...(paths.path || process.env.PATH || '').split(':'), join(homedir(), '.local/bin'),
    join(homedir(), '.npm-global/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].filter(isAbsolute)
  const env = { HOME: homedir(), PATH: [...new Set(path)].join(':'), CODEX_HOME: providerHome, WEACON_INTERNAL_PROCESS: '1' }
  const cwd = join(root, 'plugins')
  const plan = async rpc => {
    const { data } = await rpc('hooks/list', { cwds: [cwd] })
    check(data.length === 1 && data[0].cwd === cwd && !data[0].errors?.length)
    return reviewHooks(expected, data[0].hooks)
  }
  return withCodex(env, cwd, async rpc => {
    const { layers } = await rpc('config/read', { cwd, includeLayers: true })
    const layer = layers.find(item => item.name.type === 'user' && item.name.file === expected.config && !item.disabledReason)
    check(layer?.version)
    const edits = await plan(rpc)
    if (!edits.length) return 0
    // Recheck local ownership and source after discovery. Codex guards concurrent
    // edits via expectedVersion and binds trust to the exact observed hash.
    check(isDeepStrictEqual(await verify(), expected) && isDeepStrictEqual(await plan(rpc), edits))
    await rpc('config/batchWrite', { filePath: expected.config, expectedVersion: layer.version, reloadUserConfig: true, edits })
    check((await plan(rpc)).length === 0)
    return edits.length
  })
}
