'use client';

import { Avatar, Tooltip } from 'antd';
import { UserOutlined } from '@ant-design/icons';

export interface ChatMessageActor {
  id: string;
  name: string | null;
  avatar: string | null;
}

/** Display attribution only; never changes the provider's prompt or identity. */
export function ChatMessageAvatar({ actor }: { actor?: ChatMessageActor }) {
  return <Tooltip title={actor?.name || undefined}>
    <Avatar size={24} src={actor?.avatar || undefined} icon={<UserOutlined />} aria-label={actor?.name || '用户'} style={{ flexShrink: 0 }} />
  </Tooltip>;
}
