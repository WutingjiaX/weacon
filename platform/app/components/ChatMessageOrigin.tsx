'use client';

import { ExportOutlined, MessageOutlined } from '@ant-design/icons';
import { Button, Tooltip } from 'antd';
import type { MessageOrigin } from '@/module/tasks/chat-message-origin';
import { radius, space, typography } from '@/theme/tokens';
import { withBase } from '../lib/basePath';

export type { MessageOrigin };

/** Source attribution accompanies the prompt; it never changes its content. */
export function ChatMessageOrigin({ origin }: { origin?: MessageOrigin }) {
  if (!origin) return null;
  const label = origin.title ? `来自对话：${origin.title}` : '来自其他对话';
  const href = origin.chatId && origin.taskId
    ? withBase(`/tasks?task=${encodeURIComponent(origin.taskId)}&chat=${encodeURIComponent(origin.chatId)}`) : undefined;
  return <div style={{ display: 'flex', alignItems: 'center', gap: space[1], maxWidth: '100%', minWidth: 0,
    padding: `2px ${space[1]}px`, borderRadius: radius.sm, fontSize: typography.fontSize.xs,
    background: 'color-mix(in srgb, currentColor 10%, transparent)' }}>
    <MessageOutlined aria-hidden style={{ flexShrink: 0 }} />
    <Tooltip title={origin.title ? label : '来源对话已删除或你没有访问权限'}>
      <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
    </Tooltip>
    {href && <Tooltip title="打开来源对话">
      <Button type="text" size="small" href={href} target="_blank" rel="noopener noreferrer"
        aria-label="打开来源对话" icon={<ExportOutlined />}
        style={{ color: 'inherit', flexShrink: 0, width: 22, height: 22, minWidth: 22 }} />
    </Tooltip>}
  </div>;
}
