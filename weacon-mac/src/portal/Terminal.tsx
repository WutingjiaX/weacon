import { useLayoutEffect, useRef } from 'react'
import { call, message, type Session, type Tab } from './bridge'
import { Icon, names, ProviderMark } from './icons'

type Props = {
  tab: Tab; session?: Session; hidden: boolean; retry: () => void; history?: () => void
  start: (tab: Tab) => Promise<void>; failure: (id: string, text: string) => void
}

// The PTY is a sibling NSView. Only the viewport and typed launch intent cross WebKit.
export function Terminal({ tab, session, hidden, retry, history, start, failure }: Props) {
  const area = useRef<HTMLDivElement>(null)
  const running = session?.running
  const problem = tab.error || session?.error
  const stopped = !running && (!!problem || session?.phase === 'closed' || (tab.started && session && session.phase !== 'authorized'))
  const current = useRef(tab)
  current.current = tab
  const key = tab.resume ?? tab.id
  useLayoutEffect(() => {
    const region = area.current
    if (!region || hidden || stopped) {
      void call('hide').catch(() => {})
      return
    }
    let active = true, frame = 0
    const layout = async () => {
      const box = region.getBoundingClientRect()
      const width = window.innerWidth, height = window.innerHeight
      const rect = !document.hidden && box.width > 40 && box.height > 40
        ? {x: box.left, y: box.top, w: box.width, h: box.height} : null
      try {
        await call('layout', { taskId: tab.taskId, key, width, height, rect })
        if (active && rect && !current.current.started && !current.current.error) await start(current.current)
      } catch (e) {
        if (active) failure(tab.id, message(e))
      }
    }
    const schedule = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => void layout())
    }
    const observer = new ResizeObserver(schedule)
    observer.observe(region)
    window.addEventListener('resize', schedule)
    document.addEventListener('visibilitychange', schedule)
    schedule()
    return () => {
      active = false
      observer.disconnect()
      cancelAnimationFrame(frame)
      window.removeEventListener('resize', schedule)
      document.removeEventListener('visibilitychange', schedule)
      void call('hide').catch(() => {})
    }
  }, [hidden, stopped, key, tab.id, tab.taskId, start, failure])
  return <div className="p-terminal" ref={area} aria-label={names[tab.provider] + ' 原生终端'}>
    {(!running || stopped) && <div className="p-notice">
      <ProviderMark provider={tab.provider} />
      <strong>{stopped ? (problem ? '终端暂不可用' : '终端已退出') : '正在启动 ' + names[tab.provider] + '…'}</strong>
      {problem && <p role="alert">{problem}</p>}
      {stopped && <div className="p-row">
        <button className="p-solid" onClick={retry}><Icon name="refresh"/>{tab.resume || session?.chatId ? '继续对话' : '重新打开'}</button>
        {history && <button className="p-solid" onClick={history}>在平台查看</button>}
      </div>}
    </div>}
  </div>
}
