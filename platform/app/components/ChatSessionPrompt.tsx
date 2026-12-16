'use client';

import { MessageOutlined, UserOutlined } from '@ant-design/icons';
import { Tooltip } from 'antd';
import { space, typography } from '@/theme/tokens';
import type { UserSessionReference } from '../lib/userReferencePrompt.mjs';
import { ChatSessionJumpButton } from './ChatSessionJumpButton';
import styles from './ChatSessionPrompt.module.css';

export { parseChatSessionPrompt } from '../lib/chatSessionPrompt';
export type { ChatSessionReference } from '../lib/chatSessionPrompt';
import type { ChatSessionReference } from '../lib/chatSessionPrompt';

export function ChatSkillPromptTag({ name }: { name?: string }) {
  if (!name) return null;
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        padding: `2px ${space[2]}px`,
        border: '1px solid color-mix(in srgb, currentColor 18%, transparent)',
        borderRadius: 'var(--bx-radius-full)',
        background: 'color-mix(in srgb, currentColor 6%, transparent)',
        color: 'inherit',
        fontSize: typography.fontSize.xs,
        lineHeight: 1.5,
      }}
    >
      {name}
    </span>
  );
}

export function ChatSessionPromptTags({ references }: { references: ChatSessionReference[] }) {
  if (references.length === 0) return null;
  return (
    <span className={styles.tags} style={{ display: 'flex', flexWrap: 'wrap', gap: space[1] }}>
      {references.map((reference) => (
        <span key={reference.chatId} className={styles.tag} style={{ fontSize: typography.fontSize.xs }}>
          <Tooltip
            placement="topLeft"
            styles={{ container: { maxWidth: 620 } }}
            title={(
              <div style={{ padding: space[1], fontSize: typography.fontSize.xs, lineHeight: 1.6 }}>
                <div>{reference.provider === 'codex' ? 'Codex' : reference.provider === 'traex' ? 'TraeX' : reference.provider === 'pi' ? 'Pi' : 'Claude'} · {reference.source === 'downloaded' ? '已同步到当前 DevBox' : '当前 DevBox'}</div>
                <div style={{ opacity: 0.8 }}>Chat ID：{reference.chatId}</div>
                {reference.subchatCount !== undefined && <div>包含 {reference.subchatCount} 个子会话，分析时一并读取</div>}
                <div style={{ marginTop: space[1], whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{reference.path}</div>
              </div>
            )}
          >
            <button
              type="button"
              aria-label={`查看引用会话 ${reference.title}`}
              style={{
                display: 'inline-flex', alignItems: 'center', gap: space[1], padding: `2px ${space[2]}px`,
                border: 0, background: 'transparent', minWidth: 0,
                color: 'inherit', cursor: 'help', font: 'inherit', fontSize: typography.fontSize.xs, lineHeight: 1.5,
              }}
            >
              <MessageOutlined style={{ flexShrink: 0 }} />
              <span className={styles.title}>{reference.title}</span>
              {reference.subchatCount !== undefined && <span>含 {reference.subchatCount} 个子会话</span>}
            </button>
          </Tooltip>
          <ChatSessionJumpButton chatId={reference.chatId} title={reference.title} />
        </span>
      ))}
    </span>
  );
}

export function ChatUserSessionPromptTags({ references }: { references: UserSessionReference[] }) {
  if (!references.length) return null;
  return <span style={{ display: 'flex', flexWrap: 'wrap', gap: space[1] }}>
    {references.map((reference) => <Tooltip key={reference.userId} title={`已引用 ${reference.name} 在当前需求的会话资料`}>
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: space[1], padding: `2px ${space[2]}px`, border: '1px solid color-mix(in srgb, currentColor 18%, transparent)', borderRadius: 'var(--bx-radius-full)', fontSize: typography.fontSize.xs }}><UserOutlined />@{reference.name}</span>
    </Tooltip>)}
  </span>;
}
