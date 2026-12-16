'use client';

import '@xterm/xterm/css/xterm.css';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, App, Button, Flex, Input, Popconfirm, Spin } from 'antd';
import { CloseOutlined, PlusOutlined, ReloadOutlined, StopOutlined } from '@ant-design/icons';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { withBase } from '../lib/basePath';
import { usePageRealtime } from '../lib/PageRealtimeContext';
import { terminal as terminalColors } from '@/theme/tokens';

interface TicketResponse {
  ok: boolean;
  endpoint?: string;
  gatewayToken?: string;
  running?: boolean;
  generation?: number;
  shellId?: string;
  name?: string;
  shells?: ShellSummary[];
  error?: string;
}

interface ShellSummary {
  shellId: string;
  name: string;
  running: boolean;
  generation: number;
}

const terminalButtonStyle = {
  color: terminalColors.textStrong,
  borderColor: terminalColors.borderStrong,
  background: 'transparent',
};

const terminalDangerButtonStyle = {
  ...terminalButtonStyle,
  borderColor: terminalColors.error,
};

export function ShellTerminal({ taskId, shellId, active, onTerminate, requestUrl, requestBody, scopeLabel = 'Task', pauseWhenIdle = false }: { taskId: string; shellId: string; active: boolean; onTerminate: () => Promise<void>; requestUrl?: string; requestBody?: Record<string, unknown>; scopeLabel?: string; pauseWhenIdle?: boolean }) {
  const { message } = App.useApp();
  // Only persistent Shells can opt in. Some temporary installation Shells
  // are terminated by the Agent when their client disconnects.
  const { mode, idleVersion } = usePageRealtime(active && pauseWhenIdle);
  const pagePaused = pauseWhenIdle && mode === 'paused';
  const attachmentVersion = pauseWhenIdle ? idleVersion : 0;
  const hostRef = useRef<HTMLDivElement>(null);
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<'connecting' | 'connected' | 'closed' | 'error'>('connecting');
  const [error, setError] = useState('');
  const controlTerminal = useCallback(async (operation: 'restart') => {
    const response = await fetch(requestUrl ?? withBase(`/api/tasks/${encodeURIComponent(taskId)}/terminal`), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...requestBody, operation, shellId }),
    });
    const result = await response.json().catch(() => ({})) as TicketResponse;
    if (!response.ok || !result.ok) throw new Error(result.error || '终端操作失败');
  }, [requestBody, requestUrl, shellId, taskId]);

  const restartTerminal = useCallback(async () => {
    try {
      await controlTerminal('restart');
      setState('connecting');
      setError('');
      setRevision((value) => value + 1);
    } catch (reason) {
      void message.error(reason instanceof Error ? reason.message : String(reason));
    }
  }, [controlTerminal, message]);

  const terminateTerminal = useCallback(async () => {
    try {
      await onTerminate();
    } catch (reason) {
      void message.error(reason instanceof Error ? reason.message : String(reason));
    }
  }, [message, onTerminate]);

  useEffect(() => {
    if (!active || pagePaused) return;
    const host = hostRef.current;
    if (!host) return;
    setState('connecting');
    let disposed = false;
    const ticketRequest = new AbortController();
    let socket: WebSocket | undefined;
    const terminal = new Terminal({
      cursorBlink: true,
      convertEol: true,
      fontFamily: '"SFMono-Regular", Consolas, "Liberation Mono", monospace',
      fontSize: 13,
      theme: {
        background: terminalColors.background,
        foreground: terminalColors.foreground,
        cursor: terminalColors.cursor,
        selectionBackground: terminalColors.selection,
      },
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(host);
    fit.fit();
    terminal.focus();

    let pendingScrollLines = 0;
    let scrollFrame: number | undefined;
    const flushScroll = () => {
      scrollFrame = undefined;
      const lines = Math.max(-100, Math.min(100, pendingScrollLines));
      pendingScrollLines = 0;
      if (lines !== 0 && socket?.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'scroll', lines }));
      }
    };
    const handleWheel = (event: WheelEvent) => {
      // tmux mouse mode must stay off for native xterm text selection. Handle
      // wheel gestures separately so xterm does not turn them into arrow keys
      // while tmux owns the alternate screen.
      event.preventDefault();
      event.stopImmediatePropagation();
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 1 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? terminal.rows : 40;
      pendingScrollLines += Math.sign(event.deltaY) * Math.max(1, Math.round(Math.abs(event.deltaY) / unit));
      scrollFrame ??= window.requestAnimationFrame(flushScroll);
    };
    host.addEventListener('wheel', handleWheel, { capture: true, passive: false });

    const resizeObserver = new ResizeObserver(() => {
      // The right-panel tab keeps the terminal mounted but hides its container.
      // Do not turn that hidden zero-sized box into a 2x1 remote PTY resize.
      if (host.offsetParent === null) return;
      fit.fit();
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'resize', cols: terminal.cols, rows: terminal.rows }));
      }
    });
    resizeObserver.observe(host);
    const input = terminal.onData((data) => {
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'input', data }));
    });

    const requestTicket = async (): Promise<TicketResponse> => {
      const response = await fetch(requestUrl ?? withBase(`/api/tasks/${encodeURIComponent(taskId)}/terminal`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...requestBody, operation: 'attach', shellId }),
        signal: ticketRequest.signal,
      });
      const result = await response.json() as TicketResponse;
      if (!response.ok) throw new Error(result.error || '终端连接创建失败');
      return result;
    };

    void requestTicket()
      .then((result) => {
        if (!result.ok || !result.endpoint || !result.gatewayToken) {
          throw new Error(result.error || '终端连接创建失败');
        }
        if (disposed) return;
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const endpoint = `${protocol}//${window.location.host}${result.endpoint}`;
        socket = new WebSocket(endpoint, ['weacon-terminal', `bearer.${result.gatewayToken}`]);
        socket.onopen = () => {
          setState('connected');
          socket?.send(JSON.stringify({ type: 'resize', cols: terminal.cols, rows: terminal.rows }));
          terminal.focus();
        };
        socket.onmessage = (event) => {
          try {
            const message = JSON.parse(String(event.data)) as {
              type?: string;
              data?: string;
              exitCode?: number;
              reason?: string;
              session?: { status?: string; reason?: string; finishedAt?: string };
            };
            if (message.type === 'output' && typeof message.data === 'string') terminal.write(message.data);
            if (message.type === 'shutdown') terminal.writeln(`\r\n[终端已中断：${message.reason ?? 'agent restart'}]`);
          } catch {
            terminal.write(String(event.data));
          }
        };
        socket.onerror = () => {
          setError('终端网关连接失败');
          setState('error');
        };
        socket.onclose = () => setState((current) => current === 'error' ? current : 'closed');
      })
      .catch((reason: unknown) => {
        if (disposed) return;
        setError(reason instanceof Error ? reason.message : String(reason));
        setState('error');
      });

    return () => {
      disposed = true;
      ticketRequest.abort();
      if (socket) {
        socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
        socket.close();
      }
      host.removeEventListener('wheel', handleWheel, { capture: true });
      if (scrollFrame !== undefined) window.cancelAnimationFrame(scrollFrame);
      input.dispose();
      resizeObserver.disconnect();
      terminal.dispose();
    };
  }, [active, attachmentVersion, pagePaused, requestBody, requestUrl, revision, shellId, taskId]);

  return (
    <Flex vertical style={{ height: '100%', minHeight: 0, color: terminalColors.textStrong, background: terminalColors.background }}>
      {state === 'connecting' ? <Flex align="center" gap={8} style={{ padding: 8, color: terminalColors.textStrong }}><Spin size="small" /><span>正在连接终端…</span></Flex> : null}
      {state === 'connected' ? (
        <Flex justify="flex-end" gap={8} style={{ padding: '6px 8px' }}>
          <Popconfirm title={`重启这个 ${scopeLabel} 的 Shell？`} description="正在执行的命令会被终止。" onConfirm={restartTerminal}>
            <Button size="small" ghost style={terminalButtonStyle}>重启 Shell</Button>
          </Popconfirm>
          <Popconfirm title={`终止这个 ${scopeLabel} 的 Shell？`} description="正在执行的命令会被终止，并关闭当前 Shell。" onConfirm={terminateTerminal}>
            <Button size="small" danger ghost style={terminalDangerButtonStyle} icon={<StopOutlined />}>终止</Button>
          </Popconfirm>
        </Flex>
      ) : null}
      {state === 'error' || state === 'closed' ? (
        <Alert
          type={state === 'error' ? 'error' : 'info'}
          style={{
            color: terminalColors.textStrong,
            background: state === 'error' ? terminalColors.errorFill : terminalColors.fill,
            borderColor: state === 'error' ? terminalColors.errorBorder : terminalColors.borderStrong,
          }}
          message={<span style={{ color: terminalColors.textStrong }}>{state === 'error' ? error : '终端连接已关闭'}</span>}
          action={(
            <Flex gap={8}>
              <Button size="small" ghost style={terminalButtonStyle} icon={<ReloadOutlined />} onClick={() => { setState('connecting'); setError(''); setRevision((value) => value + 1); }}>重新连接</Button>
              <Popconfirm title={`重启这个 ${scopeLabel} 的 Shell？`} description="正在执行的命令会被终止。" onConfirm={restartTerminal}>
                <Button size="small" ghost style={terminalButtonStyle}>重启 Shell</Button>
              </Popconfirm>
              <Popconfirm title={`终止这个 ${scopeLabel} 的 Shell？`} description="正在执行的命令会被终止，并关闭当前 Shell。" onConfirm={terminateTerminal}>
                <Button size="small" danger ghost style={terminalDangerButtonStyle} icon={<StopOutlined />}>终止</Button>
              </Popconfirm>
            </Flex>
          )}
        />
      ) : null}
      <div ref={hostRef} style={{ flex: 1, minHeight: 0, padding: 8 }} />
    </Flex>
  );
}

export function TaskShell({ taskId, active }: { taskId: string; active: boolean }) {
  const { message, modal } = App.useApp();
  const [shells, setShells] = useState<ShellSummary[]>([]);
  const [activeShellId, setActiveShellId] = useState('');
  const [loading, setLoading] = useState(true);
  const [multiShellSupported, setMultiShellSupported] = useState(true);
  const [creating, setCreating] = useState(false);

  const request = useCallback(async (body: Record<string, unknown>) => {
    const response = await fetch(withBase(`/api/tasks/${encodeURIComponent(taskId)}/terminal`), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json().catch(() => ({})) as TicketResponse;
    if (!response.ok || !result.ok) throw new Error(result.error || 'Shell 操作失败');
    return result;
  }, [taskId]);

  const refresh = useCallback(async () => {
    let result: TicketResponse;
    try {
      result = await request({ operation: 'list' });
      setMultiShellSupported(true);
    } catch (reason) {
      if (!(reason instanceof Error) || !reason.message.includes('invalid operation')) throw reason;
      setMultiShellSupported(false);
      const legacy = [{ shellId: 'default', name: 'Shell', running: true, generation: 0 }];
      setShells(legacy);
      setActiveShellId('default');
      return;
    }
    let next = result.shells ?? [];
    if (next.length === 0) {
      const created = await request({ operation: 'create', shellId: 'default', name: 'Shell 1' });
      next = [{ shellId: created.shellId ?? 'default', name: created.name ?? 'Shell 1', running: true, generation: created.generation ?? 1 }];
    }
    setShells(next);
    setActiveShellId((current) => next.some((shell) => shell.shellId === current) ? current : next[0]?.shellId ?? '');
  }, [request]);

  useEffect(() => {
    if (!active) return;
    setLoading(true);
    void refresh().catch((reason) => message.error(reason instanceof Error ? reason.message : String(reason))).finally(() => setLoading(false));
  }, [active, message, refresh]);

  const createShell = useCallback(async () => {
    if (creating || !multiShellSupported || shells.length >= 4) return;
    setCreating(true);
    try {
      const shellId = crypto.randomUUID().replaceAll('-', '');
      const name = `Shell ${shells.length + 1}`;
      const created = await request({ operation: 'create', shellId, name });
      const shell = { shellId, name: created.name ?? name, running: true, generation: created.generation ?? 1 };
      setShells((current) => [...current, shell]);
      setActiveShellId(shellId);
    } catch (reason) {
      void message.error(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setCreating(false);
    }
  }, [creating, message, multiShellSupported, request, shells.length]);

  const closeShell = useCallback(async (shellId: string) => {
    try {
      await request({ operation: 'terminate', shellId });
      const next = shells.filter((shell) => shell.shellId !== shellId);
      setShells(next);
      setActiveShellId((current) => current === shellId ? next[0]?.shellId ?? '' : current);
    } catch (reason) {
      void message.error(reason instanceof Error ? reason.message : String(reason));
    }
  }, [message, request, shells]);

  const renameShell = useCallback((shell: ShellSummary) => {
    let name = shell.name;
    modal.confirm({
      title: '重命名 Shell',
      content: <Input defaultValue={shell.name} maxLength={40} autoFocus onChange={(event) => { name = event.target.value; }} />,
      okText: '保存',
      onOk: async () => {
        const nextName = name.trim();
        if (!nextName) throw new Error('Shell 名称不能为空');
        await request({ operation: 'rename', shellId: shell.shellId, name: nextName });
        setShells((current) => current.map((item) => item.shellId === shell.shellId ? { ...item, name: nextName } : item));
      },
    });
  }, [modal, request]);

  if (!active) return <div style={{ height: '100%', background: terminalColors.background }} />;
  if (loading) return <Flex align="center" justify="center" style={{ height: '100%', background: terminalColors.background }}><Spin /></Flex>;

  return (
    <Flex vertical style={{ height: '100%', minHeight: 0, background: terminalColors.background }}>
      <Flex align="center" gap={4} style={{ flex: 'none', padding: '6px 8px 0', overflowX: 'auto', borderBottom: `1px solid ${terminalColors.border}` }}>
        {shells.map((shell) => (
          <Flex
            key={shell.shellId}
            title="双击重命名"
            align="center"
            gap={4}
            onDoubleClick={() => renameShell(shell)}
            style={{ flex: 'none', padding: '4px 6px 6px 10px', color: terminalColors.textStrong, cursor: 'pointer', borderBottom: activeShellId === shell.shellId ? `2px solid ${terminalColors.cursor}` : '2px solid transparent', opacity: activeShellId === shell.shellId ? 1 : 0.68, transition: 'opacity var(--bx-dur-fast), border-color var(--bx-dur-fast)' }}
            onClick={() => setActiveShellId(shell.shellId)}
          >
            <span>{shell.name}</span>
            {multiShellSupported ? (
              <Popconfirm title={`关闭 ${shell.name}？`} description="正在执行的命令会被终止。" onConfirm={() => closeShell(shell.shellId)}>
                <Button aria-label={`关闭 ${shell.name}`} type="text" size="small" icon={<CloseOutlined />} style={{ color: terminalColors.textStrong }} onClick={(event) => event.stopPropagation()} />
              </Popconfirm>
            ) : null}
          </Flex>
        ))}
        {multiShellSupported ? <Button aria-label="新建 Shell" type="text" size="small" loading={creating} icon={<PlusOutlined />} style={{ color: terminalColors.textStrong, flex: 'none' }} onClick={createShell} disabled={shells.length >= 4} /> : null}
      </Flex>
      {activeShellId ? <ShellTerminal key={activeShellId} taskId={taskId} shellId={activeShellId} active pauseWhenIdle onTerminate={() => closeShell(activeShellId)} /> : (
        <Flex flex={1} align="center" justify="center"><Button ghost style={terminalButtonStyle} icon={<PlusOutlined />} onClick={createShell}>新建 Shell</Button></Flex>
      )}
    </Flex>
  );
}
