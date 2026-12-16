import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { runJob, workspaces } from './dispatch.mjs'

const prefix = 'weacon.connection.'
const validToken = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)

async function orcaCli(args, timeout = 15000, { signal, input } = {}) {
  const linux = process.platform === 'linux'
  const path = linux ? join(homedir(), '.local/bin/orca-ide') : '/Applications/Orca.app/Contents/Resources/bin/orca'
  const binary = existsSync(path) ? path : linux ? 'orca-ide' : 'orca'
  const env = { ...process.env }
  for (const key of ['ELECTRON_RUN_AS_NODE', 'BUN_BE_BUN', 'ORCA_PAIRING_CODE', 'ORCA_REMOTE_PAIRING', 'ORCA_ENVIRONMENT']) delete env[key]
  const stdout = await new Promise((resolve, reject) => {
    const child = execFile(binary, [...args, '--json'],
      { env, timeout, signal, windowsHide: true, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 },
      (error, output) => error ? reject(new Error('Orca CLI 调用失败')) : resolve(output))
    child.stdin?.on('error', () => {})
    child.stdin?.end(input)
  })
  const { ok, result } = JSON.parse(stdout)
  if (!ok) throw new Error()
  return result
}

async function remoteEnvironments() {
  try {
    // The pairing directory belongs to the desktop, not any selected server.
    const { environments } = await orcaCli(['environment', 'list'], 6000)
    return environments
      .filter(item => typeof item?.id === 'string' && item.id.trim() && item.id !== 'local' && !item.id.startsWith('-'))
      .map(({ id, name }) => ({ id, name: name?.trim() || id }))
  } catch {
    throw new Error('未能读取远端环境，请检查 Orca 配对状态后刷新列表。')
  }
}

async function discoverBots(environment) {
  try {
    const { bots } = await orcaCli(['bot', 'list', '--environment', environment])
    // "local" is relative to the selected environment. Exclude forwarded entries.
    return bots
      .filter(bot => (bot.hostId == null || bot.hostId === 'local' || bot.hostId === environment) &&
        !bot.host && !bot.server && !bot.pairedClient && !bot.paused && typeof bot.id === 'string' && bot.id.trim())
      .map(({ id, name }) => ({ id, name: name?.trim() || id }))
  } catch {
    throw new Error(environment === 'local'
      ? '读取 Bot 失败。请在 Orca 设置 → General → Orca CLI 注册命令，再刷新列表。'
      : '读取远端 Bot 失败，请确认所选 Orca Server 在线后刷新列表。')
  }
}

export function registerPlugin(orca, endpoint, {
  discover = discoverBots, listEnvironments = remoteEnvironments, send = fetch, interval = 20000, cli = orcaCli, pollMs = 5000,
} = {}) {
  const rows = new Map()
  const lifetime = new AbortController()
  let busy = false
  let keyring = false
  let warning = ''
  const view = () => ({
    warning,
    connections: Array.from(rows.values(), ({ meta, status, activity }) => ({
      id: meta.id, team: meta.team, name: meta.name, device: meta.device ?? hostname(), status,
      receiving: !!meta.grantId, workspace: meta.workspaceName, activity,
    })),
  })

  async function resolveDevice(environment) {
    if (environment === 'local') return hostname()
    const remote = (await listEnvironments()).find(item => item.id === environment)
    if (!remote) throw new Error('远端环境已移除，请刷新列表重新选择。')
    return remote.name
  }

  async function call(method, token, body, url = endpoint) {
    const response = await send(url, {
      method, redirect: 'error',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
      signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(12000)]),
    }).catch(() => { throw new Error('无法访问 Weacon，请检查网络后重试') })
    const data = await response.json().catch(() => null)
    if (response.status === 401 && method !== 'POST') return null
    if (!response.ok || !data?.ok) {
      throw Object.assign(new Error(data?.error || 'Weacon 连接失败，请稍后重试'), { status: response.status })
    }
    return data
  }

  const jobsUrl = new URL('jobs', endpoint).href

  async function verifyBinding(meta) {
    const environment = meta.environment ?? 'local'
    await resolveDevice(environment)
    const bots = await discover(environment)
    if (!bots.some(bot => bot.id === meta.botId && bot.name === meta.name)) throw new Error('Bot 已变更或暂停，请重新核对连接。')
    return workspaces(cli, environment)
  }

  async function poll(row) {
    const { meta, token } = row
    if (!token || !meta.grantId || row.polling || busy || lifetime.signal.aborted) return
    row.polling = true
    const sendJob = body => call('POST', token, { grantId: meta.grantId, ...body }, jobsUrl)
    try {
      const { job } = await sendJob({ operation: 'poll' })
      if (!job) { row.activity = '等待派单'; return }
      row.activity = '正在处理派单'
      await runJob({ cli, meta, job, send: sendJob, signal: lifetime.signal,
        verify: async () => {
          if (row.meta !== meta || !row.token || rows.get(meta.id) !== row ||
              !(await verifyBinding(meta)).some(w => w.id === meta.workspaceId)) throw new Error()
        } })
      row.activity = '等待派单'
    } catch (error) {
      row.activity = error.status === 403 ? '授权已变更，请检查连接' : '接单异常，正在重试'
    } finally { row.polling = false }
  }

  async function check(row) {
    if (row.checking || !row.token) return
    row.checking = true
    try {
      if (await call('PUT', row.token)) row.status = '已连接'
      else {
        row.status = '连接已失效，请移除后重新添加'
        row.token = null
      }
    } catch {
      row.status = '网络异常，正在重试'
    } finally {
      row.checking = false
    }
  }

  async function restore() {
    if (orca.host?.has('secrets.protection')) {
      const protection = await orca.host.call('secrets.protection', {}).catch(() => null)
      keyring = protection?.status === 'os-keyring'
    }
    if (!keyring) {
      warning = '系统密钥库不可用，新连接仅本次运行有效。重启后请先在 Weacon 移除旧连接。'
      return
    }
    for (const key of await orca.storage.keys()) {
      if (!key.startsWith(prefix)) continue
      const meta = await orca.storage.get(key)
      if (meta?.endpoint !== endpoint || prefix + meta.id !== key) continue
      const token = await orca.secrets.get(key)
      if (!validToken(token)) {
        warning = '部分连接密钥不可用，请解锁系统密钥库后重启插件。'
        continue
      }
      const row = { meta, token, status: '正在连接' }
      rows.set(meta.id, row)
      void check(row)
    }
  }

  const ready = restore().catch(() => { warning = '读取已有连接失败，请检查插件存储。' })
  const timer = setInterval(() => { for (const row of rows.values()) void check(row) }, interval)
  const polling = setInterval(() => { for (const row of rows.values()) void poll(row) }, pollMs)
  const change = action => async data => {
    await ready
    if (busy) throw new Error('正在更新连接，请稍候')
    busy = true
    try {
      await action(data)
      return view()
    } finally { busy = false }
  }

  orca.panels.handle('weacon.status', async () => { await ready; return view() })
  orca.panels.handle('weacon.environments', () => listEnvironments())
  orca.panels.handle('weacon.bots', async ({ environment = 'local' } = {}) => {
    await resolveDevice(environment)
    return discover(environment)
  })
  orca.panels.handle('weacon.connect', change(async ({ link, botId, environment = 'local' }) => {
    // Never send local metadata or stored credentials to a URL from the clipboard.
    const [url, token, ...extra] = String(link).trim().split('#')
    if (url !== endpoint || !validToken(token) || extra.length) {
      throw new Error('请粘贴下载此插件的 Weacon 站点生成的完整注册链接')
    }
    const device = await resolveDevice(environment)
    const bot = (await discover(environment)).find(item => item.id === botId)
    if (!bot) throw new Error(environment === 'local' ? '请选择可用的本机 Bot' : '远端 Bot 已不可用，请刷新列表重新选择。')
    const result = await call('POST', token, { name: bot.name, device })
    if (!validToken(result.workerToken) || !/^[0-9a-f]{64}$/.test(result.id)) throw new Error('注册响应无效')
    const meta = { endpoint, id: result.id, team: result.team, name: bot.name, environment, device, botId: bot.id }
    rows.set(meta.id, { meta, token: result.workerToken, status: '已连接' })
    if (keyring) {
      const key = prefix + meta.id
      try {
        await orca.secrets.set(key, result.workerToken)
        await orca.storage.set(key, meta)
      } catch {
        await orca.secrets.delete(key).catch(() => {})
        warning = '保存连接失败，新连接仅本次运行有效。'
      }
    }
  }))
  orca.panels.handle('weacon.workspaces', async ({ id }) => {
    await ready
    const row = rows.get(id)
    if (!row?.token) throw new Error('连接不可用')
    return verifyBinding(row.meta)
  })
  orca.panels.handle('weacon.receive', change(async ({ id, workspaceId, enable }) => {
    const row = rows.get(id)
    if (!row?.token) throw new Error('连接不可用')
    const meta = { ...row.meta, environment: row.meta.environment ?? 'local' }
    if (enable === true && !meta.grantId) {
      const workspace = (await verifyBinding(meta)).find(item => item.id === workspaceId)
      if (!workspace) throw new Error('请选择有效的中继工作区')
      const { grantId } = await call('POST', row.token, { operation: 'enable' }, jobsUrl)
      if (!/^[0-9a-f-]{36}$/.test(grantId)) throw new Error('接单授权响应无效')
      Object.assign(meta, { workspaceId, workspaceName: workspace.name, grantId })
    } else if (enable === false && meta.grantId) {
      await call('POST', row.token, { operation: 'disable', grantId: meta.grantId }, jobsUrl)
      delete meta.grantId
      delete meta.workspaceId
      delete meta.workspaceName
    } else throw new Error('连接状态已变化，请重试')
    row.meta = meta
    row.activity = undefined
    if (keyring) {
      try { await orca.storage.set(prefix + id, meta) }
      catch { warning = '接单设置未能保存，请在重启前核对连接。' }
    }
  }))
  orca.panels.handle('weacon.disconnect', change(async ({ id }) => {
    const row = rows.get(id)
    if (!row) return
    if (row.token) await call('DELETE', row.token)
    if (keyring) {
      await orca.secrets.delete(prefix + id)
      await orca.storage.delete(prefix + id)
    }
    rows.delete(id)
  }))
  return () => {
    clearInterval(timer)
    clearInterval(polling)
    lifetime.abort()
    rows.clear()
  }
}

let stop
export default function activate(orca) {
  const { endpoint } = JSON.parse(readFileSync(new URL('./weacon.json', import.meta.url), 'utf8'))
  stop = registerPlugin(orca, endpoint)
}
export function deactivate() { stop?.(); stop = undefined }
