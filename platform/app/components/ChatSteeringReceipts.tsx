'use client';

import { Typography } from 'antd';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space } from '@/theme/tokens';
import type { ChatResource } from './ChatResources';
import { ChatResourceGallery } from './ChatResources';

/** Only uncertain deliveries need a separate status; accepted prompts live in the conversation. */
export function ChatSteeringReceipts({ chatId, items }: {
  chatId: string;
  items: Array<{ messageId: string; text: string; resources: ChatResource[]; delivery: string }>;
}) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const unresolvedItems = items.filter((item) => item.delivery === 'pending' || item.delivery === 'unknown');
  if (!unresolvedItems.length) return null;
  return <div aria-live="polite" aria-label="插入消息接收状态" style={{
    display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: space[2],
    paddingInline: space[4], marginBlock: space[2], boxSizing: 'border-box',
  }}>
    {unresolvedItems.map((item) => {
      const content = <>
        <Typography.Paragraph ellipsis={{ rows: 3, expandable: true }} style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', marginTop: space[2], marginBottom: 0 }}>{item.text}</Typography.Paragraph>
        {item.resources.length > 0 && <ChatResourceGallery chatId={chatId} resources={item.resources} />}
      </>;
      return <div key={item.messageId} style={{
        maxWidth: '100%', minWidth: 0, boxSizing: 'border-box',
        padding: `${space[2]}px ${space[3]}px`,
        borderRadius: radius.lg,
        background: s.bgUserBubble,
      }}>
        <Typography.Text type="secondary">插入结果待确认，请勿重复发送</Typography.Text>
        {content}
      </div>;
    })}
  </div>;
}
