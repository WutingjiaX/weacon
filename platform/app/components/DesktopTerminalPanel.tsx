'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Flex, Select, Typography } from 'antd';
import { space, terminal } from '@/theme/tokens';

export type DesktopProvider = 'codex' | 'claude-code';
export const isDesktopProvider = (provider: string): provider is DesktopProvider => provider === 'codex' || provider === 'claude-code';
export interface DesktopSession {
  requestId: string;
  taskId: string;
  provider: DesktopProvider;
  running: boolean;
  phase: 'authorized' | 'waiting' | 'registered' | 'closed';
  chatId?: string;
  error?: string;
}
interface DesktopBridgeState { agentId?: string; sessions: DesktopSession[]; error?: string }

function bridge() {
  return (window as Window & { webkit?: { messageHandlers?: {
    weaconDesktop?: { postMessage(input: Record<string, unknown>): Promise<unknown> };
  } } }).webkit?.messageHandlers?.weaconDesktop;
}

function request<T>(op: string, details: Record<string, unknown> = {}): Promise<T> {
  const target = bridge();
  return target ? target.postMessage({ v: 1, op, ...details }) as Promise<T>
    : Promise.reject(new Error('桌面终端桥不可用'));
}

export function useDesktopBridge() {
  const [state, setState] = useState<DesktopBridgeState | null>(null);
  useEffect(() => {
    if (!bridge()) return;
    let disposed = false;
    let querying = false;
    let queued = false;
    const refresh = async () => {
      if (querying) { queued = true; return; }
      querying = true;
      try {
        const result = await request<DesktopBridgeState>('probe');
        if (!disposed) setState({ ...result, sessions: Array.isArray(result.sessions) ? result.sessions : [] });
      } catch (error) {
        if (!disposed) setState(current => current ?? { sessions: [], error: error instanceof Error ? error.message : '桌面终端不可用' });
      } finally {
        querying = false;
        if (queued && !disposed) { queued = false; void refresh(); }
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, 6000);
    window.addEventListener('weacon-desktop-changed', refresh);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      window.removeEventListener('weacon-desktop-changed', refresh);
    };
  }, []);
  return state;
}

const overlays = [
  '[aria-modal="true"]', '.ant-modal-wrap', '.ant-drawer-mask', '.ant-drawer-content-wrapper',
  '.ant-dropdown', '.ant-popover', '.ant-select-dropdown',
].join(',');

function overlapsOverlay(region: DOMRect) {
  return [...document.querySelectorAll<HTMLElement>(overlays)].some(element => {
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') return false;
    const overlay = element.getBoundingClientRect();
    return overlay.width > 0 && overlay.height > 0 && overlay.top < region.bottom && overlay.bottom > region.top
      && overlay.left < region.right && overlay.right > region.left;
  });
}

interface Props {
  taskId: string;
  taskName: string;
  provider: DesktopProvider;
  requestId: string;
  chatId?: string;
  session?: DesktopSession;
  repos?: string[];
  onClose: () => void;
  onNewRequest?: () => void;
}

export function DesktopTerminalPanel({ taskId, taskName, provider, requestId, chatId, session, repos, onClose, onNewRequest }: Props) {
  const region = useRef<HTMLDivElement>(null);
  const [repo, setRepo] = useState<string | undefined>(repos?.length === 1 ? repos[0] : undefined);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string>();
  const startingRef = useRef(false);
  const key = chatId ?? requestId;
  const sync = useCallback((force = false) => {
    const box = region.current?.getBoundingClientRect();
    const width = window.innerWidth;
    const height = window.innerHeight;
    const rect = box && !document.hidden && (force || !overlapsOverlay(box))
      ? { x: Math.max(0, box.left), y: Math.max(0, box.top),
          w: Math.max(0, Math.min(width, box.right) - Math.max(0, box.left)),
          h: Math.max(0, Math.min(height, box.bottom) - Math.max(0, box.top)) }
      : null;
    return { taskId, key, rect, width, height };
  }, [taskId, key]);

  useEffect(() => {
    let frame = 0;
    let previous = '';
    const update = () => {
      frame = 0;
      const input = sync();
      const next = JSON.stringify(input);
      if (next !== previous) {
        previous = next;
        void request('layout', input).catch(() => undefined);
      }
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    const size = new ResizeObserver(schedule);
    if (region.current) size.observe(region.current);
    const tree = new MutationObserver(schedule);
    tree.observe(document.body, { subtree: true, childList: true, attributes: true,
      attributeFilter: ['aria-hidden', 'aria-modal', 'class', 'style', 'hidden'] });
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    window.visualViewport?.addEventListener('resize', schedule);
    document.addEventListener('visibilitychange', schedule);
    window.addEventListener('transitionend', schedule, true);
    schedule();
    return () => {
      if (frame) cancelAnimationFrame(frame);
      size.disconnect();
      tree.disconnect();
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
      window.visualViewport?.removeEventListener('resize', schedule);
      document.removeEventListener('visibilitychange', schedule);
      window.removeEventListener('transitionend', schedule, true);
      void request('hide').catch(() => undefined);
    };
  }, [sync]);

  const start = async () => {
    if (startingRef.current) return;
    startingRef.current = true;
    setStarting(true);
    setError(undefined);
    try {
      await request('layout', sync());
      await request('start', { taskId, provider, requestId, ...(chatId ? { chatId } : repo ? { repo } : {}) });
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : String(issue));
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  };

  const running = session?.running === true;
  const status = starting ? '准备终端' : running
    ? session.phase === 'registered' ? '已登记' : '等待首问 · 原生历史落盘后同步'
    : session && session.phase === 'waiting' ? '同步中' : session ? '终端已退出' : chatId ? '原生会话' : '新建原生会话';
  return <Flex vertical style={{ height: '100%', minHeight: 0 }}>
    <Flex wrap align="center" gap={space[2]} style={{ padding: space[3], borderBottom: '1px solid var(--bx-border-secondary)' }}>
      <Typography.Text strong>{taskName}</Typography.Text>
      <Typography.Text type="secondary">{provider === 'codex' ? 'Codex' : 'Claude Code'} · {status}</Typography.Text>
      {running ? <Button size="small" onClick={() => {
        void request('stop', { taskId, key }).catch(issue => setError(String(issue)));
      }}>关闭终端</Button> : null}
      <Button size="small" onClick={onClose}>{chatId ? '查看历史' : '返回任务'}</Button>
    </Flex>
    {error || session?.error ? <Alert type="warning" showIcon title={error || session?.error} style={{ margin: space[3] }} /> : null}
    {!running ? <Flex align="center" gap={space[2]} wrap style={{ padding: space[3] }}>
      {!chatId && (repos?.length ?? 0) > 1 ? <Select value={repo} aria-label="工作仓库" placeholder="选择工作仓库"
        disabled={starting || Boolean(session)} onChange={setRepo} options={repos?.map(value => ({ label: value, value }))}
        style={{ minWidth: 200 }} /> : null}
      {!session ? <Button type="primary" loading={starting} disabled={!chatId && (repos?.length ?? 0) > 1 && !repo}
        onClick={() => void start()}>{chatId ? '继续对话' : '打开终端'}</Button>
        : session.phase !== 'waiting' && onNewRequest ? <Button type="primary" onClick={onNewRequest}>{chatId ? '重新继续' : '新建终端'}</Button> : null}
    </Flex> : null}
    <div ref={region} aria-label="原生终端区域" style={{ flex: 1, minHeight: 0, background: running ? terminal.background : undefined }} />
  </Flex>;
}
