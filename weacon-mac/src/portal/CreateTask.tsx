import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { call, message, type Repo } from './bridge'
import { Icon, Tool } from './icons'

export function Dialog({ title, close, children }: {title: string; close: () => void; children: ReactNode}) {
  const element = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = element.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return <dialog className="p-dialog" aria-label={title} ref={element} onCancel={e => { e.preventDefault(); close() }}>
    <div className="p-dialog-head"><strong>{title}</strong><Tool icon="close" label="关闭" onClick={close} /></div>
    {children}
  </dialog>
}

type Selection = { name: string; branch: string; targetPath: string }
type Receipt = { id: string; accepted: boolean; unknown: boolean }
export function CreateTask({ close, created, refresh }: { close: () => void; created: (result: Receipt) => void; refresh: () => void }) {
  const [repos, setRepos] = useState<Repo[]>()
  const [error, setError] = useState('')
  const [repoError, setRepoError] = useState('')
  const [selected, setSelected] = useState<Selection[]>([])
  const [name, setName] = useState('')
  const [branch, setBranch] = useState('')
  const [description, setDescription] = useState('')
  const [busy, setBusy] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const sending = useRef(false)
  useEffect(() => {
    let active = true
    setRepoError('')
    void call<{ items: Repo[] }>('repos').then(value => { if (active) setRepos(value.items) })
      .catch(e => { if (active) setRepoError(message(e)) })
    return () => { active = false }
  }, [attempt])
  const update = (row: Selection, field: keyof Selection, value: string) =>
    setSelected(old => old.map(item => item.name === row.name ? { ...item, [field]: value } : item))
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!name.trim() || sending.current) return
    const specs = selected.map(item => ({ name: item.name, branch: item.branch.trim(), targetPath: item.targetPath.trim() }))
    const paths = new Set<string>()
    for (const item of specs) {
      if (!item.branch) { setError('请填写 ' + item.name + ' 的基准分支。'); return }
      const parts = item.targetPath.split('/')
      const path = parts.filter(s => s && s !== '.').join('/')
      if (!path || paths.has(path) || item.targetPath.startsWith('/') || parts.includes('..') || item.targetPath.includes('\\')) {
        setError('请为每个仓库填写不重复的工作区相对路径。'); return
      }
      paths.add(path)
    }
    sending.current = true
    setBusy(true); setError('')
    try {
      created(await call<Receipt>('createTask', {
        name: name.trim(), description: description.trim(), featureId: branch.trim(), repos: specs,
      }))
    } catch (e) {
      refresh()
      setError(message(e))
      setBusy(false)
      sending.current = false
    }
  }
  return <Dialog title="新建 Task" close={() => { if (!busy) close() }}>
    <form onSubmit={submit}>
      <fieldset disabled={busy}>
        <label>任务名称<input required autoFocus placeholder="任务名称" value={name} maxLength={128}
          onChange={e => setName(e.target.value)}/></label>
        <label>新分支名<input placeholder="留空使用 Weacon 自动生成的分支" value={branch} maxLength={200}
          onChange={e => setBranch(e.target.value)}/></label>
        <label>任务描述<textarea rows={2} maxLength={2000} placeholder="可选" value={description}
          onChange={e => setDescription(e.target.value)}/></label>
        <div className="p-between"><strong>本机仓库</strong><small>未选择时创建空工作区</small></div>
        {repoError ? <div className="p-hint">{repoError} <button type="button" onClick={() => setAttempt(i => i + 1)}>重试</button></div>
          : !repos ? <small>正在读取仓库…</small> : !repos.length ? <small>本机暂无已登记仓库</small>
          : <div className="p-repos">{repos.map(repo => {
            const item = selected.find(entry => entry.name === repo.name)
            return <div key={repo.name}>
              <label className="p-check">
                <input type="checkbox" checked={!!item} disabled={!repo.available} onChange={() => setSelected(old =>
                  item ? old.filter(entry => entry.name !== repo.name) :
                    [...old, {name: repo.name, branch: repo.branch, targetPath: './' + repo.name}])}/>
                <Icon name="folder"/><span>{repo.name}</span>
                <small>{repo.available ? repo.branch : '暂不可用'}</small>
              </label>
              {item && <div className="p-fields">
                <label>基准分支<input required value={item.branch} onChange={e => update(item, 'branch', e.target.value)}/></label>
                <label>相对路径<input required value={item.targetPath} onChange={e => update(item, 'targetPath', e.target.value)}/></label>
              </div>}
            </div>
          })}</div>}
      </fieldset>
      {error && <div className="p-warn" role="alert">{error}</div>}
      <div className="p-actions">
        <small><Icon name="mac"/>本地 Mac</small>
        <button type="button" disabled={busy} onClick={close}>取消</button>
        <button type="submit" className="p-primary" disabled={busy || !name.trim()}>{busy ? '正在提交…' : '创建任务'}</button>
      </div>
    </form>
  </Dialog>
}
