'use client';

import { Fragment, type CSSProperties } from 'react';
import { Tooltip } from 'antd';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic } from '@/theme/tokens';
import { isDevboxCreateDraft, richChatMentionRanges, type ChatMention } from '../lib/chatMentions.mjs';
import styles from './ChatAgentMention.module.css';

export function agentMentionTitle(mention: ChatMention) {
  if (mention.kind === 'devbox') return `${mention.label}\n${mention.taskId ? 'Task' : 'DevBox'}`;
  return `${mention.label}\n来源：${mention.agentScope === 'team' ? '团队' : '个人'} Agent`;
}

export function ChatAgentMentionText({ text, mentions = [], createsDevboxChat }: {
  text: string; mentions?: ChatMention[]; createsDevboxChat?: boolean;
}) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const ranges = richChatMentionRanges(text, mentions, true);
  const create = createsDevboxChat ?? isDevboxCreateDraft(text, mentions);
  let cursor = 0;
  return <>{ranges.map(({ from, to, mention }) => {
    const prefix = text.slice(cursor, from);
    cursor = to;
    return <Fragment key={from}>{prefix}<Tooltip
      title={<span style={{ whiteSpace: 'pre-line' }}>{agentMentionTitle(mention)}</span>}
      styles={{ root: { pointerEvents: 'none' } }}
      mouseLeaveDelay={0}
    >
      <span className={styles.tag} tabIndex={0} data-devbox-mention={mention.kind === 'devbox' ? mention.token : undefined} style={{ '--agent-mention-color': s.colorLink, '--agent-mention-bg': s.bgContainer } as CSSProperties}>
        {create && mention.kind === 'devbox' && <span>新建 Chat · </span>}
        <span className={styles.at}>@</span><span className={styles.name}>{mention.label}</span>
      </span>
    </Tooltip></Fragment>;
  })}{text.slice(cursor)}</>;
}
