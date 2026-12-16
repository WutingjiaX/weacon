import type { ButtonHTMLAttributes } from 'react'

const paths = {
  search:'M20 20l-5-5 M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0',
  tasks:'M9 5h12M9 12h12M9 19h12M3 5h.5M3 12h.5M3 19h.5',
  clock:'M4 13V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v4M8 2v4m8-4v4M4 9h16m-5 7v-3m0 3 2 1m3-1a5 5 0 1 1-10 0 5 5 0 0 1 10 0M4 16v2a2 2 0 0 0 2 2h2',
  mac:'M4 4h16a1 1 0 0 1 1 1v11H3V5a1 1 0 0 1 1-1M2 19h20',
  add:'M12 5v14M5 12h14',
  more:'M4 12h.2m7.8 0h.2m7.8 0h.2',
  close:'M6 6l12 12M18 6 6 18',
  up:'M6 15l6-6 6 6', down:'M6 9l6 6 6-6', right:'M9 6l6 6-6 6',
  back:'M20 12H4m7-7-7 7 7 7',forward:'M4 12h16m-7-7 7 7-7 7',
  chat:'M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H8l-5 3V6a2 2 0 0 1 2-2',
  terminal:'m5 5 7 7-7 7m8 0h7',
  leftPane:'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2M9 4v16',
  rightPane:'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2M15 4v16',
  folder:'M3 5a1 1 0 0 1 1-1h6l2 3h8a1 1 0 0 1 1 1v11H3Z',
  branch:'M6 3v12m0 0a3 3 0 1 0 .01 0M9 17c6 0 9-2 9-8m0 0a3 3 0 1 0-.01 0',
  refresh:'M20 10a8 8 0 1 0-1 7M20 4v6h-6',
  filter:'M3 6h4m4 0h10M3 12h10m4 0h4M3 18h2m4 0h12M8 4v4m8 2v4M7 16v4',
  done:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0m-13 0 3 3 5-6',
  alert:'M12 7v6m0 3v.3M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0',
  settings:'M9 4l1-2h4l1 2 3 2 2-.1 2 3.6-1.7 2.5.1 2 1.2 1.8-2.1 3.5L17 19l-2 1-1 2h-4l-1-2-2-1-2.5.3-2-3.5L4 14v-3L2 9.5 4 6h3z M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0',
  external:'M9 4H4v16h16v-5M13 4h7v7M10 14 20 4',
  bot:'M4 8h16v12H4zM1 12v4m22-4v4M12 8V4H8m1 9v2m6-2v2',
  stop:'M5 5h14v14H5z', end:'M15 8l4 4-4 4m4-4H7m3-9H3v18h7',
  fold:'M4 4h16M4 20h16m-12-5 4-3 4 3M8 8l4 3 4-3',
  plug:'M8 4v5m8-5v5M6 9h12v3a6 6 0 0 1-12 0zM12 18v4',
  bell:'M4 17h16c-2-2-2-4-2-8a6 6 0 0 0-12 0c0 4 0 6-2 8m6 3h4',
}
export type Glyph = keyof typeof paths
export function Icon({ name, size = 16 }: { name: Glyph; size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth={name === 'more' ? 3.6 : 1.7} strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>
}

export function Tool({ icon, label, ...props }: { icon: Glyph; label: string } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" className="portal-tool" aria-label={label} title={label} {...props}><Icon name={icon} /></button>
}

export const names: Record<string,string> = {
  codex: 'Codex', 'claude-code': 'Claude Code', traex: 'TraeX', pi: 'Pi', dsh: 'DeepSeek Harness', antigravity: 'Antigravity',
}

export function ProviderMark({ provider }: { provider: string }) {
  if (!Object.hasOwn(names, provider)) return <Icon name="terminal" />
  return <img alt="" className={'provider-mark ' + provider} src={'./agent-icons/' + provider + '.svg'} />
}
