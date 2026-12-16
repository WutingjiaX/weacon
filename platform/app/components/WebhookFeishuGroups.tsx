'use client';

import { Flex, Typography } from 'antd';
import { space } from '@/theme/tokens';
import { extractFeishuChatIds } from '../lib/feishuChatLink';
import { FeishuChatLink } from './FeishuChatLink';

export function WebhookFeishuGroups({ query, request, response }: {
  query: string | null;
  request: string | null;
  response: string | null;
}) {
  const chatIds = extractFeishuChatIds(query, request, response);
  if (!chatIds.length) return null;
  return <section>
    <Typography.Paragraph strong>关联飞书群</Typography.Paragraph>
    <Flex vertical gap={space[2]}>
      {chatIds.map((chatId) => <Flex key={chatId} justify="space-between" align="center" gap={space[3]} wrap>
        <Typography.Text code style={{ overflowWrap: 'anywhere' }}>{chatId}</Typography.Text>
        <FeishuChatLink chatId={chatId} />
      </Flex>)}
    </Flex>
  </section>;
}
