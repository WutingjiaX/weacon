'use client';

import { ExportOutlined } from '@ant-design/icons';
import { Typography } from 'antd';
import { space } from '@/theme/tokens';
import { feishuChatUrl } from '../lib/feishuChatLink';

export function FeishuChatLink({ chatId, iconOnly = false }: { chatId: unknown; iconOnly?: boolean }) {
  const href = feishuChatUrl(chatId);
  if (!href) return null;
  return <Typography.Link
    href={href}
    target="_blank"
    rel="noopener noreferrer"
    disabled={false}
    title="在新标签页打开飞书群"
    aria-label={`打开飞书群 ${String(chatId).trim()}`}
    onMouseDown={(event) => event.stopPropagation()}
    onClick={(event) => event.stopPropagation()}
    onKeyDown={(event) => event.stopPropagation()}
    style={{ display: 'inline-flex', alignItems: 'center', gap: space[1], whiteSpace: 'nowrap', flexShrink: 0 }}
  >{!iconOnly && '打开飞书群'}<ExportOutlined /></Typography.Link>;
}
