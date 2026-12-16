'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Button, Flex, Popover, Typography, type GetRef } from 'antd';
import {
  CloudOutlined, LoadingOutlined, MessageOutlined, PushpinOutlined, VerticalAlignMiddleOutlined, VerticalAlignTopOutlined,
} from '@ant-design/icons';
import type { DevboxChatGroups } from '../lib/devboxChatGroups';
import { isChatProvider } from '@/module/tasks/providers';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, space, typography } from '@/theme/tokens';
import { AgentChatIcon } from './AgentChatIcon';
import { AgentProviderIcon } from './AgentProviderIcon';
import { ChatRunStateIndicator } from './ChatRunStateIndicator';
import { CompletionIndicator } from './CompletionIndicator';
import { TreeExpandIcon } from './TreeExpandButton';
import styles from './TaskTreeRow.module.css';

const titles = { running: '运行中的任务', unread: '未读对话' };
type Kind = keyof typeof titles;
type SelectChat = (taskId: string, chatId: string) => void;
interface SharedProps {
  agentName: string;
  mobile: boolean;
  onSelect: SelectChat;
}
interface TreeProps {
  kind: Kind;
  groups: DevboxChatGroups;
}
const { Text } = Typography;

function ChatTree({ kind, groups, count, onSelect }: TreeProps & { count: number; onSelect: SelectChat }) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const expanded = [...groups.keys()].some(id => !collapsed.has(id));
  const toggleLabel = expanded ? '全部收起' : '全部展开';
  const labelStyle = { flex: 1, minWidth: 0, textAlign: 'start', fontSize: typography.fontSize.sm } as const;

  return <>
    <Flex align="center" gap={space[2]} style={{
      flexShrink: 0, padding: space[2], paddingInlineStart: space[3], borderBottom: `1px solid ${s.borderSecondary}`,
    }}>
      <Text strong style={{ fontSize: typography.fontSize.md }}>{titles[kind]}</Text>
      <Text type="secondary" className="weacon-tabular" style={{ flex: 1, fontSize: typography.fontSize.sm }}>{count}</Text>
      <Button size="small" type="text" aria-label={toggleLabel} title={toggleLabel}
        icon={expanded ? <VerticalAlignMiddleOutlined /> : <VerticalAlignTopOutlined />}
        onClick={() => setCollapsed(expanded ? new Set(groups.keys()) : new Set())} />
    </Flex>
    <div style={{ overflowY: 'auto', paddingTop: space[1] }}>
      {[...groups].map(([taskId, chats]) => {
        const task = chats[0];
        const name = task.taskName || `任务 ${taskId.slice(0, 8)}`;
        const show = !collapsed.has(taskId);
        return <div key={taskId}>
          <Button type="text" block className={styles.branchButton} aria-expanded={show}
            aria-label={`${show ? '收起' : '展开'}任务「${name}」，${chats.length} 个${kind === 'running' ? '运行中的对话' : '未读对话'}`}
            style={{ paddingInlineEnd: space[3] }}
            onClick={() => {
              const next = new Set(collapsed);
              if (show) next.add(taskId);
              else next.delete(taskId);
              setCollapsed(next);
            }}>
            <span className={styles.leafInset}><TreeExpandIcon expanded={show} /></span>
            <CloudOutlined style={{ color: s.textTertiary }} />
            {task.taskPinned ? <PushpinOutlined title="已置顶" /> : null}
            <Text strong ellipsis title={name} style={labelStyle}>{name}</Text>
            <Text type="secondary" className="weacon-tabular" style={{ fontSize: typography.fontSize.sm, flexShrink: 0 }}>
              {chats.length}{kind === 'running' ? ' 个对话' : null}
            </Text>
          </Button>
          {show ? <div className={styles.children}>
            {chats.map(chat => {
              const title = chat.chatTitle || '未命名对话';
              return <Button type="text" block key={chat.chatId} className={styles.branchButton}
                style={{ paddingInlineEnd: space[3] }} onClick={() => onSelect(taskId, chat.chatId)}>
                <span className={styles.leafInset} />
                {!isChatProvider(chat.provider) ? <MessageOutlined style={{ color: s.textTertiary }} />
                  : chat.chatKind === 'agent-chat' ? <AgentChatIcon provider={chat.provider} surface={s.bgElevated} />
                    : <AgentProviderIcon provider={chat.provider} size={12} style={{ color: s.textTertiary }} />}
                <Text ellipsis title={title} style={labelStyle}>{title}</Text>
                {kind === 'running' ? <ChatRunStateIndicator state="running" /> : <CompletionIndicator unread>{null}</CompletionIndicator>}
              </Button>;
            })}
          </div> : null}
        </div>;
      })}
    </div>
  </>;
}

function DevboxCount({ count }: { count: number }) {
  return <Text type="secondary" className="weacon-tabular" style={{ fontSize: typography.fontSize.xs }}>{count}</Text>;
}

export function DevboxChatIndicators({ running, unread, taskCount, ...props }: SharedProps & {
  running?: DevboxChatGroups;
  unread?: DevboxChatGroups;
  taskCount: number;
}) {
  const [active, setActive] = useState<Kind | null>(null);
  useEffect(() => {
    if ((active === 'running' && !running?.size) || (active === 'unread' && !unread?.size)) setActive(null);
  }, [active, running, unread]);

  // An earlier trigger's delayed mouseleave must not close its neighbour.
  const setOpen = (kind: Kind, open: boolean) => {
    setActive(current => open ? kind : current === kind ? null : current);
  };
  return <>
    {running?.size ? <ChatPopover kind="running" groups={running} {...props}
      open={active === 'running'} setOpen={open => setOpen('running', open)} /> : null}
    {unread?.size ? <ChatPopover kind="unread" groups={unread} {...props}
      open={active === 'unread'} setOpen={open => setOpen('unread', open)} /> : <DevboxCount count={taskCount} />}
  </>;
}

function ChatPopover({ kind, groups, agentName, mobile, onSelect, open, setOpen }: SharedProps & TreeProps & {
  open: boolean;
  setOpen: (open: boolean) => void;
}) {
  const trigger = useRef<GetRef<typeof Button>>(null);
  const panel = useRef<HTMLDivElement>(null);
  const keyboard = useRef(false);
  const id = useId();
  const count = kind === 'running' ? groups.size : [...groups.values()].reduce((total, chats) => total + chats.length, 0);

  useEffect(() => {
    if (!open) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (panel.current?.contains(document.activeElement)) trigger.current?.focus({ preventScroll: true });
      setOpen(false);
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [open, setOpen]);

  return <Popover
    open={open} onOpenChange={setOpen} destroyOnHidden
    placement={mobile ? 'bottom' : kind === 'running' ? 'bottomLeft' : 'rightTop'}
    trigger={mobile ? 'click' : ['hover', 'click']} mouseEnterDelay={0.14} mouseLeaveDelay={0.22}
    afterOpenChange={visible => {
      if (visible && keyboard.current) panel.current?.querySelector('button')?.focus({ preventScroll: true });
      keyboard.current = false;
    }}
    styles={{ container: { padding: space[1] + 2 } }}
    content={<div ref={panel} id={id} role="region" aria-label={`${agentName} 的${titles[kind]}`}
      style={{
        display: 'flex', flexDirection: 'column', width: 'min(332px, calc(100vw - 36px))',
        // Leave room for the arrow and trigger when the popup flips above a mid-screen row.
        maxHeight: mobile || kind === 'running' ? 'min(436px, calc(50dvh - 36px))' : 'min(436px, 50dvh)',
      }}
      onClick={event => event.stopPropagation()}
      onBlur={event => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}>
      <ChatTree kind={kind} groups={groups} count={count} onSelect={(taskId, chatId) => {
        setOpen(false);
        onSelect(taskId, chatId);
      }} />
    </div>}
  >
    <Button ref={trigger} type="text" size="small" aria-label={`查看${agentName} 的 ${count} 个${titles[kind]}`}
      aria-expanded={open} aria-controls={open ? id : undefined}
      style={{ paddingInline: space[1], flexShrink: 0, background: open ? 'var(--bx-bg-active)' : undefined }}
      onClick={event => event.stopPropagation()}
      onKeyDown={event => {
        if (!['Enter', ' ', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault();
        if (open) panel.current?.querySelector('button')?.focus({ preventScroll: true });
        else { keyboard.current = true; setOpen(true); }
      }}>
      <span style={{ display: 'inline-flex', pointerEvents: 'none' }}>
        {kind === 'running' ? <LoadingOutlined spin style={{ color: 'var(--bx-color-running)' }} />
          : <CompletionIndicator unread><DevboxCount count={count} /></CompletionIndicator>}
      </span>
    </Button>
  </Popover>;
}
