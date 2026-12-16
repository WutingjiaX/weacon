import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { call, message, relative, useCatalog, useSessions, type Chat, type Page, type Provider, type Session, type Tab, type Workspace, type PluginState } from './bridge'
import { CreateTask, Dialog } from './CreateTask'
import { Icon, names, ProviderMark, Tool } from './icons'
import { Terminal } from './Terminal'
import './portal.css'

type Route = { task: string; tab?: string }
type Modal = 'create' | 'new' | 'menu' | 'stop' | null
type Filter = 'all' | 'ready' | 'active'
const pages: Record<Page, string> = {
  tasks: '任务', 'scheduled-tasks': '自动化', devbox: '开发机', agents: 'Agent 管理', bots: '机器人', settings: '个人设置',
}
const providers = ['codex', 'claude-code'] as const
const pluginLabels: Record<PluginState, string> = {
  checking: '检查插件中…', installing: '正在更新插件…', verifying: '正在验证 Weacon 插件…', ready: '插件已就绪',
  needsTrust: 'Codex 验证未通过 · 重试', repair: '插件需要修复 · 重试', unavailable: '插件检查未完成 · 重试',
}

function initials(name: string) {
  return Array.from(name.replace(/[^a-z0-9\u4e00-\u9fa5]/gi, '') || 'BC').slice(0,2).join('').toUpperCase()
}

function Row({ chat, selected, onOpen }: {chat: Chat; selected: boolean; onOpen: () => void}) {
  return <button className="p-chat" title={chat.title + ' · ' + (names[chat.provider] || chat.provider)}
    aria-current={selected} onClick={onOpen}>
    <span className={'p-indicator ' + chat.state}><Icon name={chat.state === 'stale' ? 'alert' : 'done'} size={12}/></span>
    <ProviderMark provider={chat.provider} />
    <span className="p-ellipsis">{chat.title || '新对话'}<span className="p-faded"> - {names[chat.provider] || chat.provider}</span></span>
    {chat.native ? <small>{relative(chat.updated)}</small> : <Icon name="external" size={12}/>}
  </button>
}

function TaskCard({task, selected, expanded, open, select, add, chats, error, activeChat, running, retry}: {
  task: Workspace; selected: boolean; expanded: boolean; open: (chat: Chat) => void; select: (toggle: boolean) => void
  add: () => void; chats?: Chat[]; error?: string; activeChat?: string; running: boolean; retry: () => void
}) {
  const title = task.name
  const count = chats?.length ?? task.count
  const loading = expanded && chats === undefined && !error
  return <div className="p-workspace" data-selected={selected} data-local={task.local}>
    <div className="p-headline">
      <button className="p-task-name" onClick={() => select(false)} title={title} aria-expanded={expanded}>
        <span className={'p-dot ' + task.state + (running ? ' busy' : '')}/>
        <span className={'p-badge tone' + (title.charCodeAt(0) % 6)}>{initials(task.repos[0] || title)}</span>
        <span className="p-ellipsis">{title}</span>
        {task.pinned && <small className="p-tag">置顶</small>}
      </button>
      <Tool icon="add" label={'在 ' + title + ' 新建对话'} disabled={task.state !== 'ready'} onClick={add}/>
    </div>
    <div className="p-meta"><span className="p-tag">本地 Mac</span>
      <span className="p-ellipsis" title={task.branch}>{task.state === 'failed' ? '初始化失败' :
        task.state === 'creating' ? '正在初始化…' : task.branch || task.repos.join(' · ') || '空工作区'}</span>
      {selected && <Icon name="plug" size={13}/>}
    </div>
    <button className="p-count" onClick={() => select(true)} aria-expanded={expanded}>
      {loading ? '加载中…' : count == null ? '对话' : count + ' 个对话'}<Icon name={expanded ? 'down' : 'right'} size={13}/>
    </button>
    {expanded && <div className="p-children">
      {error && <button className="p-hint" onClick={retry} title={error}>加载失败，点击重试</button>}
      {chats?.map(chat => <Row key={chat.id} chat={chat} selected={activeChat === chat.id} onOpen={() => open(chat)}/>)}
      {!error && chats?.length === 0 && task.state === 'ready' &&
        <button className="p-create-link" onClick={add}><Icon name="add" size={13}/>新建对话</button>}
    </div>}
  </div>
}

export function Portal() {
  const [web, setWeb] = useState<Page>()
  const [notice, setNotice] = useState('')
  const [side, setSide] = useState(true)
  const [details, setDetails] = useState(false)
  const [narrow, setNarrow] = useState(266)
  const [search, setSearch] = useState('')
  const searchBox = useRef<HTMLInputElement>(null)
  const [filter, setFilter] = useState<Filter>('all')
  const [filters, setFilters] = useState(false)
  const [modal, setModal] = useState<Modal>(null)
  const [repo, setRepo] = useState('')
  const [providerChoice, setProviderChoice] = useState<Provider>()
  const [draftTask, setDraftTask] = useState('')
  const [tabs, setTabs] = useState<Tab[]>([])
  const [trails, setTrails] = useState<{ routes: Route[]; index: number }>({routes: [], index: -1})
  const route = trails.routes[trails.index]
  const catalog = useCatalog(!web)
  const { data, expanded, errors, toggle, collapse, refresh, load, loading } = catalog
  const registered = useCallback((id: string) => { void load('chats', id) }, [load])
  const probe = useSessions(!web, registered)
  const sessions = probe.sessions
  const allTasks = [...data.tasks, ...data.folders.flatMap(folder => data.branches[folder.id] ?? [])]
  const taskFor = (id?: string) => allTasks.find(t => t.id === id)
  const current = taskFor(route?.task)
  const draft = taskFor(draftTask)
  const tab = tabs.find(t => t.id === route?.tab)
  const sessionFor = (t: Tab) => sessions.find(s => s.requestId === t.id)
  const live = tab && sessionFor(tab)
  const activeChat = live?.chatId || tab?.resume
  const query = search.trim().toLocaleLowerCase()
  const tabStrip = useRef<HTMLDivElement>(null)
  // A second layout can arrive before React commits the launch receipt.
  const launchQueue = useRef(new Set<string>())
  const sessionOf = (chat: Chat) => sessions.find(s => s.taskId === chat.taskId && s.chatId === chat.id && s.running)
  const titleOf = (t: Tab) => {
    const id = sessionFor(t)?.chatId || t.resume
    return data.chats[t.taskId]?.find(c => c.id === id)?.title || t.title
  }
  const navigate = useCallback((next: Route) => {
    setNotice('')
    setTrails(prev => {
      const at = prev.routes[prev.index]
      if (at?.task === next.task && at?.tab === next.tab) return prev
      const routes = [...prev.routes.slice(0, prev.index + 1), next].slice(-60)
      return {routes, index: routes.length - 1}
    })
  }, [])
  const createdTask = useRef('')
  useEffect(() => {
    if (!current || createdTask.current !== current.id) return
    createdTask.current = ''
    toggle(current.id, true)
    document.querySelector('.p-workspace[data-selected=true]')?.scrollIntoView({block:'nearest'})
  }, [current, toggle])
  const initial = useRef(false)
  useEffect(() => {
    if (initial.current || loading || web) return
    const first = data.tasks[0]
    if (first) {
      initial.current = true
      navigate({task:first.id})
      toggle(first.id,true)
    } else if (data.folders[0]) {
      initial.current = true
      toggle('folder/' + data.folders[0].id,true)
    }
  }, [loading, data, web, navigate, toggle])

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(''), 6500)
    return () => window.clearTimeout(timer)
  }, [notice])
  useLayoutEffect(() => {
    tabStrip.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block:'nearest', inline:'nearest' })
  }, [tab?.id, web])
  const openWeb = async (page: Page, taskId?: string, chatId?: string) => {
    setModal(null)
    const payload = {page, ...(taskId ? { taskId } : {}), ...(chatId ? { chatId } : {})}
    try { await call('web', payload); setWeb(page) }
    catch (e) { setNotice(message(e)) }
  }
  const home = async () => {
    try { await call('home'); setWeb(undefined) }
    catch (e) { setNotice(message(e)) }
  }
  const newChat = (target?: Workspace, provider?: Provider) => {
    const pick = target || current || allTasks.find(task => task.state === 'ready')
    if (!pick) { setModal('create'); return }
    setProviderChoice(provider)
    setDraftTask(pick.id)
    setRepo(pick.repos.length === 1 ? pick.repos[0] : '')
    setModal('new')
  }
  const choose = (target: Workspace, arrow = false) => {
    if (!arrow) navigate({ task: target.id })
    toggle(target.id, arrow ? undefined : true)
  }
  const showTab = (entry: Tab) => {
    setModal(null)
    const folder = data.folders.find(f => data.branches[f.id]?.some(t => t.id === entry.taskId))
    if (folder && !expanded.has('folder/' + folder.id)) toggle('folder/' + folder.id, true)
    if (!expanded.has(entry.taskId)) toggle(entry.taskId, true)
    navigate({ task: entry.taskId, tab: entry.id })
  }
  const attach = (entry: Tab) => {
    setTabs(old => old.some(t => t.id === entry.id) ? old : [...old,entry])
    showTab(entry)
  }
  const launch = (taskId: string, provider: Provider, resume?: string, title?: string, repository?: string) => {
    attach({ taskId, id: crypto.randomUUID(), provider, resume, repo:repository, title:title || names[provider] })
  }
  const restore = (session: Session, title?: string) => {
    attach({ taskId:session.taskId, id:session.requestId, resume:session.chatId, title:title || names[session.provider],
      provider: session.provider, started:true })
  }
  const openChat = (chat: Chat) => {
    if (!chat.native || (chat.provider !== 'codex' && chat.provider !== 'claude-code')) {
      void openWeb('tasks',chat.taskId,chat.id)
      return
    }
    const session = sessionOf(chat)
    if (session) { restore(session,chat.title); return }
    const existing = tabs.find(t => t.taskId === chat.taskId && (t.resume === chat.id || sessionFor(t)?.chatId === chat.id))
    if (existing) showTab(existing)
    else launch(chat.taskId, chat.provider, chat.id, chat.title)
  }
  const failure = useCallback((id: string, error: string) => {
    setTabs(old => old.map(t => t.id === id ? { ...t, error } : t))
  }, [])
  const start = useCallback(async (entry:Tab) => {
    if (launchQueue.current.has(entry.id)) return
    launchQueue.current.add(entry.id)
    try {
      const result = await call<Session>('start', {taskId:entry.taskId, provider:entry.provider, requestId:entry.id,
        ...(entry.resume ? { chatId:entry.resume } : entry.repo ? { repo:entry.repo } : {})})
      setTabs(old => result.requestId !== entry.id && old.some(t => t.id === result.requestId)
        ? old.filter(t => t.id !== entry.id)
        : old.map(t => t.id === entry.id ? { ...t, started:true, id:result.requestId } : t))
      if (result.requestId !== entry.id) {
        setTrails(old => ({ ...old, routes:old.routes.map(r => r.tab === entry.id ? {...r,tab:result.requestId} : r) }))
      }
      window.dispatchEvent(new Event('weacon-desktop-changed'))
    } catch (e) { failure(entry.id, message(e)) }
  }, [failure])
  const closeTab = (id: string) => {
    launchQueue.current.delete(id)
    const remaining = tabs.filter(t => t.id !== id)
    const next = remaining[Math.min(tabs.findIndex(t => t.id === id),remaining.length - 1)]
    setTabs(remaining)
    setTrails(prev => ({
      index: prev.index,
      routes: prev.routes.map(r => r.tab !== id ? r : next ? { task:next.taskId, tab:next.id } : { task:r.task }),
    }))
  }
  const stop = async () => {
    if (!tab) return
    try {
      await call('stop', {taskId:tab.taskId, key:tab.resume || tab.id})
      closeTab(tab.id)
      setModal(null)
    } catch (e) { setNotice(message(e)); setModal(null) }
  }
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (web || modal || !(event.metaKey || event.ctrlKey)) return
      switch (event.key.toLowerCase()) {
        case 'k': setSide(true); requestAnimationFrame(() => searchBox.current?.focus()); break
        case 'n': setModal('create'); break
        case 't': newChat(); break
        case 'b': setSide(old => !old); break
        default: return
      }
      event.preventDefault()
    }
    window.addEventListener('keydown', keydown)
    return () => window.removeEventListener('keydown', keydown)
  })
  const recent = allTasks.flatMap(t => data.chats[t.id] ?? [])
    .filter(c => !query || c.title.toLocaleLowerCase().includes(query))
    .sort((a,b) => b.updated.localeCompare(a.updated)).slice(0,4)
  const visibleSessions = sessions.filter(s => s.running && taskFor(s.taskId))
  const card = (task: Workspace, inMatchedFolder = false) => {
    const chats = data.chats[task.id]
    const running = sessions.some(s => s.running && s.taskId === task.id) || chats?.some(c => c.state === 'running') === true
    const matches = inMatchedFolder || [task.name, task.branch, ...task.repos].some(s => s.toLocaleLowerCase().includes(query))
    const shown = matches ? chats : chats?.filter(c => c.title.toLocaleLowerCase().includes(query))
    if (!matches && !shown?.length || filter === 'ready' && task.state !== 'ready' || filter === 'active' && !running) return null
    return <TaskCard key={task.id} task={task} chats={shown} running={running} selected={task.id === route?.task}
      expanded={expanded.has(task.id) || !matches} open={openChat} select={arrow => choose(task,arrow)}
      activeChat={activeChat} add={() => newChat(task)} error={errors['chats'+task.id]} retry={() => registered(task.id)}/>
  }
  const managed = data.tasks.map(t => card(t)).filter(Boolean)
  const folders = data.folders.filter(f => !query || f.name.toLocaleLowerCase().includes(query) ||
    data.branches[f.id]?.some(t => t.name.toLocaleLowerCase().includes(query) || data.chats[t.id]?.some(c => c.title.toLocaleLowerCase().includes(query))))
  const hideTerminal = !!modal || !!web
  const error = errors.tasks || errors.folders
  const heading = current?.name || (route ? '正在同步任务…' : '本地 Mac')
  const busy = current?.state === 'creating'
  const back = (delta:number) => setTrails(t => ({ ...t, index:t.index + delta }))
  return <div className={'portal' + (!side ? ' slim' : '')} style={{ '--p-side': narrow + 'px' } as React.CSSProperties}>
    {web && <div className="p-web"><button onClick={() => void home()}><Icon name="back"/>返回工作区</button>
      <span>Weacon · {pages[web]}</span></div>}
    {!web && <>
      {side && <aside className="p-side">
        <div className="p-brand"><strong>Weacon</strong>
          <Tool label="收起侧栏" icon="leftPane" onClick={() => setSide(false)}/>
          <span className="p-flex"/>
          <Tool label="上一个工作区" icon="back" disabled={trails.index < 1} onClick={() => back(-1)}/>
          <Tool label="下一个工作区" icon="forward" disabled={trails.index >= trails.routes.length - 1} onClick={() => back(1)}/>
        </div>
        <div className="p-nav">
          <label className="p-search"><Icon name="search" size={17}/><input ref={searchBox} aria-label="搜索工作区和对话" title="搜索任务、目录及已加载的对话" placeholder="搜索"
            value={search} onChange={e => setSearch(e.target.value)}/>
            {search && <Tool label="清空搜索" icon="close" onClick={() => setSearch('')}/>}
          </label>
          <button onClick={() => void openWeb('tasks')}><Icon name="tasks" size={17}/>任务</button>
          <button onClick={() => void openWeb('scheduled-tasks')}><Icon name="clock" size={17}/>自动化</button>
          <button onClick={() => void openWeb('devbox')}><Icon name="mac" size={17}/>开发机</button>
        </div>
        <section className="p-recent">
          <div className="p-section-title"><span>最近对话</span><Tool label="Agent 管理" icon="bot" onClick={() => void openWeb('agents')}/>
            <Tool label="新建对话" icon="add" onClick={() => newChat()}/></div>
          <div className="p-recents">
            {visibleSessions.map(s => {
              const match = data.chats[s.taskId]?.find(c => c.id === s.chatId)
              return <button className="p-recent-row" key={s.requestId} onClick={() => restore(s,match?.title)}>
                <ProviderMark provider={s.provider}/><span className="p-ellipsis">{match?.title || names[s.provider] + ' · ' + taskFor(s.taskId)?.name}</span>
                <span className="p-dot ready"/></button>
            })}
            {recent.filter(c => !sessionOf(c)).map(c => <button className="p-recent-row" key={c.id} onClick={() => openChat(c)}>
              <Icon name="chat" size={14}/><span className="p-ellipsis">{c.title || names[c.provider]}</span><small>{relative(c.updated)}</small></button>)}
            {!recent.length && !visibleSessions.length && <div className="p-hint">暂无最近对话</div>}
          </div>
        </section>
        <section className="p-catalog">
          <div className="p-section-title"><span>工作区</span>
            <Tool label="刷新工作区" icon="refresh" onClick={refresh}/>
            <Tool label="筛选工作区" icon="filter" aria-pressed={filters || filter !== 'all'} onClick={() => setFilters(!filters)}/>
            <Tool label="全部收起" icon="fold" onClick={collapse}/>
            <Tool label="新建 Task" icon="add" onClick={() => setModal('create')}/>
          </div>
          {filters && <div className="p-filters">{(['all','ready','active'] as const).map((item,i) =>
            <button aria-pressed={filter === item} key={item} onClick={() => setFilter(item)}>{['全部','已就绪','运行中'][i]}</button>)}</div>}
          <div className="p-tree">
            {error && <button className="p-hint p-error" onClick={refresh}>{error} 点击重试</button>}
            {loading && <div className="p-hint">正在读取本机任务…</div>}
            {!!managed.length && <div className="p-group"><Icon name="tasks" size={14}/>本机任务</div>}
            {managed}
            {!!folders.length && <div className="p-group"><Icon name="folder" size={14}/>本地目录</div>}
            {folders.map(folder => {
              const key = 'folder/' + folder.id
              const branches = data.branches[folder.id]
              return <div key={key}>
                <button className="p-folder" onClick={() => toggle(key)} aria-expanded={expanded.has(key)}>
                  <Icon name={expanded.has(key) ? 'down' : 'right'} size={14}/><Icon name="folder"/><span className="p-ellipsis">{folder.name}</span>
                </button>
                {expanded.has(key) && <div className="p-branches">
                  {errors['branches'+folder.id] && <button className="p-hint" onClick={() => void load('branches',folder.id)}>无法读取分支，重试</button>}
                  {!branches && !errors['branches'+folder.id] ? <small>正在读取分支…</small> : branches?.map(t => card(t, folder.name.toLocaleLowerCase().includes(query)))}
                </div>}
              </div>
            })}
            {!loading && !managed.length && !folders.length && !error &&
              <div className="p-hint">{query || filter !== 'all' ? '没有匹配的工作区' : '暂无工作区'}</div>}
          </div>
        </section>
        <div className="p-tools"><Tool label="设置" icon="settings" onClick={() => void openWeb('settings')}/>
          <Tool label="机器人配置" icon="bot" onClick={() => void openWeb('bots')}/>
          <span className="p-flex"/><Tool label="定位当前任务" icon="branch" disabled={!current}
            onClick={() => { if (current) void openWeb('tasks',current.id) }}/>
        </div>
        <div className="p-resize" onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)}
          onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) setNarrow(Math.max(224,Math.min(430,e.clientX))) }}/>
      </aside>}
      <main className="p-stage">
        <div className="p-strip">
          {!side && <Tool label="展开侧栏" icon="leftPane" onClick={() => setSide(true)}/>}
          <div role="tablist" className="p-tabs" ref={tabStrip}>
          {tabs.map(t => <div key={t.id} className="p-tab" data-current={t.id === tab?.id}>
            <button role="tab" aria-selected={t.id === tab?.id} title={titleOf(t)} onClick={() => showTab(t)}>
              <ProviderMark provider={t.provider}/><span className="p-ellipsis">{titleOf(t)}</span></button>
            <Tool label={'关闭标签 ' + titleOf(t)} icon="close" onClick={() => closeTab(t.id)}/>
          </div>)}
          {!tab && <div className="p-tab" data-current="true"><span><Icon name="terminal" size={15}/>{current ? '新对话' : '工作区'}</span></div>}
          </div>
          <Tool label="新建终端标签" icon="add" onClick={() => newChat()}/>
          <div className="p-flex"/>
          <Tool label="更多操作" icon="more" onClick={() => setModal('menu')}/>
          <Tool label="任务详情" icon="rightPane" aria-pressed={details} onClick={() => setDetails(!details)}/>
        </div>
        <div className="p-body">
          {tab && current ? <Terminal tab={tab} session={live} hidden={hideTerminal} start={start} failure={failure}
            history={activeChat ? () => void openWeb('tasks',tab.taskId,activeChat) : undefined}
            retry={() => {
              closeTab(tab.id)
              launch(tab.taskId,tab.provider,activeChat,titleOf(tab), activeChat ? undefined : tab.repo)
            }}/>
            : <div className="p-home"><div className="p-home-inner">
              <div className="p-title-icon"><Icon name="terminal" size={24}/></div>
              <h1>{loading ? '正在加载…' : heading}</h1>
              {current && <p><Icon name="branch" size={14}/>{current.branch || '空工作区'}<span>·</span>本地 Mac</p>}
              {current?.state === 'ready' ? <>
                <div className="p-choices">{providers.map(p => <button key={p} onClick={() => {
                  if (current.repos.length > 1) newChat(current, p)
                  else launch(current.id,p,undefined,undefined,current.repos[0])
                }}><ProviderMark provider={p}/>{names[p]}<Icon name="add"/></button>)}</div>
                {current.repos.length > 1 && <small>选择工作仓库后启动终端</small>}
                {probe.pluginState === 'needsTrust' && <div className="p-trust" role="status">
                  暂时无法确认 Codex 的 Weacon 插件来源或权限。已保留当前配置，可点击底部重试。
                </div>}
                {!!data.chats[current.id]?.length && <div className="p-history"><div>最近对话</div>
                  {data.chats[current.id].slice(0,4).map(chat => <Row key={chat.id} chat={chat} selected={false} onOpen={() => openChat(chat)}/>)}
                </div>}
              </> : current ? <div className="p-row">
                {busy ? '正在初始化工作区…' : '工作区初始化失败'}
                <button className="p-solid" onClick={() => void openWeb('tasks',current.id)}>查看任务</button>
              </div> : !loading && <div className="p-row">
                {allTasks.length ? <button className="p-solid" onClick={() => newChat()}>选择任务</button> :
                  <button className="p-solid" onClick={() => setModal('create')}><Icon name="add"/>新建 Task</button>}
              </div>}
            </div></div>}
          {details && <aside className="p-details">
            <div className="p-between"><strong>任务详情</strong><Tool label="收起详情" icon="close" onClick={() => setDetails(false)}/></div>
            {current && <>
              <h3>{current.name}</h3><small>分支</small><p>{current.branch || '无'}</p>
              <small>仓库</small><p>{current.repos.join('、') || (current.local ? '本地目录' : '未关联仓库')}</p>
              <button className="p-solid" onClick={() => void openWeb('tasks',current.id,activeChat)}>在平台查看<Icon name="external"/></button>
            </>}
            {live?.running && <button className="p-solid" onClick={() => setModal('stop')}><Icon name="stop"/>结束终端</button>}
          </aside>}
        </div>
      </main>
      <footer className="p-footer">
        <button onClick={() => void openWeb('devbox')} title={probe.error || '查看设备'}>
          <span className={'p-dot ' + (probe.agentId ? 'ready' : 'idle')}/>本地 Mac
          <span>{probe.agentId ? '已连接' : probe.error ? '终端不可用' : '检查中'}</span>
        </button>
        {probe.pluginState && <button className="p-plugin" data-state={probe.pluginState}
          disabled={probe.pluginState === 'checking' || probe.pluginState === 'installing' || probe.pluginState === 'verifying'}
          title={probe.pluginState === 'needsTrust' ? '重新验证 Codex 的 Weacon 插件' : '检查并更新本机 Weacon 插件'}
          onClick={() => { void call('checkPlugins').catch(e => setNotice(message(e))) }}>
          <Icon name="plug" size={13}/>{pluginLabels[probe.pluginState]}
        </button>}
        <span className="p-flex"/>
        {current && <span className="p-ellipsis">{current.name}</span>}
        {live?.running && <span className="p-sync">{live.chatId ? '已关联 Weacon' : '等待 Plugin 登记'}</span>}
        <span><Icon name="terminal" size={14}/>{sessions.filter(s => s.running).length} 个终端</span>
        <button onClick={refresh} aria-label="同步"><Icon name="refresh" size={13}/></button>
      </footer>
    </>}
    {notice && <div role="status" className="p-toast">{notice}</div>}
    {modal === 'create' && <CreateTask close={() => setModal(null)} refresh={refresh} created={result => {
      setModal(null); setSearch(''); setFilter('all')
      initial.current = true
      createdTask.current = result.id
      navigate({task:result.id})
      refresh()
      if (!result.accepted) setNotice(result.unknown ? '平台已创建任务，正在等待本机确认。' : '任务初始化失败，请在平台查看详情。')
    }}/>}
    {modal === 'new' && <Dialog title="新建终端对话" close={() => setModal(null)}>
      <div className="p-dialog-body">
        <label>工作区<select value={draftTask} onChange={e => {
          const chosen = taskFor(e.target.value)
          setDraftTask(e.target.value)
          setRepo(chosen?.repos.length === 1 ? chosen.repos[0] : '')
        }}>{allTasks.map(t => <option key={t.id} value={t.id} disabled={t.state !== 'ready'}>{t.name}{t.local ? ' · 本地目录' : ''}</option>)}</select></label>
        {draft && draft.repos.length > 1 && <label>工作仓库<select value={repo} onChange={e => setRepo(e.target.value)}>
          <option value="">选择仓库</option>{draft.repos.map(r => <option key={r}>{r}</option>)}
        </select></label>}
        <div className="p-choices">{(providerChoice ? [providerChoice] : providers).map(p => <button key={p}
          disabled={draft?.state !== 'ready' || (draft.repos.length > 1 && !repo)}
          onClick={() => draft && launch(draft.id,p,undefined,undefined,repo || undefined)}>
          <ProviderMark provider={p}/>{names[p]}<Icon name="terminal"/></button>)}</div>
      </div>
    </Dialog>}
    {modal === 'stop' && <Dialog title="结束当前终端？" close={() => setModal(null)}>
      <p>这会停止正在运行的 CLI。已登记的对话仍可从工作区继续。</p>
      <div className="p-actions"><button onClick={() => setModal(null)}>取消</button><button className="p-primary" onClick={() => void stop()}>结束终端</button></div>
    </Dialog>}
    {modal === 'menu' && <Dialog title="工作区操作" close={() => setModal(null)}>
      <div className="p-menu">
        <button onClick={() => { setModal(null); newChat() }}><Icon name="terminal"/>新建对话</button>
        <button onClick={() => setModal('create')}><Icon name="add"/>新建 Task</button>
        {current && <button onClick={() => void openWeb('tasks',current.id,activeChat)}><Icon name="external"/>在平台查看</button>}
        {tab && <button onClick={() => { closeTab(tab.id); setModal(null) }}><Icon name="close"/>关闭标签，保留终端</button>}
        {live?.running && <button onClick={() => setModal('stop')}><Icon name="stop"/>结束当前终端</button>}
      </div>
    </Dialog>}
  </div>
}
