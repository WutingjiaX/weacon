import { setTimeout as delay } from 'node:timers/promises'

const nonempty = value => typeof value === 'string' && value.trim() && !value.includes('\0')
const sessionPattern = /^orca_session_id:[a-zA-Z0-9_-]{1,200}$/

// Both commands are needed: some Orca versions only expose folder workspaces in ps.
export async function workspaces(cli, environment) {
  const results = await Promise.allSettled(['list', 'ps'].map(verb =>
    cli(['worktree', verb, '--limit', '10000', '--environment', environment])))
  const items = new Map()
  for (const { value } of results) {
    if (!Array.isArray(value?.worktrees)) continue
    for (const row of value.worktrees) {
      if (row.isArchived || (row.hostId && row.hostId !== 'local' && row.hostId !== environment)) continue
      const id = row.worktreeId || row.id
      if (nonempty(id)) items.set(id, { id, name: [row.displayName, row.name, row.branch, row.repo, id].find(nonempty) })
    }
  }
  if (!items.size) throw new Error('请先在此 Orca 环境打开一个可用工作区。')
  return [...items.values()]
}

function matchingAnswer(messages, id) {
  for (const message of messages ?? []) {
    if (message?.thread_id !== id || !nonempty(message.body)) continue
    try {
      const payload = JSON.parse(message.payload)
      if (payload?.requestId !== id || payload.botAnswer?.answers !== 'your question') continue
    } catch { continue }
    const bytes = Buffer.from(message.body)
    let end = Math.min(bytes.length, 32768)
    while ((bytes[end] & 0xc0) === 0x80) end--
    return { reply: bytes.subarray(0, end).toString(), ...(end < bytes.length && { code: 'reply_truncated' }) }
  }
}

async function findSession(call, botId, subject) {
  const { chats } = await call(['bot', 'chats', '--bot', botId], 8000)
  const matches = chats.filter(c => !c.closed && (c.title === subject || c.title?.endsWith(': ' + subject)))
  if (matches.length !== 1 || typeof matches[0].id !== 'string') return
  const id = 'orca_session_id:' + matches[0].id.replace(/^chat:/, '').replace(/^orca_session_id:/, '')
  if (sessionPattern.test(id)) return id
}

async function dispatch({ cli, verify, meta, job, renew, report, signal }) {
  const { botId, environment, workspaceId } = meta
  const call = (args, timeout, input) => cli([...args, '--environment', environment], timeout, { input, signal })
  let handle, sending = false, receipt
  try {
    if (!nonempty(job.text) || Buffer.byteLength(job.text) > 30000 ||
        (job.sessionId != null && !sessionPattern.test(job.sessionId))) return { status: 'failed', code: 'invalid_input' }
    await verify()
    signal.throwIfAborted()
    const selector = /^(folder|identity|id):/.test(workspaceId) ? workspaceId : 'id:' + workspaceId
    const relay = await cli(['terminal', 'create', '--worktree', selector, '--title', 'Weacon · Orca', '--environment', environment])
    handle = relay.terminal?.handle
    if (!nonempty(handle)) return { status: 'failed', code: 'relay_unavailable' }
    await renew()
    signal.throwIfAborted()
    const subject = 'Weacon ' + job.id
    sending = true
    const { message } = await call(['orchestration', 'send', '--from', handle, '--to', 'bot:' + botId,
      '--chat', job.sessionId ?? 'new', '--type', 'question', '--subject', subject, '--body-file', '-', '--full'], 120000, job.text)
    if (!nonempty(message?.id) || message.id.length > 512) throw new Error()
    const sessionId = sessionPattern.test(message.to_handle) ? message.to_handle : job.sessionId
    if (job.sessionId && sessionId !== job.sessionId) return { status: 'unknown', code: 'session_mismatch' }
    receipt = { messageId: message.id, sessionId }
    await report({ ...receipt, status: 'accepted' })
    if (!sessionId) receipt.sessionId = await findSession(call, botId, subject).catch(() => undefined)
    const { messages } = await call(['orchestration', 'check', '--terminal', handle, '--peek', '--wait',
      '--timeout-ms', '90000', '--full'], 105000)
    const match = matchingAnswer(messages, message.id)
    if (match) return { ...receipt, status: 'replied', ...match }
  } catch {
    if (!receipt) return sending ? { status: 'unknown', code: 'delivery_unknown' } : { status: 'failed', code: 'preflight_failed' }
  } finally {
    if (nonempty(handle)) {
      await cli(['terminal', 'close', '--terminal', handle, '--environment', environment], 5000).catch(() => {})
    }
  }
  return { ...receipt, status: 'no_reply', code: 'reply_unavailable' }
}

// Retry only a report for the same claim, never the native send.
export async function runJob({ cli, verify, meta, job, send, signal, renewMs = 15000 }) {
  const controller = new AbortController()
  const active = AbortSignal.any([controller.signal, signal])
  const update = (operation, fields) => send({ operation, id: job.id, leaseId: job.leaseId, ...fields })
  const renew = () => update('renew')
  async function report(result) {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted()
      try { await update('report', result); return }
      catch (error) {
        if (attempt === 3 || (error.status && error.status < 500)) throw error
        await delay(500 * 2 ** attempt, undefined, { signal })
      }
    }
  }
  const timer = setInterval(() => { void renew().catch(() => controller.abort()) }, renewMs)
  try {
    const result = await dispatch({ cli, verify, meta, job, renew, report, signal: active })
    await report(result)
    return result.status
  } finally { clearInterval(timer) }
}
