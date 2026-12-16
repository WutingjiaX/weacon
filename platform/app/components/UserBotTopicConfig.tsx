'use client';

import { Form, Select, Segmented, Switch, Tag, Typography, type FormInstance } from 'antd';
import { space } from '@/theme/tokens';
import type { GroupChatConfigValues } from './UserBotGroupConfigCard';
import { FeishuChatLink } from './FeishuChatLink';

export function UserBotTopicConfig({ form }: { form: FormInstance<GroupChatConfigValues> }) {
  const enabled = Form.useWatch('topicAutoReplyEnabled', form) === true;
  const scope = Form.useWatch('topicAutoReplyScope', form);
  return <>
    <Typography.Title level={5}>话题群配置</Typography.Title>
    <Form.Item name="topicAutoReplyEnabled" label="新话题自动回复" valuePropName="checked"
      extra="开启后，符合范围的新话题无需 @ 即可触发 Bot；成员权限沿用上方群聊协同设置。话题内普通跟帖不自动触发。">
      <Switch />
    </Form.Item>
    {enabled && <>
      <Form.Item name="topicAutoReplyScope" label="生效范围">
        <Segmented options={[{ label: '全部话题群', value: 'all' }, { label: '指定话题群', value: 'selected' }]} />
      </Form.Item>
      {scope === 'selected' && <Form.Item name="topicAutoReplyChatIds" label="群 ID"
        rules={[{ required: true, type: 'array', min: 1, message: '至少填写一个群 ID' }]}
        extra="填写 oc_ 开头的群 ID，支持输入多个，以逗号、空格或换行分隔；最多 100 个。">
        <Select<string[]> mode="tags" tokenSeparators={[',', '，', ' ', '\n']} placeholder="oc_xxx" open={false}
          tagRender={({ label, value, closable, onClose, disabled }) => <Tag
            disabled={false}
            closable={closable && !disabled}
            onClose={onClose}
            onMouseDown={(event) => { event.preventDefault(); event.stopPropagation(); }}
            style={{ display: 'inline-flex', alignItems: 'center', gap: space[1], maxWidth: '100%', marginInlineEnd: space[1] }}
          >
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{label}</span>
            <FeishuChatLink chatId={value} iconOnly />
          </Tag>}
        />
      </Form.Item>}
    </>}
  </>;
}
