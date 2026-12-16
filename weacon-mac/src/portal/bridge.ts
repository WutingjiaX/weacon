import { useCallback, useEffect, useRef, useState } from 'react'

export type Provider = 'codex' | 'claude-code'
export type Workspace = {
  id: string; name: string; state: 'creating' | 'ready' | 'failed'; repos: string[]
  local: boolean; pinned: boolean; branch: string; updated: string; count?: number
}
export type Folder = { id: string; name: string }
export type Chat = {
  id: string; taskId: string; provider: string; native: boolean; title: string; state: string; updated: string
}
export type Repo = {name: string; branch: string; available: boolean}
export type Session = {
  requestId: string; taskId: string; provider: Provider; phase: 'authorized' | 'waiting' | 'registered' | 'closed'
  chatId?: string; running: boolean; error?: string
}
export type PluginState = 'checking' | 'installing' | 'verifying' | 'ready' | 'needsTrust' | 'repair' | 'unavailable'
export type Probe = { pluginState?: PluginState; sessions: Session[]; agentId?: string; error?: string }
export type Tab = {
  id: string; taskId: string; provider: Provider; resume?: string; repo?: string; title: string
  error?: string; started?: boolean
}
export type Page = 'tasks' | 'agents' | 'scheduled-tasks' | 'devbox' | 'bots' | 'settings'
type Operation = 'tasks'|'folders'|'branches'|'chats'|'repos'|'createTask'|'web'|'home'|'start'|'stop'|'checkPlugins'|'probe'|'layout'|'hide'
type Port = {postMessage(input: Record<string, unknown>): Promise<unknown>}
function port() {
  return (window as Window & {webkit?: {messageHandlers?: {weaconPortal?: Port}}}).webkit?.messageHandlers?.weaconPortal
}
export const hasPortal = () => Boolean(port())
export async function call<T>(op: Operation, args: Record<string, unknown> = {}): Promise<T> {
  const host = port()
  if (!host) throw new Error('请从 Weacon Mac 打开工作区。')
  return await host.postMessage({ ...args, op, v: 1 }) as T
}
export function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
export function relative(date: string) {
  const n = (Date.now() - Date.parse(date)) / 60000
  return !Number.isFinite(n) ? '' : n < 1 ? '刚刚' : n < 60 ? Math.floor(n) + '分' :
    n < 1440 ? Math.floor(n/60) + '小时' : Math.floor(n/1440) + '天'
}

type Catalog = {
  tasks: Workspace[]; folders: Folder[]; branches: Record<string,Workspace[]>; chats: Record<string, Chat[]>
}
type Layer = 'tasks'|'folders'|'branches'|'chats'
const empty: Catalog = {tasks: [], folders: [], branches: {}, chats: {}}

// Keep complete layer snapshots while refreshing. Only visible descendants poll.
export function useCatalog(enabled: boolean) {
  const [data, setData] = useState<Catalog>(empty)
  const [loading, setLoading] = useState(true)
  const [errors, setErrors] = useState<Record<string,string>>({})
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const open = useRef(expanded)
  const alive = useRef(false)
  const running = useRef(new Map<string,Promise<void>>())
  const pending = useRef(new Set<string>())
  const load = useCallback(function load(layer: Layer, id = ''): Promise<void> {
    const key = layer + id
    const existing = running.current.get(key)
    if (existing) { pending.current.add(key); return existing }
    const props = layer === 'branches' ? { folderId: id } : layer === 'chats' ? { taskId: id } : {}
    const op = call<{items: unknown[]}>(layer, props).then(({ items }) => {
      if (!alive.current) return
      if (!Array.isArray(items)) throw new Error('工作区响应格式错误')
      setErrors(old => old[key] ? { ...old, [key]: '' } : old)
      setData(old => {
        if (layer === 'tasks') return { ...old, tasks: items as Workspace[] }
        if (layer === 'folders') return { ...old, folders: items as Folder[] }
        if (layer === 'branches') return { ...old, branches: {...old.branches, [id]: items as Workspace[]} }
        return { ...old, chats: {...old.chats, [id]: items as Chat[]} }
      })
    }).catch(e => {
      if (alive.current) setErrors(old => ({ ...old, [key]: message(e) }))
    }).finally(() => {
      if (layer === 'tasks' && alive.current) setLoading(false)
      running.current.delete(key)
      if (pending.current.delete(key) && alive.current) void load(layer, id)
    })
    running.current.set(key, op)
    return op
  }, [])
  const refresh = useCallback(() => {
    void load('tasks')
    void load('folders')
    for (const key of open.current) {
      if (key.startsWith('folder/')) void load('branches', key.slice(7))
      else void load('chats', key)
    }
  }, [load])
  const toggle = useCallback((key: string, force?: boolean) => {
    const next = new Set(open.current)
    if (force ?? !next.has(key)) {
      next.add(key)
      if (key.startsWith('folder/')) void load('branches',key.slice(7))
      else void load('chats',key)
    } else {
      next.delete(key)
      if (key.startsWith('folder/')) for (const t of data.branches[key.slice(7)] ?? []) next.delete(t.id)
    }
    open.current = next
    setExpanded(next)
  }, [data.branches, load])
  const collapse = () => { open.current = new Set(); setExpanded(open.current) }
  useEffect(() => {
    if (!enabled) return
    alive.current = true
    refresh()
    const timer = window.setInterval(() => { if (!document.hidden) refresh() }, 6000)
    window.addEventListener('focus', refresh)
    return () => {
      alive.current = false
      window.clearInterval(timer)
      window.removeEventListener('focus', refresh)
    }
  }, [enabled, refresh])
  return { data, errors, expanded, toggle, collapse, refresh, load, loading }
}

export function useSessions(enabled: boolean, registered: (task: string) => void) {
  const [probe, setProbe] = useState<Probe>({ sessions: [] })
  const seen = useRef(new Set<string>())
  useEffect(() => {
    if (!enabled) return
    let live = true, busy = false, queued = false
    const poll = async () => {
      if (busy) { queued = true; return }
      busy = true
      try {
        const value = await call<Probe>('probe')
        if (!live) return
        setProbe(value)
        for (const session of value.sessions) {
          if (!session.chatId || seen.current.has(session.requestId)) continue
          seen.current.add(session.requestId)
          registered(session.taskId)
        }
      } catch (e) {
        if (live) setProbe(old => ({ ...old, agentId: undefined, error: message(e) }))
      } finally {
        busy = false
        if (live && queued) { queued = false; void poll() }
      }
    }
    void poll()
    const timer = window.setInterval(poll, 5500)
    window.addEventListener('weacon-desktop-changed', poll)
    return () => {
      live = false
      window.clearInterval(timer)
      window.removeEventListener('weacon-desktop-changed', poll)
    }
  }, [enabled, registered])
  return probe
}
