import { useCallback, useEffect, useRef, useState } from 'react'

import { Portal } from '../../portal/Portal'
import { hasPortal } from '../../portal/bridge'

const steps = {
  checking: ['正在检查连接', '正在核对当前账号和这台 Mac 的连接状态。'],
  login: ['登录 Weacon', '请在系统浏览器完成 SSO。登录后将自动连接这台 Mac，安装并信任经验证的 Weacon 插件。'],
  waiting: ['请在浏览器中登录', '完成登录后，在浏览器提示时选择打开 Weacon。'],
  connecting: ['正在连接这台 Mac', '正在准备运行环境并等待平台确认连接。首次安装可能需要几分钟。'],
  ready: ['正在打开工作区', '已连接这台 Mac。'],
  error: ['暂时无法进入工作区', '请检查网络和本机连接后重试。'],
}
type State = keyof typeof steps
type Operation = 'boot' | 'login' | 'cancel' | 'retry'
type Status = { state: State; message?: string }
type Bridge = { postMessage: (input: { op: Operation }) => Promise<Status> }
const actions = {
  login: ['login', '在浏览器中登录'],
  waiting: ['cancel', '取消登录'],
  error: ['retry', '重新检查'],
} as const

function useLaunch() {
  const [status, set] = useState<Status>({ state: 'checking' })
  const generation = useRef(0)
  const busy = useRef(false)
  const publish = useCallback((value: Status) => {
    generation.current++
    busy.current = false
    set(value && Object.hasOwn(steps, value.state) ? value : { state: 'error' })
  }, [])
  const run = useCallback(async (op: Operation) => {
    if (busy.current) return
    const current = ++generation.current
    busy.current = true
    set({ state: 'checking' })
    try {
      const host = window as Window & { webkit?: { messageHandlers?: { weaconShell?: Bridge } } }
      const bridge = host.webkit?.messageHandlers?.weaconShell
      if (!bridge) return publish({ state: 'error', message: '请从 Mac 上的 Weacon 应用打开此页面。' })
      const result = await bridge.postMessage({ op })
      if (current === generation.current) publish(result)
    } catch {
      if (current === generation.current) publish({ state: 'error', message: '无法与 Weacon 应用通信，请重试。' })
    }
  }, [publish])
  useEffect(() => {
    const receive = (event: Event) => publish((event as CustomEvent<Status>).detail)
    window.addEventListener('weacon-shell', receive)
    void run('boot')
    return () => {
      window.removeEventListener('weacon-shell', receive)
      generation.current++
      busy.current = false
    }
  }, [run, publish])
  return { status, run }
}

function Signal() {
  return <svg className="signal" viewBox="0 0 520 600" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    <defs>
      <linearGradient id="fade" x1="0" x2="1" y1="0" y2="0">
        <stop offset="0" stopColor="#666" /><stop offset="0.53" stopColor="white" /><stop offset="1" stopColor="#666" />
      </linearGradient>
    </defs>
    <g fill="none" stroke="url(#fade)" strokeWidth="0.85">
      {Array.from({ length: 34 }, (_, i) => (
        <path key={i} opacity={0.8 - i * 0.019}
          d={`M-10 ${336+i*4} C160 ${336+i*4} 146 ${307+i*6} 219 ${210+i*7} S283 ${462-i*4} 348 ${321+i*3} S431 ${275+i*6} 532 ${275+i*6}`} />
      ))}
    </g>
  </svg>
}

export default function Start() {
  const { status: { state, message }, run } = useLaunch()
  if (state === 'ready' && hasPortal()) return <Portal />
  const [title, description] = steps[state]
  const action = state in actions ? actions[state as keyof typeof actions] : null
  return <div className="launch">
    <aside>
      <div className="wordmark"><img src="./weacon.png" alt="" />Weacon</div>
      <Signal />
      <span className="caption">Weacon for macOS</span>
    </aside>
    <main>
      <section aria-live="polite">
        <img className="compact" alt="Weacon" src="./weacon.png" />
        <h1>{title}</h1>
        <p>{state === 'connecting' ? description : message || description}</p>
        {action ? (
          <button className="action" type="button" data-secondary={state === 'waiting'} onClick={() => void run(action[0])}>
            {action[1]}
            {state === 'login' && <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" aria-hidden="true">
              <path d="M6 3H3v10h10v-3M8.5 2.5h5v5M7 9l6.5-6.5" strokeWidth="1.4" strokeLinejoin="round"/>
            </svg>}
          </button>
        ) : <div role="progressbar" aria-label={title}><span /></div>}
      </section>
    </main>
  </div>
}
