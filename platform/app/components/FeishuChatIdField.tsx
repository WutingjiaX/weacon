'use client';

import { Flex, Form, Input } from 'antd';
import { space } from '@/theme/tokens';
import { FeishuChatLink } from './FeishuChatLink';
import styles from './FeishuChatIdField.module.css';

export function FeishuChatIdField({ extra }: { extra: string }) {
  const chatId: unknown = Form.useWatch('feishuChatId');
  return <Form.Item
    name="feishuChatId"
    className={styles.field}
    label={<Flex justify="space-between" align="center" gap={space[2]} style={{ width: '100%' }}>
      <span>飞书群 ID</span><FeishuChatLink chatId={chatId} />
    </Flex>}
    extra={extra}
    rules={[{ pattern: /^oc_[A-Za-z0-9_-]+$/, message: '请输入 oc_ 开头的飞书群 ID' }, { max: 128 }]}
  ><Input placeholder="oc_xxx（可选）" /></Form.Item>;
}
