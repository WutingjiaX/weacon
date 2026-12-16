const get = id => document.getElementById(id)
const request = (method, data = {}) => window.orca.plugin.request('weacon.' + method, data, { timeoutMs: 45000 })
const environment = get('environment')
const bot = get('bot')
let busy = false
let previous = ''

function render(state) {
  get('warning').textContent = state.warning
  const serialized = JSON.stringify(state.connections)
  if (previous === serialized) return
  previous = serialized
  get('connections').replaceChildren(...state.connections.map(item => {
    const card = document.createElement('div')
    card.className = 'binding'
    const label = document.createElement('strong')
    label.textContent = [item.name, item.device, item.team].join(' · ')
    const detail = document.createElement('small')
    detail.textContent = [item.status, item.receiving ? (item.activity || '已启用接单') : '未启用接单', item.workspace].filter(Boolean).join(' · ')
    const actions = document.createElement('div')
    actions.className = 'row'
    const toggle = document.createElement('button')
    toggle.textContent = item.receiving ? '停止接单' : '设置接单'
    const remove = document.createElement('button')
    remove.textContent = '断开'
    remove.onclick = () => run(async () => render(await request('disconnect', { id: item.id })))
    toggle.onclick = () => run(async () => {
      if (item.receiving) {
        render(await request('receive', { id: item.id, enable: false }))
        return
      }
      const choices = await request('workspaces', { id: item.id })
      const select = document.createElement('select')
      select.setAttribute('aria-label', '中继工作区')
      select.replaceChildren(...options(choices))
      const note = document.createElement('small')
      note.textContent = '在所选工作区创建临时中继终端。任务使用此 Bot 的环境和权限执行，关联需求时团队成员可查看指令和回信。'
      const enable = document.createElement('button')
      enable.textContent = '启用接单'
      enable.onclick = () => run(async () => render(await request('receive', { id: item.id, enable: true, workspaceId: select.value })))
      const cancel = document.createElement('button')
      cancel.textContent = '取消'
      cancel.onclick = () => { note.remove(); select.remove(); actions.replaceChildren(toggle, remove) }
      actions.before(note, select)
      actions.replaceChildren(enable, cancel)
    })
    actions.append(toggle, remove)
    card.append(label, detail, actions)
    return card
  }))
}

function controls() {
  for (const control of document.querySelectorAll('input, select, button')) control.disabled = busy
  get('connect').disabled = busy || !environment.value || !bot.value || !get('link').value.trim()
}

async function run(action) {
  if (busy) return
  busy = true
  controls()
  get('error').textContent = ''
  try { await action() }
  catch (error) { get('error').textContent = error.message || '连接失败，请重试' }
  finally { busy = false; controls() }
}

function options(items, prefix = '') {
  const counts = new Map()
  for (const { name } of items) counts.set(name, (counts.get(name) || 0) + 1)
  return items.map(({ id, name }) => new Option(prefix + name + (counts.get(name) > 1 ? ' · ' + id : ''), id))
}

async function loadBots() {
  bot.replaceChildren(new Option('正在读取 Bot…', ''))
  try {
    const bots = await request('bots', { environment: environment.value })
    bot.replaceChildren(new Option(bots.length ? '请选择 Bot' : '此环境没有可用的 Bot', ''), ...options(bots))
    if (bots.length === 1) bot.value = bots[0].id
  } catch (error) {
    bot.replaceChildren(new Option('读取失败，请刷新列表', ''))
    throw error
  }
}

async function refresh() {
  const selected = environment.value
  const hint = get('hint')
  bot.replaceChildren(new Option('请先选择环境', ''))
  let remotes = []
  try {
    remotes = await request('environments')
    hint.textContent = remotes.length ? '' : '要添加远端 Bot，请先在 Orca 中配对远端设备，再刷新列表。'
  } catch {
    hint.textContent = '未能读取远端环境。本机仍可使用，请检查配对状态后刷新。'
  }
  hint.hidden = !hint.textContent
  environment.replaceChildren(new Option('本机', 'local'), ...options(remotes, '远端 · '))
  if (selected !== 'local' && !remotes.some(item => item.id === selected)) {
    environment.prepend(new Option('请重新选择环境', ''))
    environment.value = ''
    return
  }
  environment.value = selected
  await loadBots()
}

get('refresh').onclick = () => run(refresh)
environment.onchange = () => run(loadBots)
bot.onchange = controls
get('link').oninput = controls
document.querySelector('form').onsubmit = event => {
  event.preventDefault()
  void run(async () => {
    render(await request('connect', { link: get('link').value, environment: environment.value, botId: bot.value }))
    get('link').value = ''
  })
}

void run(async () => { render(await request('status')); await refresh() })
setInterval(async () => {
  if (busy) return
  try {
    const state = await request('status')
    if (!busy) render(state)
  } catch { get('warning').textContent = '插件暂不可用，请重新加载。' }
}, 3000)
