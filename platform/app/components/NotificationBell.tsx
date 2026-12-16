'use client';

// Weacon Platform — 顶栏通知铃铛
// ===========================================================================
// 右上角铃铛：Badge 红点显示当前用户未读数，点开是一个 Popover 列表。每条通知由
// 一次结论性 action callback（done/failed）或 AI 对话完成事件派生。普通 action
// 跳到开发机执行记录；Claude/Codex 通知展示 DevBox、任务名和最新回复，点击后通过
// task/chat 查询参数精确恢复对应会话。顶部「全部已读」。与任务树共用 Shell 通知状态，
// 按登录用户区隔在服务端完成。
// 约定同其它 view：withBase fetch、antd、tokens。
//
// 新通知提醒：轮询发现有比「已见过的最大 id」更新的通知时，在铃铛上弹一个 toast 风格的
// Popover 展示最新一条，10s 后自动消失（用户手动展开通知列表则立即让位给列表）。首次
// load 只记锚点、不弹（避免登录即闪历史通知）。
// ===========================================================================

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import { useRouter } from 'next/navigation';
import { App, Badge, Button, Empty, List, Popover, Space, Typography } from 'antd';
import { BellOutlined, CheckOutlined, CloseOutlined } from '@ant-design/icons';
import { useNotifications } from '../lib/NotificationContext';
import type { NotificationRow as NotificationItem } from '../../module/notifications/registry';
import { fmtLocalTime } from '../lib/datetime';
import { space, typography } from '@/theme/tokens';
import { BusinessTag } from './BusinessTag';
import { taskChatHref } from '../tasks-navigation';
import { requestTaskChatReveal } from '../tasks-chat-reveal';

const { Text } = Typography;

// 新通知 toast 的展示时长（ms）。
const TOAST_DURATION_MS = 10_000;
const CHAT_CONTENT_MAX_LENGTH = 150;

function displayChatContent(content: string): string {
  const characters = Array.from(content);
  if (characters.length <= CHAT_CONTENT_MAX_LENGTH) return content;
  return `${characters.slice(0, CHAT_CONTENT_MAX_LENGTH).join('')}...`;
}

function notificationContent(item: NotificationItem): string | null {
  if (!item.content) return null;
  if (item.action_type !== 'requirement-repos-missing') return item.content;
  try {
    const parsed = JSON.parse(item.content) as { message?: unknown };
    return typeof parsed.message === 'string' ? parsed.message : item.content;
  } catch {
    return item.content;
  }
}

export function NotificationBell() {
  const router = useRouter();
  const { message } = App.useApp();

  const { items, unread, loaded, markRead, markAllRead: acknowledgeAll } = useNotifications();
  const [open, setOpen] = useState(false);

  // 新通知 toast：展示最新一条 + 自动消失。
  const [toast, setToast] = useState<NotificationItem | null>(null);
  // 已见过的最大通知 id。首次 load 只记锚点、不弹（seenMax 初始 null）。
  const seenMaxRef = useRef<number | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearToastTimer = useCallback(() => {
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!loaded) return;
    const maxId = items.reduce((max, item) => Math.max(max, item.id), 0);
    const previous = seenMaxRef.current;
    seenMaxRef.current = Math.max(previous ?? 0, maxId);
    const next = previous === null
      ? items.find((item) => item.action_type === 'agent-release' && !item.read_at)
      : maxId > previous ? items.find((item) => item.id > previous && !item.read_at) : null;
    if (next && !open) {
      setToast(next);
      clearToastTimer();
      toastTimerRef.current = setTimeout(() => setToast(null), TOAST_DURATION_MS);
    }
  }, [items, loaded, open, clearToastTimer]);

  useEffect(() => clearToastTimer, [clearToastTimer]);

  useEffect(() => {
    if (toast && items.some((item) => item.id === toast.id && item.read_at)) {
      setToast(null);
      clearToastTimer();
    }
  }, [items, toast, clearToastTimer]);

  // 用户手动展开通知列表时，toast 让位给列表（并停掉计时器）。
  useEffect(() => {
    if (open && toast) {
      setToast(null);
      clearToastTimer();
    }
  }, [open, toast, clearToastTimer]);

  const markAllRead = useCallback(async () => {
    try {
      await acknowledgeAll();
    } catch {
      message.error('标记已读失败');
    }
  }, [acknowledgeAll, message]);

  // 点某条：对话通知精确回到 task/chat；普通 action 仍回到开发机执行记录。
  const onItemClick = useCallback(
    (n: NotificationItem) => {
      if (!n.read_at) {
        void markRead([n.id]).catch(() => message.error('标记已读失败'));
      }
      setOpen(false);
      // router.push 会自动补 basePath；不要用 withBase。
      if (n.task_id && n.chat_id) {
        requestTaskChatReveal(n.task_id, n.chat_id);
        router.push(taskChatHref(n.task_id, n.chat_id));
        return;
      }
      if (n.action_type === 'requirement-repos-missing' && n.agent_id) {
        router.push(
          `/devbox?machine=${encodeURIComponent(n.agent_id)}&addReposNotification=${encodeURIComponent(n.id)}`,
        );
        return;
      }
      if (n.action_type === 'agent-release') {
        router.push('/devbox');
        return;
      }
      // 有 agent 才能定位到具体开发机的历史抽屉；带上 run 让它自动展开该条时间线。
      if (n.agent_id) {
        const run = n.action_id ? `&run=${encodeURIComponent(n.action_id)}` : '';
        const anchor = n.action_type === 'port-discovered' ? '#ports' : '';
        router.push(`/devbox?machine=${encodeURIComponent(n.agent_id)}${run}${anchor}`);
      } else {
        router.push('/devbox');
      }
    },
    [markRead, router, message],
  );

  const content = useMemo(
    () => (
      <div style={{ width: 360, maxHeight: 420, display: 'flex', flexDirection: 'column' }}>
        <Space
          align="center"
          style={{ justifyContent: 'space-between', width: '100%', marginBottom: space[2] }}
        >
          <Text strong>通知</Text>
          <Button
            type="link"
            size="small"
            icon={<CheckOutlined />}
            disabled={unread === 0}
            onClick={() => void markAllRead()}
          >
            全部已读
          </Button>
        </Space>
        <div style={{ overflowY: 'auto', flex: 1, marginInline: -space[2] }}>
          {items.length === 0 ? (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无通知" style={{ padding: space[4] }} />
          ) : (
            <List<NotificationItem>
              dataSource={items}
              size="small"
              renderItem={(n) => {
                const unreadRow = !n.read_at;
                const isChat = Boolean(n.task_id && n.chat_id);
                return (
                  <List.Item
                    onClick={() => onItemClick(n)}
                    style={{
                      cursor: 'pointer',
                      paddingInline: space[2],
                      background: unreadRow ? 'var(--bx-bg-subtle)' : undefined,
                    }}
                  >
                    <Space align="start" size={space[2]} style={{ width: '100%' }}>
                      <Badge status={n.ok === 0 ? 'error' : n.ok === 1 ? 'success' : 'default'} dot={unreadRow} />
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <Text strong={isChat} style={{ display: 'block', fontSize: typography.fontSize.sm }}>
                          {isChat ? (n.task_name ?? '未命名任务') : n.title}
                        </Text>
                        {notificationContent(n) && (
                          <Text
                            type="secondary"
                            style={{
                              display: '-webkit-box',
                              overflow: 'hidden',
                              WebkitBoxOrient: 'vertical',
                              WebkitLineClamp: 3,
                              marginBlock: space[1],
                              whiteSpace: 'pre-wrap',
                              fontSize: typography.fontSize.xs,
                            }}
                          >
                            {displayChatContent(notificationContent(n) ?? '')}
                          </Text>
                        )}
                        <Space size={space[2]} wrap>
                          {n.action_type !== 'agent-release' && (
                            <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>
                              {n.devbox_name ?? n.hostname ?? n.agent_id?.slice(0, 8) ?? '—'}
                            </Text>
                          )}
                          {n.action_type && (
                            <BusinessTag compact>{n.action_type}</BusinessTag>
                          )}
                          <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>
                            {fmtLocalTime(n.created_at)}
                          </Text>
                        </Space>
                      </div>
                    </Space>
                  </List.Item>
                );
              }}
            />
          )}
        </div>
      </div>
    ),
    [items, unread, markAllRead, onItemClick],
  );

  // 新通知 toast 的内容：紧凑卡片，点它 = 点该条通知（复用 onItemClick），
  // 顺带带一个「关闭」按钮让用户可提前收起。
  const toastContent = useMemo(() => {
    if (!toast) return null;
    const isChat = Boolean(toast.task_id && toast.chat_id);
    return (
      <div
        style={{ width: 300, cursor: 'pointer' }}
        onClick={() => {
          const n = toast;
          setToast(null);
          clearToastTimer();
          onItemClick(n);
        }}
      >
        <Space align="center" style={{ justifyContent: 'space-between', width: '100%', marginBottom: space[1] }}>
          <Text strong style={{ fontSize: typography.fontSize.sm }}>
            新通知
          </Text>
          <Button
            type="text"
            size="small"
            icon={<CloseOutlined />}
            aria-label="关闭"
            onClick={(e: MouseEvent<HTMLElement>) => {
              e.stopPropagation();
              setToast(null);
              clearToastTimer();
            }}
          />
        </Space>
        <Space align="start" size={space[2]} style={{ width: '100%' }}>
          <Badge status={toast.ok === 0 ? 'error' : toast.ok === 1 ? 'success' : 'default'} />
          <div style={{ minWidth: 0, flex: 1 }}>
            <Text strong={isChat} style={{ display: 'block', fontSize: typography.fontSize.sm }}>
              {isChat ? (toast.task_name ?? '未命名任务') : toast.title}
            </Text>
            {notificationContent(toast) && (
              <Text
                type="secondary"
                style={{
                  display: '-webkit-box',
                  overflow: 'hidden',
                  WebkitBoxOrient: 'vertical',
                  WebkitLineClamp: 3,
                  marginBlock: space[1],
                  whiteSpace: 'pre-wrap',
                  fontSize: typography.fontSize.xs,
                }}
              >
                {displayChatContent(notificationContent(toast) ?? '')}
              </Text>
            )}
            <Space size={space[2]} wrap>
              {toast.action_type !== 'agent-release' && (
                <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>
                  {toast.devbox_name ?? toast.hostname ?? toast.agent_id?.slice(0, 8) ?? '—'}
                </Text>
              )}
              {toast.action_type && (
                <BusinessTag compact>{toast.action_type}</BusinessTag>
              )}
              <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>
                {fmtLocalTime(toast.created_at)}
              </Text>
            </Space>
          </div>
        </Space>
      </div>
    );
  }, [toast, clearToastTimer, onItemClick]);

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      trigger="click"
      placement="bottomRight"
      content={content}
    >
      {/* 新通知 toast：套在铃铛外层，只在列表未展开且有新通知时短暂显示。
          open=false 时 toast 才可能显示，两者互斥不会叠加。 */}
      <Popover
        open={!open && !!toast}
        placement="bottomRight"
        content={toastContent}
        // 无 trigger：完全受控，不响应 hover/click，避免抢铃铛的点击。
        trigger={[]}
      >
        <Badge count={unread} size="small" overflowCount={99}>
          <Button type="text" aria-label="通知" icon={<BellOutlined />} />
        </Badge>
      </Popover>
    </Popover>
  );
}
